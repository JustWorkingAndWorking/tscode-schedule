import { execFile, spawn } from "node:child_process";
import { constants } from "node:fs";
import { access } from "node:fs/promises";
import * as path from "node:path";
import * as vscode from "vscode";
import { promisify } from "node:util";
import { isCloudMode } from "./activation/cloud-mode";
import { checkSchedulerPrerequisites, type SchedulerPreflightResult } from "./activation/preflight";
import { ensureSchedulerServiceVersion } from "./activation/service-upgrade";
import { getDefaultWorkspaceDirectory } from "./activation/workspace-directory";
import { waitForSchedulerHelper } from "./launcher/deploy";
import { registerTaskUi, TaskUiActionRequiredError, type TaskUiClient } from "./ui/task-ui";
import { requestSchedulerUds, SCHEDULER_SERIALIZED_REQUEST_TIMEOUT_MILLISECONDS } from "./uds/client";
import { DEFAULT_SCHEDULER_SOCKET_PATH } from "./uds/server";
import { requiresSerializedExecution } from "./uds/protocol";
import type { TestAgentCatalog, TestAgentCommandEntry } from "./contracts/types";

const execFileAsync = promisify(execFile);

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  let supported = false;
  let supportError: string | undefined;
  try {
    supported = await isCloudMode();
    if (!supported) supportError = "当前运行环境不支持定时任务。";
  } catch (error) {
    const message = error instanceof Error ? error.message : "未知错误";
    supportError = `无法检查运行环境：${message}`;
  }
  const client = createTaskUiClient(path.join(context.extensionPath, "dist", "scheduler.bin"), supported, supportError);
  registerTaskUi(context, client, supported);
  if (supported) {
    await client.prepareHelper().catch((error: unknown) => {
      const message = error instanceof Error ? error.message : "未知错误";
      void vscode.window.showErrorMessage(`定时任务服务准备失败：${message}`);
    });
  }
}

export function deactivate(): void {
  // detached SchedulerService 生命周期独立于 extension host。
}

function createTaskUiClient(helperSourcePath: string, supported: boolean, supportError?: string): TaskUiClient {
  let helperPreparation: Promise<string> | undefined;
  let preparationFailure: Error | undefined;
  let serviceWait: Promise<void> | undefined;
  let preflight: Promise<SchedulerPreflightResult> | undefined;
  let cronStart: Promise<void> | undefined;
  const ensureHelper = () => {
    if (preparationFailure) return Promise.reject(preparationFailure);
    if (!helperPreparation) {
      helperPreparation = ensureSchedulerServiceVersion({ helperSourcePath }).catch((error: unknown) => {
        preparationFailure = error instanceof Error ? error : new Error("SchedulerService 版本准备失败");
        helperPreparation = undefined;
        throw error;
      });
    }
    return helperPreparation;
  };
  const readHealth = async () => {
    const health = await requestSchedulerUds(DEFAULT_SCHEDULER_SOCKET_PATH, { action: "health" });
    return isRecord(health) ? health : undefined;
  };
  const checkReadiness = async (forceReadinessCheck = false): Promise<void> => {
    if (!supported) throw new Error(supportError ?? "当前运行环境不支持定时任务。");
    const helperPath = await ensureHelper();
    if (forceReadinessCheck || !preflight) {
      preflight = checkSchedulerPrerequisites({ includeServiceHealth: false }).catch((error) => {
        preflight = undefined;
        throw error;
      });
    }
    const environment = await preflight;
    if (environment.status === "user_action_required" && environment.checks.cronRunning.state === "stopped") {
      throw new TaskUiActionRequiredError(preflightMessage(environment), "startCron");
    }
    if (environment.status !== "ready") throw new Error(preflightMessage(environment));

    const initial = await readHealth().catch(() => undefined);
    if (initial?.status === "ready") return;
    if (!serviceWait) {
      serviceWait = waitForSchedulerHelper(helperPath).finally(() => { serviceWait = undefined; });
    }
    await serviceWait;
    const health = await readHealth();
    if (health?.status !== "ready") throw new Error("定时任务服务尚未就绪，请检查运行环境后重试。");
  };

  return {
    request: (request) => requestSchedulerUds(
      DEFAULT_SCHEDULER_SOCKET_PATH,
      request,
      requiresSerializedExecution(request.action) ? SCHEDULER_SERIALIZED_REQUEST_TIMEOUT_MILLISECONDS : undefined,
    ),
    prepareHelper: async () => { if (supported) await ensureHelper(); },
    checkReadiness,
    startCron: async () => {
      if (!supported) throw new Error(supportError ?? "当前运行环境不支持定时任务。");
      if (!cronStart) cronStart = startCronAfterConfirmation().finally(() => { cronStart = undefined; });
      await cronStart;
      preflight = undefined;
    },
    getCatalog: async () => {
      const catalog = await requestSchedulerUds(DEFAULT_SCHEDULER_SOCKET_PATH, { action: "get_catalog" }) as TestAgentCatalog;
      return {
        agents: catalog.agents,
        models: catalog.providers.flatMap((provider) => provider.connected
          ? provider.models.map((model) => ({ id: `${provider.id}/${model.id}`, name: `${provider.name} / ${model.name}`, available: model.status !== "disabled" }))
          : []),
        sessions: catalog.sessions,
      };
    },
    getCommands: async (directory) => await requestSchedulerUds(
      DEFAULT_SCHEDULER_SOCKET_PATH,
      { action: "get_commands", ...(directory === undefined ? {} : { directory }) },
    ) as TestAgentCommandEntry[],
    getDefaultDirectory: () => getDefaultWorkspaceDirectory(process.env.TESTAGENT_CLOUD_GITEE_REPOSITORY),
  };
}

function preflightMessage(result: SchedulerPreflightResult): string {
  const details = Object.values(result.checks)
    .filter((item) => item.state !== "ok" && item.state !== "not_applicable")
    .map((item) => item.message);
  return details.length ? `${result.message}：${details.join("；")}` : result.message;
}

async function startCronAfterConfirmation(): Promise<void> {
  if (process.platform !== "linux") throw new Error("运行环境异常");
  let serviceCommandMissing = false;
  let serviceStartFailed = false;
  for (const serviceName of ["cron", "crond"]) {
    try {
      await execFileAsync("service", [serviceName, "start"], { timeout: 10_000 });
      return;
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") {
        serviceCommandMissing = true;
        break;
      }
      serviceStartFailed = true;
    }
  }

  const state = await checkSchedulerPrerequisites({ includeServiceHealth: false });
  if (state.checks.cronRunning.state === "ok") return;
  for (const binary of ["/usr/sbin/cron", "/usr/sbin/crond", "/usr/bin/cron", "/usr/bin/crond"]) {
    try {
      await access(binary, constants.X_OK);
      await spawnDetachedCron(binary);
      return;
    } catch {
      continue;
    }
  }
  throw new Error(serviceCommandMissing
    ? "无法启动 cron"
    : serviceStartFailed
      ? "没有可用的 cron"
      : "没有可用的 cron");
}

function spawnDetachedCron(binary: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const args = ["-L", "15"];
    const child = spawn(binary, args, { detached: true, shell: false, stdio: "ignore" });
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
    child.once("error", (error) => reject(new Error("cron 启动失败", { cause: error })));
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

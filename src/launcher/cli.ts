import { spawn } from "node:child_process";
import { lstat, unlink } from "node:fs/promises";
import * as path from "node:path";
import type { DispatchRequest, HealthResponse } from "../contracts/types";
import { parseDispatchRequest } from "../contracts/validation";
import { SchedulerService, writeManualRunSyslog } from "../service/scheduler-service";
import {
  acquireSchedulerStartupLock,
  ensureSchedulerRuntimeDirectory,
  tryAcquireSchedulerServiceLock,
} from "../service/locks";
import { SchedulerServiceError } from "../service/errors";
import { SchedulerUdsClientError, requestSchedulerUds, SCHEDULER_SERIALIZED_REQUEST_TIMEOUT_MILLISECONDS } from "../uds/client";
import { DEFAULT_SCHEDULER_SOCKET_PATH } from "../uds/server";

export const SCHEDULER_WAIT_TIMEOUT_MILLISECONDS = 20_000;
export const SCHEDULER_HEALTH_PROBE_TIMEOUT_MILLISECONDS = 500;
export const SCHEDULER_HEALTH_POLL_MILLISECONDS = 200;

export interface WaitForServiceDependencies {
  runtimeDirectory?: string;
  socketPath?: string;
  helperPath?: string;
  timeoutMilliseconds?: number;
  pollMilliseconds?: number;
  now?: () => number;
  sleep?: (milliseconds: number) => Promise<void>;
  probeHealth?: () => Promise<HealthResponse | null>;
  acquireStartupLock?: () => Promise<() => Promise<void>>;
  tryAcquireOwnerLock?: () => Promise<(() => Promise<void>) | null>;
  removeStaleSocket?: () => Promise<void>;
  spawnService?: () => Promise<void>;
}

export interface SchedulerCliDependencies {
  version: string;
  waitForService?: () => Promise<void>;
  sendDispatch?: (request: DispatchRequest) => Promise<unknown>;
  startService?: () => Promise<void>;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
}

export async function runSchedulerCli(
  args: string[],
  dependencies: SchedulerCliDependencies,
): Promise<number> {
  const stdout = dependencies.stdout ?? ((text) => process.stdout.write(text));
  const stderr = dependencies.stderr ?? ((text) => process.stderr.write(text));

  try {
    const [command, ...parameters] = args;
    if (command === "--version" && parameters.length === 0) {
      stdout(`${dependencies.version}\n`);
      return 0;
    }
    if (command === "--wait" && parameters.length === 0) {
      await (dependencies.waitForService ?? (() => waitForService()))();
      return 0;
    }
    if (command === "--dispatch") {
      const request = parseDispatchArguments(parameters);
      await (dependencies.sendDispatch ?? ((dispatch) =>
        requestSchedulerUds(DEFAULT_SCHEDULER_SOCKET_PATH, dispatch, SCHEDULER_SERIALIZED_REQUEST_TIMEOUT_MILLISECONDS)
      ))(request);
      return 0;
    }
    if (command === "--service" && parameters.length === 0) {
      await (dependencies.startService ?? startSchedulerService)(dependencies.version);
      return 0;
    }

    stderr("scheduler.bin：用法为 --version、--wait 或 --dispatch");
    return 64;
  } catch (error) {
    const message = error instanceof Error ? error.message : "scheduler 操作失败";
    stderr(`scheduler.bin：${message}`);
    if (error instanceof SchedulerServiceError && error.code === "conflict") return 73;
    if (error instanceof SchedulerServiceError && error.code === "service_unavailable") return 69;
    if (error instanceof SchedulerUdsClientError && error.code === "connection") return 69;
    return 1;
  }
}

export function parseDispatchArguments(args: string[]): DispatchRequest {
  const values = new Map<string, string>();
  for (let index = 0; index < args.length; index += 2) {
    const option = args[index];
    const value = args[index + 1];
    if (!value || !["--job-id", "--trigger-id", "--expected-at"].includes(option) || values.has(option)) {
      throw new SchedulerServiceError("validation_error", "dispatch 参数必须是唯一的 job-id、trigger-id 和 expected-at");
    }
    values.set(option, value);
  }
  if (args.length !== 6) throw new SchedulerServiceError("validation_error", "dispatch 必须提供三个参数值");
  return parseDispatchRequest({
    action: "dispatch",
    job_id: values.get("--job-id"),
    trigger_id: values.get("--trigger-id"),
    expected_at: values.get("--expected-at"),
  });
}

export async function waitForService(dependencies: WaitForServiceDependencies = {}): Promise<void> {
  const runDirectory = dependencies.runtimeDirectory ?? "/run/tscode-schedule";
  const socketPath = dependencies.socketPath ?? DEFAULT_SCHEDULER_SOCKET_PATH;
  const timeoutMilliseconds = dependencies.timeoutMilliseconds ?? SCHEDULER_WAIT_TIMEOUT_MILLISECONDS;
  const pollMilliseconds = dependencies.pollMilliseconds ?? SCHEDULER_HEALTH_POLL_MILLISECONDS;
  const now = dependencies.now ?? Date.now;
  const sleep = dependencies.sleep ?? delay;
  const probeHealth = dependencies.probeHealth ?? (() => probeSchedulerHealth(socketPath));

  const initial = await probeHealth();
  if (initial?.status === "ready") return;
  if (initial !== null) return waitUntilReady(probeHealth, now, sleep, timeoutMilliseconds, pollMilliseconds);

  await ensureSchedulerRuntimeDirectory(runDirectory);
  const acquireStartupLock = dependencies.acquireStartupLock ?? (() => acquireSchedulerStartupLock(runDirectory));
  let releaseStartup: (() => Promise<void>);
  try {
    releaseStartup = await acquireStartupLock();
  } catch (error) {
    if (error instanceof SchedulerServiceError && error.code === "conflict") {
      return waitUntilReady(probeHealth, now, sleep, timeoutMilliseconds, pollMilliseconds);
    }
    throw error;
  }

  try {
    const secondCheck = await probeHealth();
    if (secondCheck?.status === "ready") return;
    if (secondCheck !== null) return waitUntilReady(probeHealth, now, sleep, timeoutMilliseconds, pollMilliseconds);

    const tryAcquireOwnerLock = dependencies.tryAcquireOwnerLock ?? (() => tryAcquireSchedulerServiceLock(runDirectory));
    const releaseOwner = await tryAcquireOwnerLock();
    if (!releaseOwner) return waitUntilReady(probeHealth, now, sleep, timeoutMilliseconds, pollMilliseconds);

    try {
      const removeStaleSocket = dependencies.removeStaleSocket ?? (() => removeStaleSocketFile(socketPath));
      await removeStaleSocket();
    } finally {
      await releaseOwner();
    }

    const spawnService = dependencies.spawnService ?? (() => spawnDetachedService(dependencies.helperPath ?? process.argv[1]));
    await spawnService();
    return waitUntilReady(probeHealth, now, sleep, timeoutMilliseconds, pollMilliseconds);
  } finally {
    await releaseStartup();
  }
}

async function waitUntilReady(
  probeHealth: () => Promise<HealthResponse | null>,
  now: () => number,
  sleep: (milliseconds: number) => Promise<void>,
  timeoutMilliseconds: number,
  pollMilliseconds: number,
): Promise<void> {
  if (!Number.isSafeInteger(timeoutMilliseconds) || timeoutMilliseconds <= 0 || !Number.isSafeInteger(pollMilliseconds) || pollMilliseconds <= 0) {
    throw new SchedulerServiceError("validation_error", "wait timeout 和 polling interval 必须是正整数");
  }
  const deadline = now() + timeoutMilliseconds;
  while (now() < deadline) {
    const health = await probeHealth();
    if (health?.status === "ready") return;
    await sleep(Math.min(pollMilliseconds, Math.max(1, deadline - now())));
  }
  throw new SchedulerServiceError("service_unavailable", "SchedulerService 未在超时前达到 ready");
}

async function probeSchedulerHealth(socketPath: string): Promise<HealthResponse | null> {
  try {
    const response = await requestSchedulerUds(socketPath, { action: "health" }, SCHEDULER_HEALTH_PROBE_TIMEOUT_MILLISECONDS);
    if (
      typeof response !== "object" || response === null ||
      !["starting", "ready", "degraded"].includes((response as Record<string, unknown>).status as string)
    ) {
      throw new SchedulerServiceError("internal_error", "SchedulerService health 响应无效");
    }
    return response as HealthResponse;
  } catch (error) {
    if (error instanceof SchedulerUdsClientError && ["connection", "timeout"].includes(error.code)) return null;
    throw error;
  }
}

async function removeStaleSocketFile(socketPath: string): Promise<void> {
  try {
    const socketStat = await lstat(socketPath);
    if (!socketStat.isSocket() || socketStat.isSymbolicLink()) {
      throw new SchedulerServiceError("conflict", "UDS 路径存在非 socket 文件，拒绝删除");
    }
    await unlink(socketPath);
  } catch (error) {
    if (error instanceof SchedulerServiceError) throw error;
    if (isNodeError(error) && error.code === "ENOENT") return;
    throw new SchedulerServiceError("service_unavailable", "无法清理已确认 stale 的 UDS socket", { cause: error });
  }
}

function spawnDetachedService(helperPath: string | undefined): Promise<void> {
  if (!helperPath) throw new SchedulerServiceError("service_unavailable", "无法确定 scheduler.bin 路径");
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.resolve(helperPath), "--service"], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
    child.once("error", (error) => reject(new SchedulerServiceError("service_unavailable", "无法 detached 启动 SchedulerService", { cause: error })));
  });
}

async function startSchedulerService(version: string): Promise<void> {
  const service = new SchedulerService({ serviceVersion: version, manualRunLogWriter: writeManualRunSyslog });
  await service.start();
  await new Promise<void>((resolve) => {
    const stop = () => {
      process.removeListener("SIGINT", stop);
      process.removeListener("SIGTERM", stop);
      void service.stop().finally(resolve);
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
}

async function delay(milliseconds: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

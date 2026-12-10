import { access, constants, readFile, readdir } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import * as path from "node:path";
import { DEFAULT_SCHEDULER_SOCKET_PATH } from "../uds/server";
import { requestSchedulerUds } from "../uds/client";
import { checkTestFlowAvailability, type TestFlowPreflightDependencies } from "../testflow/installation";

const execFileAsync = promisify(execFile);

export type PreflightStatus = "unavailable" | "user_action_required" | "degraded" | "ready";
export type CheckState = "ok" | "missing" | "stopped" | "unreadable" | "unknown" | "not_applicable";

export interface PreflightCheck {
  state: CheckState;
  message: string;
}

export interface SchedulerPreflightResult {
  status: PreflightStatus;
  message: string;
  checks: {
    platform: PreflightCheck;
    cronInstalled: PreflightCheck;
    cronRunning: PreflightCheck;
    rsyslogRunning: PreflightCheck;
    devLog: PreflightCheck;
    syslogReadable: PreflightCheck;
    utc8: PreflightCheck;
    cronDirectoryWritable: PreflightCheck;
    testFlow: PreflightCheck;
    serviceHealth: PreflightCheck;
    uds: PreflightCheck;
  };
}

export interface PreflightDependencies {
  platform?: string;
  access?: (path: string, mode?: number) => Promise<void>;
  timezoneOffsetMinutes?: () => number;
  probeService?: (name: "cron" | "rsyslog") => Promise<boolean | null>;
  probeScheduler?: () => Promise<{ health: "ready" | "degraded" | "starting" | "unavailable"; uds: boolean }>;
  testFlow?: TestFlowPreflightDependencies;
  includeServiceHealth?: boolean;
}

function check(state: CheckState, message: string): PreflightCheck {
  return { state, message };
}

async function defaultServiceProbe(name: "cron" | "rsyslog"): Promise<boolean | null> {
  const candidates = name === "cron" ? ["cron", "crond"] : ["rsyslog"];
  let serviceCommandMissing = false;
  for (const service of candidates) {
    try {
      await execFileAsync("service", [service, "status"], { timeout: 5_000 });
      return true;
    } catch (error) {
      if (typeof error === "object" && error !== null && "code" in error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT") {
          serviceCommandMissing = true;
          break;
        }
      }
    }
  }
  const processState = await probeLinuxProcess(name);
  if (processState !== null) return processState;
  return serviceCommandMissing ? null : false;
}

async function probeLinuxProcess(name: "cron" | "rsyslog"): Promise<boolean | null> {
  const candidates = name === "cron" ? new Set(["cron", "crond"]) : new Set(["rsyslog", "rsyslogd"]);
  let processIds: string[];
  try {
    processIds = await readdir("/proc");
  } catch {
    return null;
  }
  for (const processId of processIds) {
    if (!/^\d+$/.test(processId)) continue;
    try {
      const commandName = (await readFile(`/proc/${processId}/comm`, "utf8")).trim();
      if (candidates.has(commandName)) return true;
      const commandLine = (await readFile(`/proc/${processId}/cmdline`, "utf8")).split("\0").filter(Boolean);
      if (commandLine.some((argument) => candidates.has(path.basename(argument)))) return true;
    } catch {
      continue;
    }
  }
  return false;
}

async function defaultSchedulerProbe(): Promise<{ health: "ready" | "degraded" | "starting" | "unavailable"; uds: boolean }> {
  try {
    const health = await requestSchedulerUds(DEFAULT_SCHEDULER_SOCKET_PATH, { action: "health" }) as { status?: unknown };
    if (health.status !== "ready" && health.status !== "degraded" && health.status !== "starting") {
      return { health: "unavailable", uds: false };
    }
    return { health: health.status, uds: true };
  } catch {
    return { health: "unavailable", uds: false };
  }
}

export async function checkSchedulerPrerequisites(
  dependencies: PreflightDependencies = {},
): Promise<SchedulerPreflightResult> {
  const platform = dependencies.platform ?? process.platform;
  const fsAccess = dependencies.access ?? access;
  const service = dependencies.probeService ?? defaultServiceProbe;
  const scheduler = dependencies.probeScheduler ?? defaultSchedulerProbe;
  const checks: SchedulerPreflightResult["checks"] = {
    platform: platform === "linux" ? check("ok", "当前平台为 Linux") : check("not_applicable", "调度器依赖预检仅适用于 Linux 平台"),
    cronInstalled: check("unknown", "无法确认 cron 是否安装"),
    cronRunning: check("unknown", "无法确认 cron 服务状态"),
    rsyslogRunning: check("unknown", "无法确认 rsyslog 服务状态"),
    devLog: check("unknown", "无法检查 /dev/log"),
    syslogReadable: check("unknown", "无法检查系统日志文件"),
    utc8: check("unknown", "无法确认时区偏移量"),
    cronDirectoryWritable: check("unknown", "无法检查 cron 配置目录权限"),
    testFlow: check("unknown", "无法确认 TestFlow 运行依赖"),
    serviceHealth: check("unknown", "无法检查 SchedulerService 健康状态"),
    uds: check("unknown", "无法检查 SchedulerService UDS"),
  };

  if (platform !== "linux") {
    for (const key of ["cronInstalled", "cronRunning", "rsyslogRunning", "devLog", "syslogReadable", "utc8", "cronDirectoryWritable"] as const) {
      checks[key] = check("not_applicable", "当前平台不适用 Linux 系统检查");
    }
    checks.testFlow = check("not_applicable", "TestFlow 运行依赖仅适用于 Linux 平台");
  } else {
    let installed = false;
    for (const binary of ["/usr/sbin/cron", "/usr/sbin/crond", "/usr/bin/cron", "/usr/bin/crond"]) {
      try { await fsAccess(binary, constants.X_OK); installed = true; break; } catch { /* 尝试其他常见路径 */ }
    }
    checks.cronInstalled = installed ? check("ok", "已找到 cron 或 crond") : check("missing", "未找到 cron 或 crond，请联系管理员");
    const cronRunning = await service("cron");
    checks.cronRunning = cronRunning === true ? check("ok", "cron 服务正在运行") : cronRunning === false ? check("stopped", "cron 服务未运行") : check("unknown", "无法探测 cron 服务状态");
    const rsyslogRunning = await service("rsyslog");
    checks.rsyslogRunning = rsyslogRunning === true ? check("ok", "rsyslog 服务正在运行") : rsyslogRunning === false ? check("stopped", "rsyslog 服务未运行") : check("unknown", "无法探测 rsyslog 服务状态");
    try { await fsAccess("/dev/log"); checks.devLog = check("ok", "/dev/log 存在"); } catch { checks.devLog = check("missing", "/dev/log 不存在"); }
    try { await fsAccess("/var/log/syslog", constants.R_OK); checks.syslogReadable = check("ok", "/var/log/syslog 可读"); } catch { checks.syslogReadable = check("unreadable", "/var/log/syslog 不存在或不可读"); }
    const offset = dependencies.timezoneOffsetMinutes?.() ?? -new Date().getTimezoneOffset();
    checks.utc8 = offset === 480 ? check("ok", "当前时区偏移为 UTC+08:00") : check("missing", "当前时区不是 UTC+08:00");
    try { await fsAccess("/etc/cron.d", constants.W_OK); checks.cronDirectoryWritable = check("ok", "/etc/cron.d 可写"); } catch { checks.cronDirectoryWritable = check("unreadable", "/etc/cron.d 不可写"); }
    const testFlow = await checkTestFlowAvailability({ ...dependencies.testFlow, platform });
    checks.testFlow = check(testFlow.state, testFlow.message);
  }

  if (dependencies.includeServiceHealth === false) {
    checks.uds = check("not_applicable", "service 尚未启动，暂不检查 UDS");
    checks.serviceHealth = check("not_applicable", "service 尚未启动，暂不检查健康状态");
  } else {
    try {
      const result = await scheduler();
      checks.uds = result.uds ? check("ok", "SchedulerService UDS 可连接") : check("missing", "SchedulerService UDS 不可连接");
      checks.serviceHealth = result.health === "ready" ? check("ok", "SchedulerService 健康") : result.health === "degraded" ? check("stopped", "SchedulerService 处于 degraded 状态") : result.health === "starting" ? check("unknown", "SchedulerService 正在启动") : check("missing", "SchedulerService 不可用");
    } catch {
      checks.uds = check("missing", "SchedulerService UDS 不可连接");
      checks.serviceHealth = check("missing", "SchedulerService 不可用");
    }
  }

  const values = Object.values(checks);
  const failed = values.some((item) => ["missing", "stopped", "unreadable"].includes(item.state));
  const unknown = values.some((item) => item.state === "unknown");
  const linuxFailure = platform === "linux" && [checks.cronInstalled, checks.rsyslogRunning, checks.devLog, checks.syslogReadable, checks.utc8, checks.cronDirectoryWritable, checks.testFlow].some((item) => item.state === "missing" || item.state === "unreadable");
  const status: PreflightStatus = platform !== "linux" || linuxFailure ? "unavailable" : checks.cronRunning.state === "stopped" ? "user_action_required" : failed || unknown ? "degraded" : "ready";
  const message = status === "ready" ? "调度器依赖检查通过" : status === "user_action_required" ? "cron 尚未运行" : status === "unavailable" ? "调度器运行环境不可用" : "调度器依赖状态异常或尚未就绪";
  return { status, message, checks };
}

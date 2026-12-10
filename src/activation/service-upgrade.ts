import { readFile, readdir } from "node:fs/promises";
import * as path from "node:path";
import {
  tryAcquireSchedulerServiceLock,
  tryAcquireSchedulerStartupLock,
  tryAcquireSchedulerUpgradeLock,
} from "../service/locks";
import {
  deploySchedulerHelper,
  getSchedulerHelperVersion,
  waitForSchedulerHelper,
  DEFAULT_SCHEDULER_HELPER_PATH,
} from "../launcher/deploy";
import { SchedulerUdsClientError, requestSchedulerUds } from "../uds/client";
import { DEFAULT_SCHEDULER_SOCKET_PATH } from "../uds/server";

export const SCHEDULER_UPGRADE_LOCK_TIMEOUT_MILLISECONDS = 35_000;
export const SCHEDULER_UPGRADE_LOCK_POLL_MILLISECONDS = 100;
export const SCHEDULER_SERVICE_STOP_TIMEOUT_MILLISECONDS = 15_000;
export const SCHEDULER_SERVICE_STOP_POLL_MILLISECONDS = 100;

export interface SchedulerServiceVersionHealth {
  status: "starting" | "ready" | "degraded";
  service_version?: string;
}

export interface SchedulerServiceProcess {
  pid: number;
  startTime: string;
  argv: string[];
}

export interface SchedulerServiceStopWaitDependencies {
  isOwnerLockHeld: () => Promise<boolean>;
  isProcessCurrent: (identity: SchedulerServiceProcess, helperPath: string) => Promise<boolean>;
  now?: () => number;
  sleep?: (milliseconds: number) => Promise<void>;
}

export class SchedulerServiceUpgradeError extends Error {
  constructor(
    readonly code: "health_probe" | "lock_timeout" | "process_identity" | "stop_timeout" | "verification",
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "SchedulerServiceUpgradeError";
  }
}

export interface SchedulerServiceUpgradeDependencies {
  helperSourcePath: string;
  helperPath?: string;
  runtimeDirectory?: string;
  socketPath?: string;
  readHelperVersion?: (sourcePath: string) => Promise<string>;
  probeHealth?: (socketPath: string) => Promise<SchedulerServiceVersionHealth | null>;
  tryAcquireUpgradeLock?: () => Promise<(() => Promise<void>) | null>;
  tryAcquireStartupLock?: () => Promise<(() => Promise<void>) | null>;
  findServiceProcesses?: (helperPath: string) => Promise<SchedulerServiceProcess[]>;
  isOwnerLockHeld?: () => Promise<boolean>;
  isProcessCurrent?: (identity: SchedulerServiceProcess, helperPath: string) => Promise<boolean>;
  terminateProcess?: (pid: number) => void;
  waitForServiceStop?: (identity: SchedulerServiceProcess, helperPath: string, timeoutMilliseconds: number) => Promise<void>;
  deployHelper?: (sourcePath: string, runtimeDirectory: string) => Promise<string>;
  waitForHelper?: (helperPath: string) => Promise<void>;
  now?: () => number;
  sleep?: (milliseconds: number) => Promise<void>;
  lockTimeoutMilliseconds?: number;
  stopTimeoutMilliseconds?: number;
}

export async function ensureSchedulerServiceVersion(
  dependencies: SchedulerServiceUpgradeDependencies,
): Promise<string> {
  const helperPath = dependencies.helperPath ?? DEFAULT_SCHEDULER_HELPER_PATH;
  const runtimeDirectory = dependencies.runtimeDirectory ?? path.dirname(helperPath);
  const socketPath = dependencies.socketPath ?? DEFAULT_SCHEDULER_SOCKET_PATH;
  const readHelperVersion = dependencies.readHelperVersion ?? getSchedulerHelperVersion;
  const probeHealth = dependencies.probeHealth ?? ((socket) => probeSchedulerServiceHealth(socket));
  const tryAcquireUpgradeLock = dependencies.tryAcquireUpgradeLock ?? (() => tryAcquireSchedulerUpgradeLock(runtimeDirectory));
  const tryAcquireStartupLock = dependencies.tryAcquireStartupLock ?? (() => tryAcquireSchedulerStartupLock(runtimeDirectory));
  const deployHelper = dependencies.deployHelper ?? deploySchedulerHelper;
  const waitForHelper = dependencies.waitForHelper ?? waitForSchedulerHelper;
  const now = dependencies.now ?? Date.now;
  const sleep = dependencies.sleep ?? delay;
  const lockTimeout = dependencies.lockTimeoutMilliseconds ?? SCHEDULER_UPGRADE_LOCK_TIMEOUT_MILLISECONDS;
  const stopTimeout = dependencies.stopTimeoutMilliseconds ?? SCHEDULER_SERVICE_STOP_TIMEOUT_MILLISECONDS;
  const expectedVersion = await readHelperVersion(dependencies.helperSourcePath);

  const initialHealth = await probeHealth(socketPath);
  if (initialHealth?.service_version === expectedVersion) {
    return await deployHelper(dependencies.helperSourcePath, runtimeDirectory);
  }

  const releaseUpgrade = await acquireLockWithRetry(
    tryAcquireUpgradeLock,
    probeHealth,
    socketPath,
    expectedVersion,
    now,
    sleep,
    lockTimeout,
    "等待 SchedulerService 升级锁超时",
  );
  if (releaseUpgrade === null) return helperPath;

  let releaseStartup: (() => Promise<void>) | null | undefined;
  let mustStartAndVerify = false;
  try {
    try {
      releaseStartup = await acquireLockWithRetry(
        tryAcquireStartupLock,
        probeHealth,
        socketPath,
        expectedVersion,
        now,
        sleep,
        lockTimeout,
        "等待 SchedulerService 启动锁超时",
      );
      if (releaseStartup === null) return helperPath;

      const currentHealth = await probeHealth(socketPath);
      if (currentHealth?.service_version === expectedVersion) return helperPath;

      if (currentHealth !== null) {
        await stopMismatchedService(
          helperPath,
          runtimeDirectory,
          socketPath,
          dependencies,
          probeHealth,
          stopTimeout,
        );
      }

      await deployHelper(dependencies.helperSourcePath, runtimeDirectory);
      mustStartAndVerify = currentHealth !== null;
    } finally {
      if (releaseStartup) await releaseStartup();
    }

    if (mustStartAndVerify) {
      await waitForHelper(helperPath);
      const verifiedHealth = await probeHealth(socketPath);
      if (verifiedHealth?.status !== "ready" || verifiedHealth.service_version !== expectedVersion) {
        throw new SchedulerServiceUpgradeError("verification", "新版 SchedulerService 未以匹配版本达到 ready，拒绝继续使用旧服务");
      }
    }
    return helperPath;
  } finally {
    await releaseUpgrade();
  }
}

export async function probeSchedulerServiceHealth(
  socketPath = DEFAULT_SCHEDULER_SOCKET_PATH,
  request: typeof requestSchedulerUds = requestSchedulerUds,
): Promise<SchedulerServiceVersionHealth | null> {
  let response: unknown;
  try {
    response = await request(socketPath, { action: "health" });
  } catch (error) {
    if (isDefinitelyNoListener(error)) return null;
    throw new SchedulerServiceUpgradeError("health_probe", "无法可靠检查 SchedulerService health", { cause: error });
  }
  if (!isRecord(response) || !isHealthStatus(response.status)) {
    throw new SchedulerServiceUpgradeError("health_probe", "SchedulerService health 响应无效");
  }
  if (Object.hasOwn(response, "service_version") && typeof response.service_version !== "string") {
    throw new SchedulerServiceUpgradeError("health_probe", "SchedulerService health 的 service_version 格式无效");
  }
  return {
    status: response.status,
    ...(typeof response.service_version === "string" ? { service_version: response.service_version } : {}),
  };
}

async function acquireLockWithRetry(
  acquire: () => Promise<(() => Promise<void>) | null>,
  probeHealth: (socketPath: string) => Promise<SchedulerServiceVersionHealth | null>,
  socketPath: string,
  expectedVersion: string,
  now: () => number,
  sleep: (milliseconds: number) => Promise<void>,
  timeoutMilliseconds: number,
  timeoutMessage: string,
): Promise<(() => Promise<void>) | null> {
  if (!Number.isSafeInteger(timeoutMilliseconds) || timeoutMilliseconds <= 0) {
    throw new SchedulerServiceUpgradeError("lock_timeout", "SchedulerService 升级锁超时必须为正整数");
  }
  const deadline = now() + timeoutMilliseconds;
  while (now() < deadline) {
    const release = await acquire();
    if (release) return release;
    const health = await probeHealth(socketPath);
    if (health?.status === "ready" && health.service_version === expectedVersion) return null;
    await sleep(Math.min(SCHEDULER_UPGRADE_LOCK_POLL_MILLISECONDS, Math.max(1, deadline - now())));
  }
  throw new SchedulerServiceUpgradeError("lock_timeout", timeoutMessage);
}

async function stopMismatchedService(
  helperPath: string,
  runtimeDirectory: string,
  socketPath: string,
  dependencies: SchedulerServiceUpgradeDependencies,
  probeHealth: (socketPath: string) => Promise<SchedulerServiceVersionHealth | null>,
  timeoutMilliseconds: number,
): Promise<void> {
  const findProcesses = dependencies.findServiceProcesses ?? findSchedulerServiceProcesses;
  const isOwnerLockHeld = dependencies.isOwnerLockHeld ?? (() => schedulerOwnerLockIsHeld(runtimeDirectory));
  const isProcessCurrent = dependencies.isProcessCurrent ?? isSchedulerServiceProcessCurrent;
  const terminateProcess = dependencies.terminateProcess ?? ((pid) => process.kill(pid, "SIGTERM"));
  const waitForServiceStop = dependencies.waitForServiceStop ?? ((identity, serviceHelperPath, timeout) =>
    waitForSchedulerServiceStop(identity, serviceHelperPath, timeout, { isOwnerLockHeld, isProcessCurrent }));

  const processes = await findProcesses(helperPath);
  if (processes.length !== 1) {
    if (processes.length === 0 && await probeHealth(socketPath) === null) return;
    throw new SchedulerServiceUpgradeError("process_identity", "无法唯一确认持有 SchedulerService UDS 的 helper 进程，已停止升级");
  }
  const serviceProcess = processes[0];
  if (!isExpectedServiceCommand(serviceProcess, helperPath)) {
    throw new SchedulerServiceUpgradeError("process_identity", "SchedulerService 进程命令行不符合固定 helper 身份，已停止升级");
  }

  const lockHeld = await isOwnerLockHeld();
  const processCurrent = await isProcessCurrent(serviceProcess, helperPath);
  if (!lockHeld) {
    if (!processCurrent && await probeHealth(socketPath) === null) return;
    throw new SchedulerServiceUpgradeError("process_identity", "无法确认目标 SchedulerService 持有 owner lock，已停止升级");
  }
  if (!processCurrent) {
    await waitForServiceStop(serviceProcess, helperPath, timeoutMilliseconds);
    if (await probeHealth(socketPath) !== null) failStillListening();
    return;
  }

  try {
    terminateProcess(serviceProcess.pid);
  } catch (error) {
    if (!isNodeError(error) || error.code !== "ESRCH") {
      throw new SchedulerServiceUpgradeError("process_identity", "无法向已确认的旧 SchedulerService 发送 SIGTERM", { cause: error });
    }
  }
  await waitForServiceStop(serviceProcess, helperPath, timeoutMilliseconds);
  if (await probeHealth(socketPath) !== null) {
    throw new SchedulerServiceUpgradeError("stop_timeout", "旧 SchedulerService 进程退出后 UDS 仍可连接，已停止升级");
  }
}

function failStillListening(): never {
  throw new SchedulerServiceUpgradeError("process_identity", "目标 SchedulerService 退出状态不确定且 UDS 仍可连接，已停止升级");
}

export async function findSchedulerServiceProcesses(helperPath: string): Promise<SchedulerServiceProcess[]> {
  if (process.platform !== "linux") {
    throw new SchedulerServiceUpgradeError("process_identity", "当前环境无法安全检查 Linux SchedulerService 进程");
  }
  let processIds: string[];
  try {
    processIds = await readdir("/proc");
  } catch (error) {
    throw new SchedulerServiceUpgradeError("process_identity", "无法读取 /proc，不能安全升级 SchedulerService", { cause: error });
  }

  const expectedPath = path.resolve(helperPath);
  const matches: SchedulerServiceProcess[] = [];
  for (const processId of processIds) {
    if (!/^\d+$/.test(processId)) continue;
    const pid = Number(processId);
    let commandLine: string;
    try {
      commandLine = await readFile(`/proc/${processId}/cmdline`, "utf8");
    } catch (error) {
      if (isNodeError(error) && error.code === "ENOENT") continue;
      throw new SchedulerServiceUpgradeError("process_identity", "无法读取进程命令行，不能确认 SchedulerService 身份", { cause: error });
    }
    const argv = commandLine.split("\0");
    if (argv.at(-1) === "") argv.pop();
    if (argv.length < 3 || resolveArgumentPath(argv[1]) !== expectedPath || !argv.slice(2).includes("--service")) continue;
    if (argv.length !== 3 || argv[2] !== "--service") {
      throw new SchedulerServiceUpgradeError("process_identity", "发现参数异常的 SchedulerService helper 进程，已停止升级");
    }
    const startTime = await readProcessStartTime(pid);
    if (startTime !== null) matches.push({ pid, startTime, argv });
  }
  return matches;
}

export async function isSchedulerServiceProcessCurrent(
  identity: SchedulerServiceProcess,
  helperPath: string,
): Promise<boolean> {
  let commandLine: string;
  try {
    commandLine = await readFile(`/proc/${identity.pid}/cmdline`, "utf8");
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") return false;
    throw new SchedulerServiceUpgradeError("process_identity", "无法重新验证 SchedulerService 进程身份", { cause: error });
  }
  const argv = commandLine.split("\0");
  if (argv.at(-1) === "") argv.pop();
  if (!sameArguments(argv, identity.argv) || !isExpectedServiceCommand({ ...identity, argv }, helperPath)) return false;
  return (await readProcessStartTime(identity.pid)) === identity.startTime;
}

export async function waitForSchedulerServiceStop(
  identity: SchedulerServiceProcess,
  helperPath: string,
  timeoutMilliseconds: number,
  dependencies: SchedulerServiceStopWaitDependencies,
): Promise<void> {
  const now = dependencies.now ?? Date.now;
  const sleep = dependencies.sleep ?? delay;
  const deadline = now() + timeoutMilliseconds;
  while (now() < deadline) {
    const processCurrent = await dependencies.isProcessCurrent(identity, helperPath);
    const ownerLockHeld = await dependencies.isOwnerLockHeld();
    if (!processCurrent && !ownerLockHeld) return;
    await sleep(Math.min(SCHEDULER_SERVICE_STOP_POLL_MILLISECONDS, Math.max(1, deadline - now())));
  }
  throw new SchedulerServiceUpgradeError("stop_timeout", "旧 SchedulerService 未在超时前退出并释放 owner lock");
}

async function schedulerOwnerLockIsHeld(runtimeDirectory: string): Promise<boolean> {
  const release = await tryAcquireSchedulerServiceLock(runtimeDirectory);
  if (!release) return true;
  await release();
  return false;
}

async function readProcessStartTime(pid: number): Promise<string | null> {
  let stat: string;
  try {
    stat = await readFile(`/proc/${pid}/stat`, "utf8");
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") return null;
    throw new SchedulerServiceUpgradeError("process_identity", "无法读取 SchedulerService 进程启动标识", { cause: error });
  }
  const closingParenthesis = stat.lastIndexOf(")");
  const fields = closingParenthesis < 0 ? [] : stat.slice(closingParenthesis + 1).trim().split(/\s+/);
  const startTime = fields[19];
  if (!startTime || !/^\d+$/.test(startTime)) {
    throw new SchedulerServiceUpgradeError("process_identity", "SchedulerService 进程启动标识格式无效");
  }
  return startTime;
}

function isExpectedServiceCommand(identity: SchedulerServiceProcess, helperPath: string): boolean {
  return identity.argv.length === 3 &&
    resolveArgumentPath(identity.argv[1]) === path.resolve(helperPath) &&
    identity.argv[2] === "--service";
}

function resolveArgumentPath(value: string | undefined): string | undefined {
  if (!value) return undefined;
  return path.resolve(value);
}

function sameArguments(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function isDefinitelyNoListener(error: unknown): boolean {
  if (!(error instanceof SchedulerUdsClientError) || error.code !== "connection") return false;
  const cause = error.cause;
  return isNodeError(cause) && ["ENOENT", "ECONNREFUSED"].includes(cause.code ?? "");
}

function isHealthStatus(value: unknown): value is SchedulerServiceVersionHealth["status"] {
  return value === "starting" || value === "ready" || value === "degraded";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

async function delay(milliseconds: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, milliseconds));
}

import { chmod, lstat, mkdir, open } from "node:fs/promises";
import * as path from "node:path";
import * as lockfile from "proper-lockfile";
import { SchedulerServiceError } from "./errors";

const DIRECTORY_MODE = 0o700;
const ANCHOR_MODE = 0o600;
const LOCK_STALE_MILLISECONDS = 10_000;
const LOCK_UPDATE_MILLISECONDS = 5_000;

export async function ensureSchedulerRuntimeDirectory(runDirectory: string): Promise<void> {
  try {
    await mkdir(runDirectory, { recursive: true, mode: DIRECTORY_MODE });
    const directoryStat = await lstat(runDirectory);
    if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) {
      throw new Error("scheduler runtime path 不是普通目录");
    }
    if (process.platform !== "win32") await chmod(runDirectory, DIRECTORY_MODE);
  } catch (error) {
    throw new SchedulerServiceError("service_unavailable", "无法创建或保护 scheduler runtime 目录", { cause: error });
  }
}

export async function acquireSchedulerServiceLock(runDirectory: string): Promise<() => Promise<void>> {
  return acquireLock(runDirectory, ".scheduler-service-owner");
}

export async function acquireSchedulerStartupLock(runDirectory: string): Promise<() => Promise<void>> {
  return acquireLock(runDirectory, ".scheduler-startup");
}

export async function acquireSchedulerUpgradeLock(runDirectory: string): Promise<() => Promise<void>> {
  return acquireLock(runDirectory, ".scheduler-upgrade");
}

export async function tryAcquireSchedulerServiceLock(runDirectory: string): Promise<(() => Promise<void>) | null> {
  return tryAcquireLock(runDirectory, ".scheduler-service-owner");
}

export async function tryAcquireSchedulerStartupLock(runDirectory: string): Promise<(() => Promise<void>) | null> {
  return tryAcquireLock(runDirectory, ".scheduler-startup");
}

export async function tryAcquireSchedulerUpgradeLock(runDirectory: string): Promise<(() => Promise<void>) | null> {
  return tryAcquireLock(runDirectory, ".scheduler-upgrade");
}

async function tryAcquireLock(runDirectory: string, fileName: string): Promise<(() => Promise<void>) | null> {
  try {
    return await acquireLock(runDirectory, fileName);
  } catch (error) {
    if (error instanceof SchedulerServiceError && error.code === "conflict") return null;
    throw error;
  }
}

async function acquireLock(runDirectory: string, fileName: string): Promise<() => Promise<void>> {
  await ensureSchedulerRuntimeDirectory(runDirectory);
  const anchorPath = path.join(runDirectory, fileName);
  try {
    let anchor;
    try {
      anchor = await open(anchorPath, "wx", ANCHOR_MODE);
    } catch (error) {
      if (!isNodeError(error) || error.code !== "EEXIST") throw error;
      const anchorStat = await lstat(anchorPath);
      if (!anchorStat.isFile() || anchorStat.isSymbolicLink()) {
        throw new Error("scheduler lock anchor 不是普通文件");
      }
    }
    if (anchor) {
      await anchor.sync();
      await anchor.close();
    }
    if (process.platform !== "win32") await chmod(anchorPath, ANCHOR_MODE);

    return await lockfile.lock(anchorPath, {
      realpath: true,
      stale: LOCK_STALE_MILLISECONDS,
      update: LOCK_UPDATE_MILLISECONDS,
      retries: 0,
      onCompromised: () => {
        throw new Error("SchedulerService owner lock 已失效");
      },
    });
  } catch (error) {
    if (isNodeError(error) && error.code === "ELOCKED") {
      throw new SchedulerServiceError("conflict", "已有 SchedulerService 实例持有 owner lock", { cause: error });
    }
    throw new SchedulerServiceError("service_unavailable", "无法取得 scheduler owner lock", { cause: error });
  }
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

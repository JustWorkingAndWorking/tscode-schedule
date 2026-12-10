import { constants } from "node:fs";
import { chmod, chown, lstat, open, readFile, rename, rm, type FileHandle } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import * as path from "node:path";
import { ensureSchedulerRuntimeDirectory } from "../service/locks";

export const SCHEDULER_HELPER_NAME = "scheduler.bin";
export const SCHEDULER_HELPER_MARKER = "// TSCode Schedule helper 构建标记。";
export const DEFAULT_SCHEDULER_HELPER_PATH = "/run/tscode-schedule/scheduler.bin";

export class SchedulerHelperDeploymentError extends Error {
  constructor(readonly code: "invalid_bundle" | "owner_conflict" | "io_error", message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "SchedulerHelperDeploymentError";
  }
}

export async function deploySchedulerHelper(
  sourcePath: string,
  runtimeDirectory = path.dirname(DEFAULT_SCHEDULER_HELPER_PATH),
  replaceFile: typeof rename = rename,
): Promise<string> {
  let source: Buffer;
  try {
    source = await readFile(sourcePath);
  } catch (error) {
    throw new SchedulerHelperDeploymentError("invalid_bundle", "无法读取 scheduler.bin", { cause: error });
  }
  validateHelperBundle(sourcePath, source);
  await ensureSchedulerRuntimeDirectory(runtimeDirectory);
  if (process.platform !== "win32") {
    try {
      const directoryStat = await lstat(runtimeDirectory);
      if (directoryStat.uid !== 0 || directoryStat.gid !== 0) await chown(runtimeDirectory, 0, 0);
      await chmod(runtimeDirectory, 0o700);
    } catch (error) {
      throw new SchedulerHelperDeploymentError("io_error", "无法设置 helper 运行目录的 root:root/0700 权限", { cause: error });
    }
  }

  const helperPath = path.join(runtimeDirectory, SCHEDULER_HELPER_NAME);
  const existing = await readExistingHelper(helperPath);
  if (existing !== null) {
    if (existing.content.equals(source)) {
      await enforceHelperPermissions(helperPath, existing.stat.uid, existing.stat.gid, existing.stat.mode);
      return helperPath;
    }
  }

  const temporaryPath = path.join(runtimeDirectory, `.${SCHEDULER_HELPER_NAME}.${randomUUID()}.tmp`);
  let fileHandle: FileHandle | undefined;
  try {
    fileHandle = await open(temporaryPath, "wx", 0o755);
    await fileHandle.writeFile(source);
    await fileHandle.sync();
    if (process.platform !== "win32") {
      await fileHandle.chown(0, 0);
      await fileHandle.chmod(0o755);
    }
    await fileHandle.close();
    fileHandle = undefined;
    await replaceFile(temporaryPath, helperPath);
    if (process.platform !== "win32") {
      const directoryHandle = await open(runtimeDirectory, constants.O_RDONLY);
      try {
        await directoryHandle.sync();
      } finally {
        await directoryHandle.close();
      }
    }
    return helperPath;
  } catch (error) {
    if (fileHandle) {
      try {
        await fileHandle.close();
      } catch {
        // 保留原始部署错误。
      }
    }
    try {
      await rm(temporaryPath, { force: true });
    } catch {
      // 遗留临时文件不会被当作 helper 使用。
    }
    throw new SchedulerHelperDeploymentError("io_error", "无法原子部署 scheduler.bin", { cause: error });
  }
}

export function validateHelperBundle(sourcePath: string, source: Buffer): string {
  const lines = source.toString("utf8").split("\n");
  if (lines[0] !== "#!/usr/bin/env node" || !source.includes(SCHEDULER_HELPER_MARKER)) {
    throw new SchedulerHelperDeploymentError("invalid_bundle", "scheduler.bin 缺少有效的 Node shebang 或构建标记");
  }

  const result = spawnSync(process.execPath, [sourcePath, "--version"], {
    encoding: "utf8",
    timeout: 5000,
    windowsHide: true,
  });
  if (result.error || result.status !== 0 || !/^\d+\.\d+\.\d+\n?$/.test(result.stdout)) {
    throw new SchedulerHelperDeploymentError("invalid_bundle", "scheduler.bin 无法在当前 Node runtime 中通过版本检查", { cause: result.error });
  }
  return result.stdout.trim();
}

export async function getSchedulerHelperVersion(sourcePath: string): Promise<string> {
  let source: Buffer;
  try {
    source = await readFile(sourcePath);
  } catch (error) {
    throw new SchedulerHelperDeploymentError("invalid_bundle", "无法读取 scheduler.bin 构建产物", { cause: error });
  }
  return validateHelperBundle(sourcePath, source);
}

export async function waitForSchedulerHelper(
  helperPath: string,
  timeoutMilliseconds = 25_000,
  spawnProcess: typeof spawn = spawn,
): Promise<void> {
  if (!Number.isSafeInteger(timeoutMilliseconds) || timeoutMilliseconds <= 0) {
    throw new SchedulerHelperDeploymentError("io_error", "helper wait 超时必须为正整数");
  }

  await new Promise<void>((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = spawnProcess(helperPath, ["--wait"], {
        shell: false,
        windowsHide: true,
        stdio: "ignore",
      });
    } catch (error) {
      reject(new SchedulerHelperDeploymentError("io_error", "无法启动 scheduler.bin --wait", { cause: error }));
      return;
    }

    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve();
    };
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      finish(new SchedulerHelperDeploymentError("io_error", "scheduler.bin --wait 超时"));
    }, timeoutMilliseconds);

    child.once("error", (error) => finish(new SchedulerHelperDeploymentError("io_error", "无法启动 scheduler.bin --wait", { cause: error })));
    child.once("close", (code) => {
      if (code === 0) finish();
      else finish(new SchedulerHelperDeploymentError("io_error", `scheduler.bin --wait 失败，退出码 ${code ?? "未知"}`));
    });
  });
}

async function readExistingHelper(helperPath: string): Promise<{ content: Buffer; stat: { uid: number; gid: number; mode: number } } | null> {
  let fileHandle: FileHandle;
  try {
    const noFollow = process.platform === "win32" ? 0 : constants.O_NOFOLLOW;
    fileHandle = await open(helperPath, constants.O_RDONLY | noFollow);
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") return null;
    throw new SchedulerHelperDeploymentError("io_error", "无法检查现有 scheduler.bin 文件", { cause: error });
  }
  try {
    const stat = await fileHandle.stat();
    if (!stat.isFile()) throw new SchedulerHelperDeploymentError("owner_conflict", "scheduler.bin 路径不是普通文件");
    return { content: await fileHandle.readFile(), stat: { uid: stat.uid, gid: stat.gid, mode: stat.mode } };
  } catch (error) {
    if (error instanceof SchedulerHelperDeploymentError) throw error;
    throw new SchedulerHelperDeploymentError("io_error", "无法读取现有 scheduler.bin 文件", { cause: error });
  } finally {
    await fileHandle.close();
  }
}

async function enforceHelperPermissions(helperPath: string, uid: number, gid: number, mode: number): Promise<void> {
  if (process.platform === "win32") return;
  try {
    if (uid !== 0 || gid !== 0) await chown(helperPath, 0, 0);
    if ((mode & 0o777) !== 0o755) await chmod(helperPath, 0o755);
  } catch (error) {
    throw new SchedulerHelperDeploymentError("io_error", "无法设置 scheduler.bin 的 root:root/0755 权限", { cause: error });
  }
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

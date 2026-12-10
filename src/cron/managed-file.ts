import { constants } from "node:fs";
import { chmod, chown, lstat, mkdir, open, rename, rm, type FileHandle } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import * as path from "node:path";
import { isJobId, isTriggerId, isUtc8DateTime } from "../contracts/validation";
import { CRON_MANAGED_FILE_PATH, CRON_MANAGED_MARKER, renderCronProjectionEntry, type CronProjectionEntry } from "./projector";

export type CronFileErrorCode = "invalid_projection" | "owner_conflict" | "io_error";

export class CronFileError extends Error {
  constructor(readonly code: CronFileErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "CronFileError";
  }
}

export interface CronFileWriteResult {
  changed: boolean;
}

interface CronFileStat {
  uid: number;
  gid: number;
  mode: number;
}

export function parseManagedCronProjection(content: string): CronProjectionEntry[] {
  if (content.includes("\r")) throw new CronFileError("invalid_projection", "受管 cron 投影必须使用 LF 换行");
  const lines = content.split("\n");
  if (lines.at(-1) === "") lines.pop();
  if (lines[0] !== CRON_MANAGED_MARKER) {
    throw new CronFileError("owner_conflict", "cron 文件缺少正确的全局 owner marker");
  }
  if ((lines.length - 1) % 2 !== 0) {
    throw new CronFileError("owner_conflict", "cron 文件存在无法配对的 owner marker 或命令行");
  }

  const entries: CronProjectionEntry[] = [];
  const seen = new Set<string>();
  for (let index = 1; index < lines.length; index += 2) {
    const match = /^# tscode-schedule job=(\S+) trigger=(\S+) expected=(\S+)$/.exec(lines[index]);
    if (!match) throw new CronFileError("owner_conflict", "cron 文件包含无法验证的任务 marker");
    const [, jobId, triggerId, expectedAt] = match;
    if (!isJobId(jobId) || !isTriggerId(triggerId) || !isUtc8DateTime(expectedAt)) {
      throw new CronFileError("owner_conflict", "cron marker 中的 ID 或 expected_at 无效");
    }

    const key = `${jobId}\0${triggerId}\0${expectedAt}`;
    if (seen.has(key)) throw new CronFileError("owner_conflict", "cron 文件包含重复的任务 marker");
    seen.add(key);

    const entry = { jobId, triggerId, expectedAt };
    if (renderCronProjectionEntry(entry).line !== lines[index + 1]) {
      throw new CronFileError("owner_conflict", "cron 命令行与 owner marker 不匹配");
    }
    entries.push(entry);
  }
  return entries;
}

export async function writeManagedCronFile(
  content: string,
  filePath: string = CRON_MANAGED_FILE_PATH,
  replaceFile: typeof rename = rename,
): Promise<CronFileWriteResult> {
  try {
    parseManagedCronProjection(content);
  } catch (error) {
    if (error instanceof CronFileError) throw error;
    throw new CronFileError("invalid_projection", "目标 cron 投影无效", { cause: error });
  }

  const directory = path.dirname(filePath);
  await ensureTargetDirectory(directory);
  const existing = await readExistingCronFile(filePath);
  if (existing !== null && existing.content.length > 0) {
    try {
      parseManagedCronProjection(existing.content);
    } catch (error) {
      throw new CronFileError("owner_conflict", "拒绝覆盖无法验证归属的现有 cron 文件", { cause: error });
    }
    if (existing.content === content) {
      await enforceCronPermissions(filePath, existing.stat.uid, existing.stat.gid, existing.stat.mode);
      return { changed: false };
    }
  }

  const temporaryPath = path.join(directory, `.${path.basename(filePath)}.${randomUUID()}.tmp`);
  let fileHandle: FileHandle | undefined;
  try {
    fileHandle = await open(temporaryPath, "wx", 0o644);
    await fileHandle.writeFile(content, "utf8");
    await fileHandle.sync();
    if (process.platform !== "win32") {
      await fileHandle.chown(0, 0);
      await fileHandle.chmod(0o644);
    }
    await fileHandle.close();
    fileHandle = undefined;
    await replaceFile(temporaryPath, filePath);

    if (process.platform !== "win32") {
      const directoryHandle = await open(directory, constants.O_RDONLY);
      try {
        await directoryHandle.sync();
      } finally {
        await directoryHandle.close();
      }
    }
    return { changed: true };
  } catch (error) {
    if (fileHandle) {
      try {
        await fileHandle.close();
      } catch {
        // 保留原始写入错误。
      }
    }
    try {
      await rm(temporaryPath, { force: true });
    } catch {
      // 遗留临时文件不会被视为受管 cron 文件。
    }
    throw new CronFileError("io_error", "无法原子更新受管 cron 文件", { cause: error });
  }
}

async function ensureTargetDirectory(directory: string): Promise<void> {
  try {
    const directoryStat = await lstat(directory);
    if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) {
      throw new Error("cron 目标路径不是普通目录");
    }
  } catch (error) {
    throw new CronFileError("io_error", "cron 目标目录不可用", { cause: error });
  }
}

async function readExistingCronFile(filePath: string): Promise<{ content: string; stat: CronFileStat } | null> {
  let fileHandle: FileHandle;
  try {
    const noFollow = process.platform === "win32" ? 0 : constants.O_NOFOLLOW;
    fileHandle = await open(filePath, constants.O_RDONLY | noFollow);
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") return null;
    throw new CronFileError("io_error", "无法读取现有 cron 文件", { cause: error });
  }

  try {
    const fileStat = await fileHandle.stat();
    if (!fileStat.isFile()) throw new CronFileError("owner_conflict", "现有 cron 路径不是普通文件");
    return {
      content: await fileHandle.readFile("utf8"),
      stat: { uid: fileStat.uid, gid: fileStat.gid, mode: fileStat.mode },
    };
  } catch (error) {
    if (error instanceof CronFileError) throw error;
    throw new CronFileError("io_error", "无法读取现有 cron 文件", { cause: error });
  } finally {
    await fileHandle.close();
  }
}

async function enforceCronPermissions(filePath: string, uid: number, gid: number, mode: number): Promise<void> {
  if (process.platform === "win32") return;
  try {
    if (uid !== 0 || gid !== 0) await chown(filePath, 0, 0);
    if ((mode & 0o777) !== 0o644) await chmod(filePath, 0o644);
  } catch (error) {
    throw new CronFileError("io_error", "无法设置 cron 文件的 root:root/0644 权限", { cause: error });
  }
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

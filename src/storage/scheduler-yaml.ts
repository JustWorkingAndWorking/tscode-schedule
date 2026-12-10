import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, rename, rm, type FileHandle } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import * as path from "node:path";
import * as lockfile from "proper-lockfile";
import { LineCounter, parseDocument, stringify } from "yaml";
import { ContractValidationError, parseSchedulerDocument } from "../contracts/validation";
import type { SchedulerDocument } from "../contracts/types";
import {
  parseVersionedSchedulerFile,
  serializeCurrentSchedulerFile,
  UnsupportedSchedulerSchemaVersionError,
} from "./schema";

export const DEFAULT_SCHEDULER_DATA_DIRECTORY = "/root/.local/share/testagent";
export const SCHEDULER_FILE_NAME = "scheduler.yaml";

export type SchedulerYamlErrorCode =
  | "yaml_invalid"
  | "schema_invalid"
  | "unsupported_version"
  | "lock_error"
  | "write_error"
  | "io_error";

export class SchedulerYamlError extends Error {
  constructor(
    readonly code: SchedulerYamlErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "SchedulerYamlError";
  }
}

export function parseSchedulerYaml(source: string): SchedulerDocument {
  const lineCounter = new LineCounter();
  const document = parseDocument(source, {
    lineCounter,
    uniqueKeys: true,
    stringKeys: true,
    version: "1.2",
  });

  if (document.errors.length > 0) {
    const line = document.errors[0].linePos?.[0].line;
    throw new SchedulerYamlError(
      "yaml_invalid",
      line === undefined
        ? "scheduler.yaml 的 YAML 语法无效"
        : `scheduler.yaml 第 ${line} 行的 YAML 语法无效`,
    );
  }

  let value: unknown;
  try {
    value = document.toJS({ maxAliasCount: 0 });
  } catch (error) {
    throw new SchedulerYamlError("yaml_invalid", "scheduler.yaml 含有不支持的 YAML 引用或标记", { cause: error });
  }

  try {
    return parseVersionedSchedulerFile(value);
  } catch (error) {
    if (error instanceof UnsupportedSchedulerSchemaVersionError) {
      throw new SchedulerYamlError("unsupported_version", error.message, { cause: error });
    }
    if (error instanceof ContractValidationError) {
      const details = error.issues.map((issue) => `${issue.path}：${issue.message}`).join("；");
      throw new SchedulerYamlError("schema_invalid", `scheduler.yaml 数据校验失败：${details}`, { cause: error });
    }
    throw error;
  }
}

export function stringifySchedulerYaml(document: SchedulerDocument): string {
  const validated = parseSchedulerDocument(document);
  return stringify(serializeCurrentSchedulerFile(validated), { lineWidth: 0, sortMapEntries: false });
}

export class SchedulerYamlStore {
  readonly filePath: string;
  private readonly lockPath: string;
  private readonly commitListeners = new Set<() => void>();

  constructor(
    readonly dataDirectory = DEFAULT_SCHEDULER_DATA_DIRECTORY,
    private readonly replaceFile: typeof rename = rename,
  ) {
    this.filePath = path.join(dataDirectory, SCHEDULER_FILE_NAME);
    this.lockPath = path.join(dataDirectory, ".scheduler.lock");
  }

  async load(): Promise<SchedulerDocument> {
    return this.withDataLock(() => this.readOrInitialize());
  }

  async save(document: SchedulerDocument): Promise<void> {
    const validated = parseSchedulerDocument(document);
    await this.withDataLock(() => this.writeAtomically(validated));
    this.notifyCommit();
  }

  async updateDocument<T>(
    update: (current: SchedulerDocument) => { document: SchedulerDocument; result: T },
  ): Promise<T> {
    const result = await this.withDataLock(async () => {
      const current = await this.readOrInitialize();
      const outcome = update(current);
      const validated = parseSchedulerDocument(outcome.document);
      await this.writeAtomically(validated);
      return outcome.result;
    });
    this.notifyCommit();
    return result;
  }

  onCommit(listener: () => void): () => void {
    this.commitListeners.add(listener);
    return () => this.commitListeners.delete(listener);
  }

  private notifyCommit(): void {
    for (const listener of this.commitListeners) {
      try {
        listener();
      } catch {
        process.emitWarning("YAML 已提交，但 cron 对账通知失败");
      }
    }
  }

  private async withDataLock<T>(operation: () => Promise<T>): Promise<T> {
    await this.ensureDataDirectory();

    let release: (() => Promise<void>);
    try {
      release = await lockfile.lock(this.dataDirectory, {
        lockfilePath: this.lockPath,
        realpath: true,
        stale: 10000,
        update: 5000,
        retries: { retries: 40, factor: 1.2, minTimeout: 25, maxTimeout: 250 },
        onCompromised: () => {
          throw new Error("scheduler 数据目录锁已失效，当前操作已中止");
        },
      });
    } catch (error) {
      throw new SchedulerYamlError("lock_error", "无法取得 scheduler 数据目录锁", { cause: error });
    }

    let operationFailed = false;
    try {
      return await operation();
    } catch (error) {
      operationFailed = true;
      throw error;
    } finally {
      try {
        await release();
      } catch (error) {
        if (!operationFailed) {
          throw new SchedulerYamlError("lock_error", "无法释放 scheduler 数据目录锁", { cause: error });
        }
      }
    }
  }

  private async ensureDataDirectory(): Promise<void> {
    try {
      await mkdir(this.dataDirectory, { recursive: true, mode: 0o700 });
      const directoryStat = await lstat(this.dataDirectory);
      if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) {
        throw new Error("scheduler 数据路径不是普通目录");
      }
      if (process.platform !== "win32") await chmod(this.dataDirectory, 0o700);
    } catch (error) {
      throw new SchedulerYamlError("io_error", "无法创建或保护 scheduler 数据目录", { cause: error });
    }
  }

  private async readOrInitialize(): Promise<SchedulerDocument> {
    let fileHandle: FileHandle;
    try {
      const noFollow = process.platform === "win32" ? 0 : constants.O_NOFOLLOW;
      fileHandle = await open(this.filePath, constants.O_RDONLY | noFollow);
    } catch (error) {
      if (!isNodeError(error) || error.code !== "ENOENT") {
        throw new SchedulerYamlError("io_error", "无法打开 scheduler.yaml", { cause: error });
      }

      const emptyDocument: SchedulerDocument = {
        jobs: [],
      };
      await this.writeAtomically(emptyDocument);
      return emptyDocument;
    }

    let source: string;
    try {
      const fileStat = await fileHandle.stat();
      if (!fileStat.isFile()) throw new Error("scheduler.yaml 不是普通文件");
      if (process.platform !== "win32") await fileHandle.chmod(0o600);
      source = await fileHandle.readFile("utf8");
    } catch (error) {
      throw new SchedulerYamlError("io_error", "无法读取或保护 scheduler.yaml", { cause: error });
    } finally {
      await fileHandle.close();
    }
    return parseSchedulerYaml(source);
  }

  private async writeAtomically(document: SchedulerDocument): Promise<void> {
    const source = stringifySchedulerYaml(document);
    const temporaryPath = path.join(this.dataDirectory, `.${SCHEDULER_FILE_NAME}.${randomUUID()}.tmp`);
    let fileHandle: FileHandle | undefined;

    try {
      fileHandle = await open(temporaryPath, "wx", 0o600);
      await fileHandle.writeFile(source, "utf8");
      await fileHandle.sync();
      if (process.platform !== "win32") await fileHandle.chmod(0o600);
      await fileHandle.close();
      fileHandle = undefined;
      await this.replaceFile(temporaryPath, this.filePath);

      if (process.platform !== "win32") {
        const directoryHandle = await open(this.dataDirectory, constants.O_RDONLY);
        try {
          await directoryHandle.sync();
        } finally {
          await directoryHandle.close();
        }
      }
    } catch (error) {
      if (fileHandle) {
        try {
          await fileHandle.close();
        } catch {
          // 保留原始写入错误，避免被次要的关闭错误覆盖。
        }
      }
      try {
        await rm(temporaryPath, { force: true });
      } catch {
        // 遗留临时文件不会作为任务数据来源。
      }
      throw new SchedulerYamlError("write_error", "无法原子保存 scheduler.yaml", { cause: error });
    }
  }
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

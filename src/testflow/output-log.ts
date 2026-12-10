import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { StringDecoder } from "node:string_decoder";

export const TESTFLOW_OUTPUT_LOG_PATH = "/var/log/sdtlog";
export const TESTFLOW_OUTPUT_LOG_MODE = 0o600;

export interface TestFlowOutputRunMetadata {
  task_id: string;
  source: "manual" | "cron";
  stage_id: string;
  trigger_id?: string;
  expected_at?: string;
}

export interface TestFlowOutputRunResult {
  exit_code: number | null;
  signal: NodeJS.Signals | null;
  spawn_error: boolean;
  output_log_error: boolean;
}

export interface TestFlowOutputLogSession {
  writeOutput(chunk: Buffer): Promise<void>;
  finish(result: TestFlowOutputRunResult): Promise<void>;
}

export interface TestFlowOutputLogLike {
  beginRun(metadata: TestFlowOutputRunMetadata): Promise<TestFlowOutputLogSession>;
}

type OutputLogFile = Pick<FileHandle, "stat" | "write" | "close">;

export interface TestFlowOutputLogOptions {
  path?: string;
  openFile?: (filePath: string, flags: number, mode: number) => Promise<OutputLogFile>;
  effectiveUid?: () => number | undefined;
  noFollowFlag?: number;
  now?: () => number;
  createRunId?: () => string;
}

export class TestFlowOutputLog implements TestFlowOutputLogLike {
  private readonly filePath: string;
  private readonly openFile: NonNullable<TestFlowOutputLogOptions["openFile"]>;
  private readonly effectiveUid: () => number | undefined;
  private readonly noFollowFlag: number | undefined;
  private readonly now: () => number;
  private readonly createRunId: () => string;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(options: TestFlowOutputLogOptions = {}) {
    this.filePath = options.path ?? TESTFLOW_OUTPUT_LOG_PATH;
    this.openFile = options.openFile ?? ((filePath, flags, mode) => open(filePath, flags, mode));
    this.effectiveUid = options.effectiveUid ?? (() => process.geteuid?.());
    this.noFollowFlag = options.noFollowFlag ?? constants.O_NOFOLLOW;
    this.now = options.now ?? Date.now;
    this.createRunId = options.createRunId ?? randomUUID;
  }

  async beginRun(metadata: TestFlowOutputRunMetadata): Promise<TestFlowOutputLogSession> {
    if (this.noFollowFlag === undefined) throw new Error("TestFlow 输出日志不可用或权限不安全");
    const flags = constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | this.noFollowFlag;
    let file: OutputLogFile;
    try {
      file = await this.openFile(this.filePath, flags, TESTFLOW_OUTPUT_LOG_MODE);
    } catch {
      throw new Error("TestFlow 输出日志不可用或权限不安全");
    }

    try {
      const uid = this.effectiveUid();
      const stat = await file.stat();
      if (
        uid === undefined ||
        !stat.isFile() ||
        stat.uid !== uid ||
        (stat.mode & 0o7777) !== TESTFLOW_OUTPUT_LOG_MODE
      ) {
        throw new Error("TestFlow 输出日志不可用或权限不安全");
      }
    } catch {
      await file.close().catch(() => undefined);
      throw new Error("TestFlow 输出日志不可用或权限不安全");
    }

    const runId = this.createRunId();
    const startedAt = timestamp(this.now());
    const session = new TestFlowOutputLogSessionImpl(this, file, runId, metadata, startedAt, this.now);
    try {
      await session.writeFrame({ type: "run_begin", time: startedAt, run_id: runId, started_at: startedAt, ...metadata });
    } catch {
      await file.close().catch(() => undefined);
      throw new Error("TestFlow 输出日志不可用或权限不安全");
    }
    return session;
  }

  enqueueWrite(file: OutputLogFile, text: string): Promise<void> {
    const bytes = Buffer.from(text, "utf8");
    const write = this.writeQueue.then(() => writeAll(file, bytes));
    const safeWrite = write.catch(() => {
      throw new Error("TestFlow 输出日志不可用或权限不安全");
    });
    this.writeQueue = safeWrite.catch(() => undefined);
    return safeWrite;
  }
}

class TestFlowOutputLogSessionImpl implements TestFlowOutputLogSession {
  private readonly decoder = new StringDecoder("utf8");
  private finished = false;

  constructor(
    private readonly owner: TestFlowOutputLog,
    private readonly file: OutputLogFile,
    private readonly runId: string,
    private readonly metadata: TestFlowOutputRunMetadata,
    private readonly startedAt: string,
    private readonly now: () => number,
  ) {}

  async writeOutput(chunk: Buffer): Promise<void> {
    if (this.finished) throw new Error("TestFlow 输出日志不可用或权限不安全");
    const text = this.decoder.write(chunk);
    if (text) await this.writeFrame({ type: "output", time: timestamp(this.now()), run_id: this.runId, text });
  }

  async finish(result: TestFlowOutputRunResult): Promise<void> {
    if (this.finished) return;
    this.finished = true;
    let failed = false;
    const remainder = this.decoder.end();
    try {
      if (remainder) await this.writeFrame({ type: "output", time: timestamp(this.now()), run_id: this.runId, text: remainder });
    } catch {
      failed = true;
    }
    try {
      const endedAt = timestamp(this.now());
      await this.writeFrame({
        type: "run_end",
        time: endedAt,
        ended_at: endedAt,
        started_at: this.startedAt,
        run_id: this.runId,
        ...this.metadata,
        ...result,
      });
    } catch {
      failed = true;
    }
    try {
      await this.file.close();
    } catch {
      failed = true;
    }
    if (failed) throw new Error("TestFlow 输出日志不可用或权限不安全");
  }

  writeFrame(frame: Record<string, unknown>): Promise<void> {
    return this.owner.enqueueWrite(this.file, `${JSON.stringify(frame)}\n`);
  }
}

async function writeAll(file: OutputLogFile, bytes: Buffer): Promise<void> {
  let offset = 0;
  while (offset < bytes.length) {
    const result = await file.write(bytes, offset, bytes.length - offset, null);
    if (result.bytesWritten <= 0) throw new Error("TestFlow 输出日志不可用或权限不安全");
    offset += result.bytesWritten;
  }
}

function timestamp(milliseconds: number): string {
  return new Date(milliseconds).toISOString();
}

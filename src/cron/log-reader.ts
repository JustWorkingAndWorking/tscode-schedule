import { constants } from "node:fs";
import { lstat, open, type FileHandle } from "node:fs/promises";
import { isJobId, isTriggerId, isUtc8DateTime } from "../contracts/validation";
import type { JobId, TriggerId, Utc8DateTime } from "../contracts/types";
import { SCHEDULER_BINARY_PATH } from "./projector";

export const DEFAULT_CRON_SYSLOG_PATH = "/var/log/syslog";
export const MAX_CRON_SYSLOG_READ_BYTES = 16 * 1024 * 1024;

export type CronRunOutcome = "running" | "success" | "failure" | "unknown";
export type CronRunSource = "cron" | "manual";

export interface CronRunHistoryEntry {
  pid: string;
  source: CronRunSource;
  job_id: JobId;
  trigger_id?: TriggerId;
  expected_at?: Utc8DateTime;
  requested_at?: Utc8DateTime;
  started_at: string;
  ended_at: string | null;
  exit_code: number | null;
  outcome: CronRunOutcome;
}

export interface CronHistorySnapshot {
  status: "ready" | "degraded";
  history_complete: false;
  runs: CronRunHistoryEntry[];
  warnings: string[];
}

interface CronLogRecord {
  timestamp: string;
  pid: string;
  event: "CMD" | "END" | "CMDEND" | "FAILED" | "TESTFLOW_FAILED";
  body: string;
}

interface FileIdentity {
  dev: number;
  ino: number;
  size: number;
}

const MONTHS: Record<string, number> = {
  Jan: 1,
  Feb: 2,
  Mar: 3,
  Apr: 4,
  May: 5,
  Jun: 6,
  Jul: 7,
  Aug: 8,
  Sep: 9,
  Oct: 10,
  Nov: 11,
  Dec: 12,
};

export function parseCronSyslog(content: string, nowEpochMilliseconds: number): CronHistorySnapshot {
  const warnings: string[] = [];
  const runs: CronRunHistoryEntry[] = [];
  const pendingByPid = new Map<string, CronRunHistoryEntry>();
  const manualByPid = new Map<string, CronRunHistoryEntry>();
  const asyncFailurePids = new Set<string>();
  const asyncFailureIdentities = new Set<string>();

  for (const line of content.split("\n")) {
    const normalizedLine = line.endsWith("\r") ? line.slice(0, -1) : line;
    if (!normalizedLine.includes(" CRON[")) continue;
    const record = parseCronLogRecord(normalizedLine, nowEpochMilliseconds);
    if (!record) {
      warnings.push("存在无法解析的 Cron 日志行");
      continue;
    }

    if (record.event === "CMD" || record.event === "FAILED" || record.event === "TESTFLOW_FAILED") {
      if (!record.body.includes(SCHEDULER_BINARY_PATH)) continue;
      const identity = parseManagedCommand(record.body);
      if (!identity) {
        warnings.push("存在缺少有效 job/trigger/expectedAt 的 scheduler 命令日志");
        continue;
      }

      const manual = identity.source === "manual";
      const asynchronousFailure = record.event === "TESTFLOW_FAILED";
      const failed = record.event !== "CMD";
      const run: CronRunHistoryEntry = {
        pid: record.pid,
        ...identity,
        started_at: manual ? identity.requested_at : record.timestamp,
        ended_at: failed || manual ? record.timestamp : null,
        exit_code: failed ? parseExitCode(record.body) : manual ? 0 : null,
        outcome: failed ? "failure" : manual ? "success" : "running",
      };

      if (asynchronousFailure) {
        const existing = manual
          ? manualByPid.get(record.pid)
          : findScheduledRun(runs, identity);
        if (existing) {
          existing.ended_at = record.timestamp;
          existing.exit_code = run.exit_code;
          existing.outcome = "failure";
          asyncFailurePids.add(record.pid);
          asyncFailureIdentities.add(managedIdentityKey(identity));
          for (const [pid, pendingRun] of pendingByPid) {
            if (pendingRun === existing) pendingByPid.delete(pid);
          }
          continue;
        }
        asyncFailurePids.add(record.pid);
        asyncFailureIdentities.add(managedIdentityKey(identity));
      } else if (record.event === "CMD") {
        const asyncFailureEarlier = manual
          ? asyncFailurePids.has(record.pid)
          : asyncFailureIdentities.has(managedIdentityKey(identity));
        if (asyncFailureEarlier) {
          const existing = manual ? manualByPid.get(record.pid) : findScheduledRun(runs, identity);
          if (existing && !manual) {
            existing.pid = record.pid;
            existing.started_at = record.timestamp;
          }
          continue;
        }
      }

      runs.push(run);
      if (record.event === "CMD" && !manual) pendingByPid.set(record.pid, run);
      if (manual) manualByPid.set(record.pid, run);
      continue;
    }

    const pending = pendingByPid.get(record.pid);
    if (!pending) continue;
    const exitCode = parseExitCode(record.body);
    pending.ended_at = record.timestamp;
    pending.exit_code = exitCode;
    pending.outcome = exitCode === null ? "unknown" : exitCode === 0 ? "success" : "failure";
    pendingByPid.delete(record.pid);
  }

  return {
    status: warnings.length === 0 ? "ready" : "degraded",
    history_complete: false,
    runs,
    warnings: [...new Set(warnings)],
  };
}

function managedIdentityKey(identity: ManagedRunIdentity): string {
  return identity.source === "manual"
    ? `manual:${identity.job_id}:${identity.requested_at}`
    : `cron:${identity.job_id}:${identity.trigger_id}:${identity.expected_at}`;
}

function findScheduledRun(
  runs: readonly CronRunHistoryEntry[],
  identity: ManagedRunIdentity,
): CronRunHistoryEntry | undefined {
  if (identity.source !== "cron") return undefined;
  for (let index = runs.length - 1; index >= 0; index -= 1) {
    const run = runs[index];
    if (run.source === "cron" && run.job_id === identity.job_id && run.trigger_id === identity.trigger_id && run.expected_at === identity.expected_at) {
      return run;
    }
  }
  return undefined;
}

export class CronLogReader {
  private previousIdentity: FileIdentity | undefined;

  constructor(
    private readonly filePath = DEFAULT_CRON_SYSLOG_PATH,
    private readonly maxReadBytes = MAX_CRON_SYSLOG_READ_BYTES,
    private readonly openLogFile: typeof open = open,
  ) {}

  async read(
    nowEpochMilliseconds: number = Date.now(),
    sources: { rsyslogAvailable?: boolean; devLogAvailable?: boolean } = {},
  ): Promise<CronHistorySnapshot> {
    const warnings: string[] = [];
    if (sources.rsyslogAvailable === false) warnings.push("rsyslog 未运行，cron 历史可能不完整");
    if (sources.devLogAvailable === false) warnings.push("/dev/log 不可用，cron 历史可能不完整");

    let fileHandle: FileHandle;
    try {
      const noFollow = process.platform === "win32" ? 0 : constants.O_NOFOLLOW;
      fileHandle = await this.openLogFile(this.filePath, constants.O_RDONLY | noFollow);
    } catch (error) {
      const reason = isNodeError(error) && error.code === "ENOENT"
        ? "cron syslog 文件不存在"
        : "cron syslog 文件不可读";
      return this.degradedSnapshot([...warnings, reason]);
    }

    let text: string;
    let openedIdentity: FileIdentity;
    try {
      const fileStat = await fileHandle.stat();
      if (!fileStat.isFile()) return this.degradedSnapshot([...warnings, "cron syslog 路径不是普通文件"]);
      openedIdentity = { dev: fileStat.dev, ino: fileStat.ino, size: fileStat.size };
      const start = Math.max(0, fileStat.size - this.maxReadBytes);
      const buffer = Buffer.alloc(fileStat.size - start);
      const { bytesRead } = await fileHandle.read(buffer, 0, buffer.length, start);
      text = buffer.subarray(0, bytesRead).toString("utf8");
      if (start > 0) {
        const firstNewline = text.indexOf("\n");
        text = firstNewline < 0 ? "" : text.slice(firstNewline + 1);
        warnings.push("cron syslog 超过读取上限，较早日志已截断");
      }
    } catch {
      return this.degradedSnapshot([...warnings, "读取 cron syslog 失败"]);
    } finally {
      await fileHandle.close();
    }

    if (this.previousIdentity) {
      if (
        this.previousIdentity.dev !== openedIdentity.dev ||
        this.previousIdentity.ino !== openedIdentity.ino ||
        openedIdentity.size < this.previousIdentity.size
      ) {
        warnings.push("检测到 cron syslog 轮转或截断");
      }
    }
    this.previousIdentity = openedIdentity;

    try {
      const currentPathStat = await lstat(this.filePath);
      if (currentPathStat.isSymbolicLink() || currentPathStat.dev !== openedIdentity.dev || currentPathStat.ino !== openedIdentity.ino) {
        warnings.push("读取期间 cron syslog 已轮转");
      }
    } catch {
      warnings.push("读取后 cron syslog 路径已不可用");
    }

    const parsed = parseCronSyslog(text, nowEpochMilliseconds);
    warnings.push(...parsed.warnings);
    return {
      status: warnings.length === 0 ? "ready" : "degraded",
      history_complete: false,
      runs: parsed.runs,
      warnings: [...new Set(warnings)],
    };
  }

  private degradedSnapshot(warnings: string[]): CronHistorySnapshot {
    return { status: "degraded", history_complete: false, runs: [], warnings: [...new Set(warnings)] };
  }
}

function parseCronLogRecord(line: string, nowEpochMilliseconds: number): CronLogRecord | null {
  const iso = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))\s+\S+\s+CRON\[(\d+)\]:\s+\(([^)]+)\)\s+(CMD|END|CMDEND|FAILED|TESTFLOW_FAILED)\s+\((.*)\)$/.exec(line);
  if (iso) {
    const timestamp = normalizeIsoTimestamp(iso[1]);
    if (!timestamp) return null;
    return { timestamp, pid: iso[2], event: normalizeEvent(iso[4]), body: iso[5] };
  }

  const rfc3164 = /^([A-Z][a-z]{2}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2})\s+\S+\s+CRON\[(\d+)\]:\s+\(([^)]+)\)\s+(CMD|END|CMDEND|FAILED|TESTFLOW_FAILED)\s+\((.*)\)$/.exec(line);
  if (!rfc3164) return null;
  const timestamp = inferRfc3164Timestamp(rfc3164[1], nowEpochMilliseconds);
  if (!timestamp) return null;
  return { timestamp, pid: rfc3164[2], event: normalizeEvent(rfc3164[4]), body: rfc3164[5] };
}

function normalizeEvent(event: string): CronLogRecord["event"] {
  return event === "CMDEND" ? "END" : event as CronLogRecord["event"];
}

type ManagedRunIdentity =
  | { source: "cron"; job_id: JobId; trigger_id: TriggerId; expected_at: Utc8DateTime }
  | { source: "manual"; job_id: JobId; requested_at: Utc8DateTime };

function parseManagedCommand(body: string): ManagedRunIdentity | null {
  const manual = /\/run\/tscode-schedule\/scheduler\.bin\s+--manual-run\s+--job-id\s+(\S+)\s+--requested-at\s+(\S+)/.exec(body);
  if (manual && isJobId(manual[1]) && isUtc8DateTime(manual[2])) {
    return { source: "manual", job_id: manual[1], requested_at: manual[2] };
  }
  const match = /--wait\s+&&\s+\/run\/tscode-schedule\/scheduler\.bin\s+--dispatch\s+--job-id\s+(\S+)\s+--trigger-id\s+(\S+)\s+--expected-at\s+(\S+)/.exec(body);
  if (!match || !isJobId(match[1]) || !isTriggerId(match[2]) || !isUtc8DateTime(match[3])) return null;
  return { source: "cron", job_id: match[1], trigger_id: match[2], expected_at: match[3] };
}

function parseExitCode(body: string): number | null {
  const match = /exit status (\d+)/.exec(body);
  return match ? Number(match[1]) : null;
}

function normalizeIsoTimestamp(value: string): string | null {
  const epochMilliseconds = Date.parse(value);
  if (!Number.isFinite(epochMilliseconds)) return null;
  const date = new Date(epochMilliseconds + 8 * 60 * 60 * 1000);
  const year = date.getUTCFullYear();
  if (year < 1 || year > 9999) return null;
  return `${String(year).padStart(4, "0")}-${String(date.getUTCMonth() + 1).padStart(2, "0")}-${String(date.getUTCDate()).padStart(2, "0")}T${String(date.getUTCHours()).padStart(2, "0")}:${String(date.getUTCMinutes()).padStart(2, "0")}:${String(date.getUTCSeconds()).padStart(2, "0")}+08:00`;
}

function inferRfc3164Timestamp(value: string, nowEpochMilliseconds: number): string | null {
  const match = /^([A-Z][a-z]{2})\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})$/.exec(value);
  if (!match) return null;
  const month = MONTHS[match[1]];
  const day = Number(match[2]);
  const hour = Number(match[3]);
  const minute = Number(match[4]);
  const second = Number(match[5]);
  if (!month || day < 1 || hour > 23 || minute > 59 || second > 60) return null;

  const nowYear = new Date(nowEpochMilliseconds + 8 * 60 * 60 * 1000).getUTCFullYear();
  const candidates: number[] = [];
  for (const year of [nowYear - 1, nowYear, nowYear + 1]) {
    const localDate = new Date(0);
    localDate.setUTCFullYear(year, month - 1, day);
    localDate.setUTCHours(hour, minute, second, 0);
    if (localDate.getUTCFullYear() !== year || localDate.getUTCMonth() + 1 !== month || localDate.getUTCDate() !== day) continue;

    const utcDate = new Date(0);
    utcDate.setUTCFullYear(year, month - 1, day);
    utcDate.setUTCHours(hour - 8, minute, second, 0);
    candidates.push(utcDate.getTime());
  }
  if (candidates.length === 0) return null;
  const closest = candidates.reduce((best, candidate) =>
    Math.abs(candidate - nowEpochMilliseconds) < Math.abs(best - nowEpochMilliseconds) ? candidate : best,
  );
  return normalizeIsoTimestamp(new Date(closest).toISOString());
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

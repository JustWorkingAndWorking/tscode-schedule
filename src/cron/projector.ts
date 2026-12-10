import { isJobId, isTriggerId, isUtc8DateTime, parseSchedulerDocument } from "../contracts/validation";
import type { SchedulerDocument, Utc8DateTime } from "../contracts/types";
import { getUpcomingOccurrences } from "./occurrence";
import { toEpochMinute } from "./time";

export const CRON_MANAGED_FILE_PATH = "/etc/cron.d/tscode-schedule";
export const CRON_MANAGED_MARKER = "# tscode-schedule-managed:v1";
export const SCHEDULER_BINARY_PATH = "/run/tscode-schedule/scheduler.bin";

export interface CronProjectionEntry {
  jobId: string;
  triggerId: string;
  expectedAt: Utc8DateTime;
}

export interface RenderedCronProjectionEntry {
  marker: string;
  line: string;
}

export function generateCronProjection(document: SchedulerDocument, nowEpochMilliseconds: number): string {
  const validated = parseSchedulerDocument(document);
  if (!Number.isFinite(nowEpochMilliseconds)) throw new Error("Cron 投影时间必须是有效的毫秒时间戳");

  const rows: CronProjectionEntry[] = [];
  for (const job of [...validated.jobs].sort((left, right) => compareText(left.id, right.id))) {
    if (!job.enabled) continue;
    for (const trigger of [...job.triggers].sort((left, right) => compareText(left.id, right.id))) {
      for (const occurrence of getUpcomingOccurrences(trigger, job.created_at, nowEpochMilliseconds)) {
        rows.push({
          jobId: job.id,
          triggerId: trigger.id,
          expectedAt: occurrence.expected_at,
        });
      }
    }
  }

  rows.sort((left, right) =>
    compareText(left.jobId, right.jobId) ||
    compareText(left.triggerId, right.triggerId) ||
    toEpochMinute(left.expectedAt) - toEpochMinute(right.expectedAt),
  );

  const lines = [CRON_MANAGED_MARKER];
  for (const row of rows) {
    const rendered = renderCronProjectionEntry(row);
    lines.push(rendered.marker, rendered.line);
  }
  return `${lines.join("\n")}\n`;
}

export function renderCronProjectionEntry(entry: CronProjectionEntry): RenderedCronProjectionEntry {
  if (!isJobId(entry.jobId) || !isTriggerId(entry.triggerId) || !isUtc8DateTime(entry.expectedAt)) {
    throw new Error("Cron 投影项包含无效的 ID 或 expected_at");
  }
  const cron = oneTimeCronExpression(entry.expectedAt);
  return {
    marker: `# tscode-schedule job=${entry.jobId} trigger=${entry.triggerId} expected=${entry.expectedAt}`,
    line: `${cron} root ${SCHEDULER_BINARY_PATH} --wait && ${SCHEDULER_BINARY_PATH} --dispatch --job-id ${entry.jobId} --trigger-id ${entry.triggerId} --expected-at ${entry.expectedAt}`,
  };
}

function oneTimeCronExpression(expectedAt: Utc8DateTime): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})\+08:00$/.exec(expectedAt);
  if (!match) throw new Error("expected_at 必须是有效的 UTC+08:00 时间");
  const [, , month, day, hour, minute] = match;
  return `${Number(minute)} ${Number(hour)} ${Number(day)} ${Number(month)} *`;
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

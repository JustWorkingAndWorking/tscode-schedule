import type { IntervalEvery, Trigger, TriggerInput, Utc8DateTime } from "../contracts/types";
import { isUtc8DateTime } from "../contracts/validation";
import { matchesCronExpression, parseCronExpression } from "./expression";
import {
  daysInUtcMonth,
  epochDayAtUtc8Minute,
  floorEpochMinute,
  fromEpochMinute,
  MINUTES_PER_DAY,
  toEpochMinute,
  utc8PartsAtEpochDay,
  utc8PartsToEpochMinute,
  utc8WeekdayAtEpochDay,
  Utc8TimeError,
} from "./time";

const MAX_GREGORIAN_CYCLE_DAYS = 146_097;
export const MAX_FUTURE_OCCURRENCES = 3;

export class OccurrenceCalculationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OccurrenceCalculationError";
  }
}

export type OccurrenceDispatchErrorCode = "trigger_already_handled" | "stale_occurrence" | "not_due" | "invalid_schedule";

export class OccurrenceDispatchError extends Error {
  constructor(readonly code: OccurrenceDispatchErrorCode, message: string) {
    super(message);
    this.name = "OccurrenceDispatchError";
  }
}

export function getNextOccurrence(
  trigger: TriggerInput,
  createdAt: Utc8DateTime,
  lastHandledAt: Utc8DateTime | null,
  afterExclusive: Utc8DateTime,
): Utc8DateTime | null {
  const createdMinute = toEpochMinute(createdAt);
  const afterMinute = toEpochMinute(afterExclusive);
  let lowerBound = Math.max(createdMinute, afterMinute);
  if (lastHandledAt !== null) lowerBound = Math.max(lowerBound, toEpochMinute(lastHandledAt));

  const startAt = trigger.start_at === undefined ? undefined : toEpochMinute(trigger.start_at);
  const endAt = trigger.end_at === undefined ? undefined : toEpochMinute(trigger.end_at);
  if (startAt !== undefined) lowerBound = Math.max(lowerBound, startAt - 1);
  if (endAt !== undefined && lowerBound >= endAt) return null;

  if (trigger.type === "one_shot") {
    const runAt = toEpochMinute(trigger.run_at);
    return runAt > lowerBound && (endAt === undefined || runAt <= endAt)
      ? trigger.run_at
      : null;
  }

  if (trigger.type === "cron") {
    return getNextCronOccurrence(parseCronExpression(trigger.expression), lowerBound, endAt);
  }

  return getNextIntervalOccurrence(trigger.every, createdMinute, lowerBound, endAt);
}

export function getNextCronOccurrence(
  expression: ReturnType<typeof parseCronExpression>,
  afterExclusive: number,
  endAt?: number,
): Utc8DateTime | null {
  if (!Number.isSafeInteger(afterExclusive)) throw new OccurrenceCalculationError("Cron 搜索起点必须是安全分钟时间戳");
  if (endAt !== undefined && afterExclusive >= endAt) return null;

  const firstDay = epochDayAtUtc8Minute(afterExclusive + 1);
  const minutes = [...expression.minute].sort((left, right) => left - right);
  const hours = [...expression.hour].sort((left, right) => left - right);

  for (let offset = 0; offset < MAX_GREGORIAN_CYCLE_DAYS; offset += 1) {
    const epochDay = firstDay + offset;
    const { year, month, day } = utc8PartsAtEpochDay(epochDay);
    if (year < 1 || year > 9999) return null;
    if (!expression.month.has(month) || !cronDayMatches(expression, epochDay, day)) continue;

    for (const hour of hours) {
      for (const minute of minutes) {
        const candidate = epochDay * MINUTES_PER_DAY + hour * 60 + minute - 8 * 60;
        if (candidate <= afterExclusive) continue;
        if (endAt !== undefined && candidate > endAt) return null;
        return fromEpochMinute(candidate);
      }
    }
  }
  return null;
}

function cronDayMatches(
  expression: ReturnType<typeof parseCronExpression>,
  epochDay: number,
  dayOfMonth: number,
): boolean {
  const dayOfWeek = utc8WeekdayAtEpochDay(epochDay);
  const dayOfMonthMatches = expression.dayOfMonth.has(dayOfMonth);
  const dayOfWeekMatches = expression.dayOfWeek.has(dayOfWeek);
  if (expression.dayOfMonthIsWildcard && expression.dayOfWeekIsWildcard) return true;
  if (expression.dayOfMonthIsWildcard) return dayOfWeekMatches;
  if (expression.dayOfWeekIsWildcard) return dayOfMonthMatches;
  return dayOfMonthMatches || dayOfWeekMatches;
}

function getNextIntervalOccurrence(
  every: IntervalEvery,
  anchor: number,
  lowerBound: number,
  endAt?: number,
): Utc8DateTime | null {
  const interval = parseInterval(every);
  if (interval.type === "fixed") {
    const periods = Math.max(1, Math.floor((lowerBound - anchor) / interval.minutes) + 1);
    if (!Number.isSafeInteger(periods)) return null;
    const candidate = anchor + periods * interval.minutes;
    if (!Number.isSafeInteger(candidate) || (endAt !== undefined && candidate > endAt)) return null;
    try {
      return fromEpochMinute(candidate);
    } catch (error) {
      if (error instanceof Utc8TimeError) return null;
      throw error;
    }
  }

  const anchorParts = utc8PartsAtEpochDay(epochDayAtUtc8Minute(anchor));
  const anchorDate = fromEpochMinute(anchor);
  const anchorTime = anchorDate.slice(11, 16);
  const lowerParts = utc8PartsAtEpochDay(epochDayAtUtc8Minute(lowerBound));
  const monthDifference = (lowerParts.year - anchorParts.year) * 12 + lowerParts.month - anchorParts.month;
  let periods = Math.max(1, Math.floor(monthDifference / interval.months));

  while (Number.isSafeInteger(periods)) {
    const monthIndex = anchorParts.year * 12 + anchorParts.month - 1 + periods * interval.months;
    const year = Math.floor(monthIndex / 12);
    const month = monthIndex % 12 + 1;
    if (year < 1 || year > 9999) return null;
    const day = Math.min(anchorParts.day, daysInUtcMonth(year, month));
    const [hour, minute] = anchorTime.split(":").map(Number);
    const candidate = utc8PartsToEpochMinute({ year, month, day, hour, minute });
    if (candidate > lowerBound) {
      if (endAt !== undefined && candidate > endAt) return null;
      return fromEpochMinute(candidate);
    }
    periods += 1;
  }
  return null;
}

function parseInterval(every: IntervalEvery): { type: "fixed"; minutes: number } | { type: "calendar"; months: number } {
  const units = Object.entries(every) as [keyof IntervalEvery, number][];
  if (units.length === 0) throw new OccurrenceCalculationError("Interval 必须至少指定一个单位");
  const supportedUnits = new Set(["minutes", "hours", "days", "weeks", "months", "years"]);
  if (units.some(([unit]) => !supportedUnits.has(unit))) {
    throw new OccurrenceCalculationError("Interval 包含不支持的单位");
  }
  if (units.some(([, amount]) => !Number.isSafeInteger(amount) || amount <= 0)) {
    throw new OccurrenceCalculationError("Interval 单位值必须是正安全整数");
  }

  const calendarUnits = units.filter(([unit]) => unit === "months" || unit === "years");
  const fixedUnits = units.filter(([unit]) => unit !== "months" && unit !== "years");
  if (calendarUnits.length > 0 && fixedUnits.length > 0) {
    throw new OccurrenceCalculationError("日历单位不能与固定时长单位混用");
  }

  if (calendarUnits.length > 0) {
    const months = (every.months ?? 0) + (every.years ?? 0) * 12;
    if (!Number.isSafeInteger(months) || months <= 0) {
      throw new OccurrenceCalculationError("Interval 日历周期超出支持范围");
    }
    return { type: "calendar", months };
  }

  const minutes = (every.minutes ?? 0) +
    (every.hours ?? 0) * 60 +
    (every.days ?? 0) * MINUTES_PER_DAY +
    (every.weeks ?? 0) * MINUTES_PER_DAY * 7;
  if (!Number.isSafeInteger(minutes) || minutes < 1) {
    throw new OccurrenceCalculationError("Interval 最小单位为分钟，且总周期必须在支持范围内");
  }
  return { type: "fixed", minutes };
}

export function isScheduledOccurrence(
  trigger: TriggerInput,
  createdAt: Utc8DateTime,
  expectedAt: Utc8DateTime,
): boolean {
  const createdMinute = toEpochMinute(createdAt);
  const expectedMinute = toEpochMinute(expectedAt);
  if (expectedMinute <= createdMinute) return false;
  if (trigger.start_at !== undefined && expectedMinute < toEpochMinute(trigger.start_at)) return false;
  if (trigger.end_at !== undefined && expectedMinute > toEpochMinute(trigger.end_at)) return false;

  if (trigger.type === "one_shot") return expectedAt === trigger.run_at;
  if (trigger.type === "cron") return matchesCronExpression(parseCronExpression(trigger.expression), expectedAt);

  const interval = parseInterval(trigger.every);
  if (interval.type === "fixed") return (expectedMinute - createdMinute) % interval.minutes === 0;
  return isCalendarIntervalOccurrence(createdAt, expectedAt, interval.months);
}

export interface PlannedOccurrence {
  expected_at: Utc8DateTime;
}

export function getUpcomingOccurrences(
  trigger: Trigger,
  createdAt: Utc8DateTime,
  nowEpochMilliseconds: number,
): PlannedOccurrence[] {
  if (!Number.isFinite(nowEpochMilliseconds)) {
    throw new OccurrenceCalculationError("当前时间必须是有效的毫秒时间戳");
  }

  const nowMinute = floorEpochMinute(nowEpochMilliseconds);
  const lastHandledAt = trigger.state.last_handled_at;
  const cursorMinute = lastHandledAt === null ? Number.NEGATIVE_INFINITY : toEpochMinute(lastHandledAt);
  let afterExclusive = Math.max(nowMinute, toEpochMinute(createdAt), cursorMinute);
  let cursor = lastHandledAt;
  const occurrences: PlannedOccurrence[] = [];

  for (let count = 0; count < MAX_FUTURE_OCCURRENCES; count += 1) {
    const expectedAt = getNextOccurrence(trigger, createdAt, cursor, fromEpochMinute(afterExclusive));
    if (expectedAt === null) break;
    const expectedMinute = toEpochMinute(expectedAt);
    if (expectedMinute <= nowMinute || expectedMinute <= afterExclusive) break;
    occurrences.push({ expected_at: expectedAt });
    cursor = expectedAt;
    afterExclusive = expectedMinute;
  }

  return occurrences;
}

export function consumeExpectedOccurrence(
  trigger: Trigger,
  createdAt: Utc8DateTime,
  expectedAt: Utc8DateTime,
  nowEpochMilliseconds: number,
): Trigger {
  if (!Number.isFinite(nowEpochMilliseconds)) {
    throw new OccurrenceCalculationError("当前时间必须是有效的毫秒时间戳");
  }
  const expectedMinute = toEpochMinute(expectedAt);
  const lastHandledMinute = trigger.state.last_handled_at === null
    ? null
    : toEpochMinute(trigger.state.last_handled_at);

  if (lastHandledMinute !== null && expectedMinute <= lastHandledMinute) {
    throw new OccurrenceDispatchError("trigger_already_handled", "该 occurrence 已处理");
  }

  const nowMinute = floorEpochMinute(nowEpochMilliseconds);
  if (expectedMinute < nowMinute) {
    throw new OccurrenceDispatchError("stale_occurrence", "该 occurrence 已过期，不执行补跑");
  }
  if (expectedMinute > nowMinute) {
    throw new OccurrenceDispatchError("not_due", "该 occurrence 尚未到期");
  }
  if (!isScheduledOccurrence(trigger, createdAt, expectedAt)) {
    throw new OccurrenceDispatchError("invalid_schedule", "expected_at 与 trigger 规则不匹配");
  }

  return {
    ...trigger,
    state: { last_handled_at: expectedAt },
  } as Trigger;
}

function isCalendarIntervalOccurrence(
  createdAt: Utc8DateTime,
  expectedAt: Utc8DateTime,
  intervalMonths: number,
): boolean {
  const anchor = utc8PartsAtEpochDay(epochDayAtUtc8Minute(toEpochMinute(createdAt)));
  const expected = utc8PartsAtEpochDay(epochDayAtUtc8Minute(toEpochMinute(expectedAt)));
  const anchorTime = createdAt.slice(11, 16);
  if (expectedAt.slice(11, 16) !== anchorTime) return false;

  const monthDifference = (expected.year - anchor.year) * 12 + expected.month - anchor.month;
  if (monthDifference <= 0 || monthDifference % intervalMonths !== 0) return false;
  const years = Math.floor(monthDifference / intervalMonths);
  const monthIndex = anchor.year * 12 + anchor.month - 1 + years * intervalMonths;
  const year = Math.floor(monthIndex / 12);
  const month = monthIndex % 12 + 1;
  const day = Math.min(anchor.day, daysInUtcMonth(year, month));
  return expected.year === year && expected.month === month && expected.day === day;
}

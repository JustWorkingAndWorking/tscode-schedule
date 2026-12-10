import { asUtc8DateTime, isUtc8DateTime } from "../contracts/validation";
import type { Utc8DateTime } from "../contracts/types";

export const UTC8_OFFSET_MINUTES = 8 * 60;
export const MINUTES_PER_DAY = 24 * 60;

export interface Utc8DateParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
}

export class Utc8TimeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "Utc8TimeError";
  }
}

export function toEpochMinute(value: string): number {
  if (!isUtc8DateTime(value)) throw new Utc8TimeError("时间必须是有效的 YYYY-MM-DDTHH:mm+08:00 格式");
  const [, yearText, monthText, dayText, hourText, minuteText] = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})\+08:00$/.exec(value)!;
  const date = new Date(0);
  date.setUTCFullYear(Number(yearText), Number(monthText) - 1, Number(dayText));
  date.setUTCHours(Number(hourText) - 8, Number(minuteText), 0, 0);
  return Math.floor(date.getTime() / 60_000);
}

export function fromEpochMinute(epochMinute: number): Utc8DateTime {
  if (!Number.isSafeInteger(epochMinute)) throw new Utc8TimeError("分钟时间戳必须是安全整数");
  const date = new Date((epochMinute + UTC8_OFFSET_MINUTES) * 60_000);
  const year = date.getUTCFullYear();
  if (year < 1 || year > 9999) throw new Utc8TimeError("计算结果超出支持的日期范围");
  return asUtc8DateTime([
    String(year).padStart(4, "0"),
    String(date.getUTCMonth() + 1).padStart(2, "0"),
    String(date.getUTCDate()).padStart(2, "0"),
  ].join("-") + `T${String(date.getUTCHours()).padStart(2, "0")}:${String(date.getUTCMinutes()).padStart(2, "0")}+08:00`);
}

export function utc8PartsToEpochMinute(parts: Utc8DateParts): number {
  const date = new Date(0);
  date.setUTCFullYear(parts.year, parts.month - 1, parts.day);
  date.setUTCHours(parts.hour - 8, parts.minute, 0, 0);
  const epochMinute = Math.floor(date.getTime() / 60_000);
  if (!Number.isSafeInteger(epochMinute)) throw new Utc8TimeError("计算结果超出支持的日期范围");
  return epochMinute;
}

export function utc8PartsAtEpochDay(epochDay: number): Pick<Utc8DateParts, "year" | "month" | "day"> {
  const date = new Date(epochDay * MINUTES_PER_DAY * 60_000);
  return {
    year: date.getUTCFullYear(),
    month: date.getUTCMonth() + 1,
    day: date.getUTCDate(),
  };
}

export function epochDayAtUtc8Minute(epochMinute: number): number {
  return Math.floor((epochMinute + UTC8_OFFSET_MINUTES) / MINUTES_PER_DAY);
}

export function utc8WeekdayAtEpochDay(epochDay: number): number {
  return new Date(epochDay * MINUTES_PER_DAY * 60_000).getUTCDay();
}

export function daysInUtcMonth(year: number, month: number): number {
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return days[month - 1] ?? 0;
}

export function floorEpochMinute(epochMilliseconds: number): number {
  return Math.floor(epochMilliseconds / 60_000);
}

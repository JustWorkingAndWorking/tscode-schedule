export type CronFieldName = "minute" | "hour" | "day-of-month" | "month" | "day-of-week";

export interface CronExpression {
  minute: ReadonlySet<number>;
  hour: ReadonlySet<number>;
  dayOfMonth: ReadonlySet<number>;
  month: ReadonlySet<number>;
  dayOfWeek: ReadonlySet<number>;
  dayOfMonthIsWildcard: boolean;
  dayOfWeekIsWildcard: boolean;
}

interface FieldDefinition {
  name: CronFieldName;
  label: string;
  minimum: number;
  maximum: number;
  normalize?: (value: number) => number;
}

const FIELD_DEFINITIONS: FieldDefinition[] = [
  { name: "minute", label: "分钟", minimum: 0, maximum: 59 },
  { name: "hour", label: "小时", minimum: 0, maximum: 23 },
  { name: "day-of-month", label: "月中日", minimum: 1, maximum: 31 },
  { name: "month", label: "月份", minimum: 1, maximum: 12 },
  { name: "day-of-week", label: "星期", minimum: 0, maximum: 7, normalize: (value) => value === 7 ? 0 : value },
];

export class CronExpressionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CronExpressionError";
  }
}

export function parseCronExpression(source: string): CronExpression {
  if (typeof source !== "string") throw new CronExpressionError("Cron 表达式必须是字符串");
  const fields = source.trim().split(/\s+/);
  if (fields.length !== 5 || fields.some((field) => field.length === 0)) {
    throw new CronExpressionError("Cron 表达式必须恰好包含五个字段");
  }

  const parsed = FIELD_DEFINITIONS.map((definition, index) =>
    parseField(fields[index], definition),
  );
  return {
    minute: parsed[0].values,
    hour: parsed[1].values,
    dayOfMonth: parsed[2].values,
    month: parsed[3].values,
    dayOfWeek: parsed[4].values,
    dayOfMonthIsWildcard: parsed[2].isWildcard,
    dayOfWeekIsWildcard: parsed[4].isWildcard,
  };
}

function parseField(
  source: string,
  definition: FieldDefinition,
): { values: ReadonlySet<number>; isWildcard: boolean } {
  const values = new Set<number>();
  const segments = source.split(",");
  if (segments.some((segment) => segment.length === 0)) {
    throw fieldError(definition, "列表项不能为空");
  }

  for (const segment of segments) {
    parseSegment(segment, definition, values);
  }
  if (values.size === 0) throw fieldError(definition, "至少需要一个有效值");
  return { values, isWildcard: source.startsWith("*") };
}

function parseSegment(segment: string, definition: FieldDefinition, values: Set<number>): void {
  const slashParts = segment.split("/");
  if (slashParts.length > 2) throw fieldError(definition, `表达式片段 ${segment} 中斜杠过多`);

  let step = 1;
  if (slashParts.length === 2) {
    if (!/^\d+$/.test(slashParts[1])) throw fieldError(definition, `步长 ${slashParts[1]} 无效`);
    step = Number(slashParts[1]);
    if (!Number.isSafeInteger(step) || step <= 0) throw fieldError(definition, "步长必须是正整数");
  }

  const base = slashParts[0];
  let start: number;
  let end: number;
  if (base === "*") {
    start = definition.minimum;
    end = definition.maximum;
  } else if (base.includes("-")) {
    const rangeParts = base.split("-");
    if (rangeParts.length !== 2) throw fieldError(definition, `范围 ${base} 无效`);
    start = parseInteger(rangeParts[0], definition);
    end = parseInteger(rangeParts[1], definition);
    if (start > end) throw fieldError(definition, `范围 ${base} 不能倒序`);
  } else {
    start = parseInteger(base, definition);
    end = slashParts.length === 2 ? definition.maximum : start;
  }

  if (start < definition.minimum || start > definition.maximum) {
    throw fieldError(definition, `数值 ${start} 超出 ${definition.minimum} 至 ${definition.maximum} 范围`);
  }
  if (end < definition.minimum || end > definition.maximum) {
    throw fieldError(definition, `数值 ${end} 超出 ${definition.minimum} 至 ${definition.maximum} 范围`);
  }

  for (let value = start; value <= end; value += step) {
    values.add(definition.normalize ? definition.normalize(value) : value);
  }
}

function parseInteger(source: string, definition: FieldDefinition): number {
  if (!/^\d+$/.test(source)) throw fieldError(definition, `数值 ${source} 无效`);
  const value = Number(source);
  if (!Number.isSafeInteger(value)) throw fieldError(definition, `数值 ${source} 超出安全整数范围`);
  return value;
}

function fieldError(definition: FieldDefinition, reason: string): CronExpressionError {
  return new CronExpressionError(`${definition.label}字段无效：${reason}`);
}

export function matchesCronExpression(expression: CronExpression, utc8DateTime: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})\+08:00$/.exec(utc8DateTime);
  if (!match) return false;

  const [, yearText, monthText, dayText, hourText, minuteText] = match;
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const hour = Number(hourText);
  const minute = Number(minuteText);
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > daysInMonth[month - 1] || hour > 23 || minute > 59) {
    return false;
  }

  const weekdayDate = new Date(0);
  weekdayDate.setUTCFullYear(year, month - 1, day);
  weekdayDate.setUTCHours(0, 0, 0, 0);
  const weekday = weekdayDate.getUTCDay();

  if (!expression.minute.has(minute) || !expression.hour.has(hour) || !expression.month.has(month)) {
    return false;
  }

  const dayOfMonthMatches = expression.dayOfMonth.has(day);
  const dayOfWeekMatches = expression.dayOfWeek.has(weekday);
  if (expression.dayOfMonthIsWildcard && expression.dayOfWeekIsWildcard) return true;
  if (expression.dayOfMonthIsWildcard) return dayOfWeekMatches;
  if (expression.dayOfWeekIsWildcard) return dayOfMonthMatches;
  return dayOfMonthMatches || dayOfWeekMatches;
}

import {
  type CreateJobInput,
  type DispatchRequest,
  type ExecutionInput,
  type ExecutionId,
  type JobId,
  type SchedulerRequest,
  type SchedulerDocument,
  type SaveJobInput,
  type TriggerId,
  type TriggerInput,
  type Utc8DateTime,
  type UpdateJobInput,
} from "./types";
import { CronExpressionError, parseCronExpression } from "../cron/expression";

export interface ValidationIssue {
  path: string;
  message: string;
}

export class ContractValidationError extends Error {
  constructor(readonly issues: ValidationIssue[]) {
    super(`合同校验失败：${issues.map((issue) => `${issue.path}：${issue.message}`).join("；")}`);
    this.name = "ContractValidationError";
  }
}

const ID_PATTERNS = {
  job: /^job_[0-7][0-9A-HJKMNP-TV-Z]{25}$/,
  trigger: /^tg_[0-7][0-9A-HJKMNP-TV-Z]{25}$/,
  execution: /^exec_[0-7][0-9A-HJKMNP-TV-Z]{25}$/,
};

const INTERVAL_UNITS = ["minutes", "hours", "days", "weeks", "months", "years"] as const;
const ID_LABELS = { job: "定时任务", trigger: "触发器", execution: "执行器" } as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function addIssue(issues: ValidationIssue[], path: string, message: string): void {
  issues.push({ path, message });
}

function checkKeys(
  value: Record<string, unknown>,
  required: string[],
  optional: string[],
  path: string,
  issues: ValidationIssue[],
): void {
  const allowed = new Set([...required, ...optional]);
  for (const key of required) {
    if (!Object.hasOwn(value, key)) addIssue(issues, `${path}.${key}`, "必填项");
  }
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) addIssue(issues, `${path}.${key}`, "未知字段");
  }
}

function expectRecord(value: unknown, path: string, issues: ValidationIssue[]): value is Record<string, unknown> {
  if (isRecord(value)) return true;
  addIssue(issues, path, "必须是对象");
  return false;
}

function expectNonEmptyString(value: unknown, path: string, issues: ValidationIssue[]): value is string {
  if (typeof value === "string" && value.trim().length > 0) return true;
  addIssue(issues, path, "不能为空");
  return false;
}

function expectId(
  value: unknown,
  kind: keyof typeof ID_PATTERNS,
  path: string,
  issues: ValidationIssue[],
): void {
  if (typeof value !== "string" || !ID_PATTERNS[kind].test(value)) {
    addIssue(issues, path, `必须是带 ULID 后缀的${ID_LABELS[kind]} ID`);
  }
}

export function isUtc8DateTime(value: unknown): value is Utc8DateTime {
  if (typeof value !== "string") return false;
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})\+08:00$/.exec(value);
  if (!match) return false;

  const [, yearText, monthText, dayText, hourText, minuteText] = match;
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const hour = Number(hourText);
  const minute = Number(minuteText);
  if (year < 1 || month < 1 || month > 12 || hour > 23 || minute > 59) return false;

  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return day >= 1 && day <= daysInMonth[month - 1];
}

function expectDateTime(value: unknown, path: string, issues: ValidationIssue[]): void {
  if (!isUtc8DateTime(value)) {
    addIssue(issues, path, "必须是有效的 YYYY-MM-DDTHH:mm+08:00 时间");
  }
}

function validateWindow(value: Record<string, unknown>, path: string, issues: ValidationIssue[]): void {
  for (const key of ["start_at", "end_at"] as const) {
    if (Object.hasOwn(value, key)) expectDateTime(value[key], `${path}.${key}`, issues);
  }
  if (
    typeof value.start_at === "string" &&
    typeof value.end_at === "string" &&
    isUtc8DateTime(value.start_at) &&
    isUtc8DateTime(value.end_at) &&
    value.start_at > value.end_at
  ) {
    addIssue(issues, path, "start_at 不能晚于 end_at");
  }
}

function validateTrigger(value: unknown, path: string, issues: ValidationIssue[], stored = true): void {
  if (!expectRecord(value, path, issues)) return;
  if (typeof value.type !== "string") {
    addIssue(issues, `${path}.type`, "必须是支持的触发器类型");
    return;
  }

  const ruleKeys = value.type === "one_shot"
    ? ["run_at"]
    : value.type === "cron"
      ? ["expression"]
      : value.type === "interval"
        ? ["every"]
        : [];
  if (ruleKeys.length === 0) {
    addIssue(issues, `${path}.type`, "不支持的触发器类型");
    return;
  }

  const requiredKeys = [...(stored ? ["id"] : []), "type", ...ruleKeys, ...(stored ? ["state"] : [])];
  checkKeys(value, requiredKeys, ["start_at", "end_at"], path, issues);
  if (stored) expectId(value.id, "trigger", `${path}.id`, issues);
  validateWindow(value, path, issues);

  if (value.type === "one_shot") {
    expectDateTime(value.run_at, `${path}.run_at`, issues);
  } else if (value.type === "cron") {
    if (typeof value.expression !== "string") {
      addIssue(issues, `${path}.expression`, "Cron 表达式必须是字符串");
    } else {
      try {
        parseCronExpression(value.expression);
      } catch (error) {
        if (error instanceof CronExpressionError) addIssue(issues, `${path}.expression`, error.message);
        else throw error;
      }
    }
  } else {
    validateInterval(value.every, `${path}.every`, issues);
  }

  if (stored) {
    if (!expectRecord(value.state, `${path}.state`, issues)) return;
    checkKeys(value.state, ["last_handled_at"], [], `${path}.state`, issues);
    if (value.state.last_handled_at !== null) {
      expectDateTime(value.state.last_handled_at, `${path}.state.last_handled_at`, issues);
    }
  }
}

function validateInterval(value: unknown, path: string, issues: ValidationIssue[]): void {
  if (!expectRecord(value, path, issues)) return;
  checkKeys(value, [], [...INTERVAL_UNITS], path, issues);
  const units = Object.keys(value);
  if (units.length === 0) addIssue(issues, path, "至少指定一个间隔单位");

  for (const unit of units) {
    const amount = value[unit];
    if (!Number.isSafeInteger(amount) || (amount as number) <= 0) {
      addIssue(issues, `${path}.${unit}`, "必须是大于 0 的整数");
    }
  }

  const usesCalendarUnits = Object.hasOwn(value, "months") || Object.hasOwn(value, "years");
  const usesFixedUnits = ["minutes", "hours", "days", "weeks"].some((unit) => Object.hasOwn(value, unit));
  if (usesCalendarUnits && usesFixedUnits) {
    addIssue(issues, path, "日历单位不能与固定时长单位混用");
  }
}

function validateExecution(value: unknown, path: string, issues: ValidationIssue[], stored = true): void {
  if (!expectRecord(value, path, issues)) return;
  if (typeof value.type !== "string") {
    addIssue(issues, `${path}.type`, "必须是支持的执行方式");
    return;
  }

  if (value.type === "new_session_prompt") {
    checkKeys(
      value,
      [...(stored ? ["id"] : []), "type", "directory", "agent", "prompt"],
      ["title", "model"],
      path,
      issues,
    );
    if (stored) expectId(value.id, "execution", `${path}.id`, issues);
    if (typeof value.directory !== "string" || !value.directory.startsWith("/") || value.directory.includes("\0")) {
      addIssue(issues, `${path}.directory`, "必须是绝对路径");
    }
    expectNonEmptyString(value.agent, `${path}.agent`, issues);
    expectNonEmptyString(value.prompt, `${path}.prompt`, issues);
    if (Object.hasOwn(value, "title")) expectNonEmptyString(value.title, `${path}.title`, issues);
    if (
      Object.hasOwn(value, "model") &&
      (typeof value.model !== "string" || !/^[^/\s]+\/[^/\s]+$/.test(value.model))
    ) {
      addIssue(issues, `${path}.model`, "必须使用 provider/model 格式");
    }
    return;
  }

  if (value.type === "existing_session_prompt") {
    checkKeys(value, [...(stored ? ["id"] : []), "type", "session_id", "agent", "prompt"], [], path, issues);
    if (stored) expectId(value.id, "execution", `${path}.id`, issues);
    expectNonEmptyString(value.session_id, `${path}.session_id`, issues);
    expectNonEmptyString(value.agent, `${path}.agent`, issues);
    expectNonEmptyString(value.prompt, `${path}.prompt`, issues);
    return;
  }

  addIssue(issues, `${path}.type`, "不支持的执行方式");
}

function validateJob(value: unknown, path: string, issues: ValidationIssue[]): void {
  if (!expectRecord(value, path, issues)) return;
  checkKeys(
    value,
    ["id", "name", "enabled", "created_at", "triggers", "executions"],
    ["description"],
    path,
    issues,
  );
  expectId(value.id, "job", `${path}.id`, issues);
  expectNonEmptyString(value.name, `${path}.name`, issues);
  if (Object.hasOwn(value, "description") && typeof value.description !== "string") {
    addIssue(issues, `${path}.description`, "必须是字符串");
  }
  if (typeof value.enabled !== "boolean") addIssue(issues, `${path}.enabled`, "必须是布尔值");
  expectDateTime(value.created_at, `${path}.created_at`, issues);

  if (Array.isArray(value.triggers)) {
    value.triggers.forEach((trigger, index) => validateTrigger(trigger, `${path}.triggers[${index}]`, issues));
    if (value.triggers.length === 0 && value.enabled !== false) {
      addIssue(issues, `${path}.enabled`, "没有触发器时任务必须停用");
    }
  } else {
    addIssue(issues, `${path}.triggers`, "必须是数组");
  }

  if (Array.isArray(value.executions)) {
    if (value.executions.length !== 1) addIssue(issues, `${path}.executions`, "只能包含一个执行器");
    value.executions.forEach((execution, index) => validateExecution(execution, `${path}.executions[${index}]`, issues));
  } else {
    addIssue(issues, `${path}.executions`, "必须是数组");
  }
}

function throwIfInvalid(issues: ValidationIssue[]): void {
  if (issues.length > 0) throw new ContractValidationError(issues);
}

export function parseSchedulerDocument(input: unknown): SchedulerDocument {
  const issues: ValidationIssue[] = [];
  if (!expectRecord(input, "document", issues)) throwIfInvalid(issues);
  const document = input as Record<string, unknown>;

  checkKeys(document, ["jobs"], [], "document", issues);
  if (Array.isArray(document.jobs)) {
    const jobIds = new Set<string>();
    const triggerIds = new Set<string>();
    const executionIds = new Set<string>();
    document.jobs.forEach((job, index) => {
      const jobPath = `document.jobs[${index}]`;
      validateJob(job, jobPath, issues);
      if (!isRecord(job)) return;
      checkUniqueId(job.id, ID_PATTERNS.job, `${jobPath}.id`, jobIds, issues);
      if (Array.isArray(job.triggers)) {
        job.triggers.forEach((trigger, triggerIndex) => {
          if (isRecord(trigger)) {
            checkUniqueId(
              trigger.id,
              ID_PATTERNS.trigger,
              `${jobPath}.triggers[${triggerIndex}].id`,
              triggerIds,
              issues,
            );
          }
        });
      }
      if (Array.isArray(job.executions)) {
        job.executions.forEach((execution, executionIndex) => {
          if (isRecord(execution)) {
            checkUniqueId(
              execution.id,
              ID_PATTERNS.execution,
              `${jobPath}.executions[${executionIndex}].id`,
              executionIds,
              issues,
            );
          }
        });
      }
    });
  } else {
    addIssue(issues, "document.jobs", "必须是数组");
  }

  throwIfInvalid(issues);
  return input as SchedulerDocument;
}

function checkUniqueId(
  value: unknown,
  pattern: RegExp,
  path: string,
  seen: Set<string>,
  issues: ValidationIssue[],
): void {
  if (typeof value !== "string" || !pattern.test(value)) return;
  if (seen.has(value)) addIssue(issues, path, "ID 不能重复");
  else seen.add(value);
}

export function parseCreateJobInput(input: unknown): CreateJobInput {
  const issues: ValidationIssue[] = [];
  if (!expectRecord(input, "job", issues)) throwIfInvalid(issues);
  const job = input as Record<string, unknown>;
  checkKeys(job, ["name", "enabled", "triggers", "execution"], ["description"], "job", issues);
  expectNonEmptyString(job.name, "job.name", issues);
  if (typeof job.enabled !== "boolean") addIssue(issues, "job.enabled", "必须是布尔值");
  if (Object.hasOwn(job, "description") && typeof job.description !== "string") {
    addIssue(issues, "job.description", "必须是字符串");
  }
  if (Array.isArray(job.triggers)) job.triggers.forEach((trigger, index) => validateTrigger(trigger, `job.triggers[${index}]`, issues, false));
  else addIssue(issues, "job.triggers", "必须是数组");
  validateExecution(job.execution, "job.execution", issues, false);
  throwIfInvalid(issues);
  return input as CreateJobInput;
}

export function parseUpdateJobInput(input: unknown): UpdateJobInput {
  const issues: ValidationIssue[] = [];
  if (!expectRecord(input, "changes", issues)) throwIfInvalid(issues);
  const changes = input as Record<string, unknown>;
  checkKeys(changes, ["enabled"], ["name", "description", "execution"], "changes", issues);
  if (Object.keys(changes).length === 0) addIssue(issues, "changes", "至少需要一个可修改字段");
  if (Object.hasOwn(changes, "name")) expectNonEmptyString(changes.name, "changes.name", issues);
  if (Object.hasOwn(changes, "description") && typeof changes.description !== "string") {
    addIssue(issues, "changes.description", "必须是字符串");
  }
  if (Object.hasOwn(changes, "enabled") && typeof changes.enabled !== "boolean") {
    addIssue(issues, "changes.enabled", "必须是布尔值");
  }
  if (Object.hasOwn(changes, "execution")) validateExecution(changes.execution, "changes.execution", issues, false);
  throwIfInvalid(issues);
  return input as UpdateJobInput;
}

export function parseSaveJobInput(input: unknown): SaveJobInput {
  const issues: ValidationIssue[] = [];
  if (!expectRecord(input, "job", issues)) throwIfInvalid(issues);
  const job = input as Record<string, unknown>;
  checkKeys(job, ["name", "description", "enabled", "triggers", "execution"], [], "job", issues);
  expectNonEmptyString(job.name, "job.name", issues);
  if (typeof job.description !== "string") addIssue(issues, "job.description", "必须是字符串");
  if (typeof job.enabled !== "boolean") addIssue(issues, "job.enabled", "必须是布尔值");
  if (Array.isArray(job.triggers)) {
    const ids = new Set<string>();
    job.triggers.forEach((trigger, index) => {
      const triggerPath = `job.triggers[${index}]`;
      if (!expectRecord(trigger, triggerPath, issues)) return;
      const triggerInput = { ...trigger };
      if (Object.hasOwn(triggerInput, "id")) {
        expectId(triggerInput.id, "trigger", `${triggerPath}.id`, issues);
        if (typeof triggerInput.id === "string") {
          if (ids.has(triggerInput.id)) addIssue(issues, `${triggerPath}.id`, "ID 不能重复");
          ids.add(triggerInput.id);
        }
        delete triggerInput.id;
      }
      validateTrigger(triggerInput, triggerPath, issues, false);
    });
  } else {
    addIssue(issues, "job.triggers", "必须是数组");
  }
  validateExecution(job.execution, "job.execution", issues, false);
  throwIfInvalid(issues);
  return input as SaveJobInput;
}

export function parseTriggerInput(input: unknown): TriggerInput {
  const issues: ValidationIssue[] = [];
  validateTrigger(input, "trigger", issues, false);
  throwIfInvalid(issues);
  return input as TriggerInput;
}

export function parseExecutionInput(input: unknown): ExecutionInput {
  const issues: ValidationIssue[] = [];
  validateExecution(input, "execution", issues, false);
  throwIfInvalid(issues);
  return input as ExecutionInput;
}

export function parseDispatchRequest(input: unknown): DispatchRequest {
  const issues: ValidationIssue[] = [];
  if (!expectRecord(input, "request", issues)) throwIfInvalid(issues);
  const request = input as Record<string, unknown>;

  checkKeys(request, ["action", "job_id", "trigger_id", "expected_at"], [], "request", issues);
  if (request.action !== "dispatch") addIssue(issues, "request.action", "action 必须为 dispatch");
  expectId(request.job_id, "job", "request.job_id", issues);
  expectId(request.trigger_id, "trigger", "request.trigger_id", issues);
  expectDateTime(request.expected_at, "request.expected_at", issues);

  throwIfInvalid(issues);
  return input as DispatchRequest;
}

export function parseSchedulerRequest(input: unknown): SchedulerRequest {
  const issues: ValidationIssue[] = [];
  if (!expectRecord(input, "request", issues)) throwIfInvalid(issues);
  const request = input as Record<string, unknown>;
  if (typeof request.action !== "string") {
    addIssue(issues, "request.action", "必须是支持的操作");
    throwIfInvalid(issues);
  }

  switch (request.action) {
    case "health":
    case "list_jobs":
    case "get_catalog":
      checkKeys(request, ["action"], [], "request", issues);
      break;
    case "get_commands":
      checkKeys(request, ["action"], ["directory"], "request", issues);
      if (Object.hasOwn(request, "directory") &&
        (typeof request.directory !== "string" || !request.directory.startsWith("/") || request.directory.includes("\0") || request.directory.length > 1000)) {
        addIssue(issues, "request.directory", "必须是有效的绝对路径");
      }
      break;
    case "get_history":
      checkKeys(request, ["action", "job_id"], ["page"], "request", issues);
      expectId(request.job_id, "job", "request.job_id", issues);
      if (request.page !== undefined && (typeof request.page !== "number" || !Number.isSafeInteger(request.page) || request.page < 1)) {
        addIssue(issues, "request.page", "必须是大于 0 的整数");
      }
      break;
    case "delete_job":
    case "run_job":
      checkKeys(request, ["action", "job_id"], [], "request", issues);
      expectId(request.job_id, "job", "request.job_id", issues);
      break;
    case "set_job_enabled":
      checkKeys(request, ["action", "job_id", "enabled"], [], "request", issues);
      expectId(request.job_id, "job", "request.job_id", issues);
      if (typeof request.enabled !== "boolean") addIssue(issues, "request.enabled", "必须是布尔值");
      break;
    case "create_job":
      checkKeys(request, ["action", "job"], [], "request", issues);
      try {
        parseCreateJobInput(request.job);
      } catch (error) {
        if (error instanceof ContractValidationError) {
          issues.push(...error.issues.map((issue) => ({ ...issue, path: `request.${issue.path}` })));
        } else throw error;
      }
      break;
    case "save_job":
      checkKeys(request, ["action", "job_id", "job"], [], "request", issues);
      expectId(request.job_id, "job", "request.job_id", issues);
      try {
        parseSaveJobInput(request.job);
      } catch (error) {
        if (error instanceof ContractValidationError) {
          issues.push(...error.issues.map((issue) => ({ ...issue, path: `request.${issue.path}` })));
        } else throw error;
      }
      break;
    case "update_job":
      checkKeys(request, ["action", "job_id", "changes"], [], "request", issues);
      expectId(request.job_id, "job", "request.job_id", issues);
      try {
        parseUpdateJobInput(request.changes);
      } catch (error) {
        if (error instanceof ContractValidationError) {
          issues.push(...error.issues.map((issue) => ({ ...issue, path: `request.${issue.path}` })));
        } else throw error;
      }
      break;
    case "add_trigger":
      checkKeys(request, ["action", "job_id", "trigger"], [], "request", issues);
      expectId(request.job_id, "job", "request.job_id", issues);
      try {
        parseTriggerInput(request.trigger);
      } catch (error) {
        if (error instanceof ContractValidationError) {
          issues.push(...error.issues.map((issue) => ({ ...issue, path: `request.${issue.path}` })));
        } else throw error;
      }
      break;
    case "update_trigger":
      checkKeys(request, ["action", "job_id", "trigger_id", "trigger"], [], "request", issues);
      expectId(request.job_id, "job", "request.job_id", issues);
      expectId(request.trigger_id, "trigger", "request.trigger_id", issues);
      try {
        parseTriggerInput(request.trigger);
      } catch (error) {
        if (error instanceof ContractValidationError) {
          issues.push(...error.issues.map((issue) => ({ ...issue, path: `request.${issue.path}` })));
        } else throw error;
      }
      break;
    case "delete_trigger":
      checkKeys(request, ["action", "job_id", "trigger_id"], [], "request", issues);
      expectId(request.job_id, "job", "request.job_id", issues);
      expectId(request.trigger_id, "trigger", "request.trigger_id", issues);
      break;
    case "dispatch":
      return parseDispatchRequest(request);
    default:
      addIssue(issues, "request.action", "不支持的操作");
  }

  throwIfInvalid(issues);
  return input as SchedulerRequest;
}

export function asJobId(value: string): JobId {
  return value as JobId;
}

export function asTriggerId(value: string): TriggerId {
  return value as TriggerId;
}

export function asExecutionId(value: string): ExecutionId {
  return value as ExecutionId;
}

export function asUtc8DateTime(value: string): Utc8DateTime {
  return value as Utc8DateTime;
}

export function isJobId(value: unknown): value is JobId {
  return typeof value === "string" && ID_PATTERNS.job.test(value);
}

export function isTriggerId(value: unknown): value is TriggerId {
  return typeof value === "string" && ID_PATTERNS.trigger.test(value);
}

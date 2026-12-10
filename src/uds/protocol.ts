import {
  ContractValidationError,
  parseSchedulerRequest,
} from "../contracts/validation";
import type { SchedulerError, SchedulerErrorCode, SchedulerRequest } from "../contracts/types";
import { SchedulerRepositoryError } from "../storage/scheduler-repository";
import { OccurrenceDispatchError } from "../cron/occurrence";

export const MAX_UDS_LINE_BYTES = 64 * 1024;
export const MAX_UDS_PENDING_REQUESTS = 100;
const SERIALIZED_ACTIONS = new Set<SchedulerRequest["action"]>([
  "create_job",
  "save_job",
  "update_job",
  "delete_job",
  "add_trigger",
  "update_trigger",
  "delete_trigger",
  "set_job_enabled",
  "run_job",
  "dispatch",
]);

export function requiresSerializedExecution(action: SchedulerRequest["action"]): boolean {
  return SERIALIZED_ACTIONS.has(action);
}

export type SchedulerUdsResponse =
  | { ok: true; data: unknown }
  | { ok: false; error: SchedulerError };

export class UdsProtocolError extends Error {
  constructor(readonly code: "invalid_json" | "line_too_large" | "empty_line", message: string) {
    super(message);
    this.name = "UdsProtocolError";
  }
}

export function parseUdsRequestLine(line: string): SchedulerRequest {
  if (Buffer.byteLength(line, "utf8") > MAX_UDS_LINE_BYTES) {
    throw new UdsProtocolError("line_too_large", "UDS 请求超过最大行长度");
  }
  if (line.trim().length === 0) throw new UdsProtocolError("empty_line", "UDS 请求行不能为空");

  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    throw new UdsProtocolError("invalid_json", "UDS 请求不是有效 JSON");
  }

  return parseSchedulerRequest(value);
}

export function serializeUdsResponse(response: SchedulerUdsResponse): string {
  return `${JSON.stringify(response)}\n`;
}

export function schedulerErrorResponse(error: unknown): SchedulerError {
  if (error instanceof ContractValidationError) {
    return { code: "validation_error", message: error.message };
  }
  if (error instanceof SchedulerRepositoryError) {
    return { code: error.code, message: error.message };
  }
  if (error instanceof OccurrenceDispatchError) {
    return { code: error.code, message: error.message };
  }
  if (error instanceof UdsProtocolError) {
    return { code: "validation_error", message: error.message };
  }
  if (isStructuredSchedulerError(error)) return { code: error.code, message: error.message };
  return { code: "internal_error", message: "scheduler 内部错误" };
}

function isStructuredSchedulerError(
  error: unknown,
): error is Error & { code: SchedulerErrorCode } {
  if (!(error instanceof Error) || !("code" in error)) return false;
  const code = (error as Error & { code?: unknown }).code;
  return typeof code === "string" && [
    "validation_error",
    "not_found",
    "conflict",
    "busy",
    "session_busy",
    "trigger_already_handled",
    "stale_occurrence",
    "not_due",
    "invalid_schedule",
    "service_unavailable",
    "degraded",
    "internal_error",
  ].includes(code);
}

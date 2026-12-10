import { ContractValidationError, parseSchedulerDocument } from "../../contracts/validation";
import type { Job, SchedulerDocument } from "../../contracts/types";

export const V1_SCHEMA_VERSION = "V1.0" as const;

export interface SchedulerFileV1 {
  version: typeof V1_SCHEMA_VERSION;
  jobs: Job[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseSchedulerFileV1(input: unknown): SchedulerDocument {
  if (!isRecord(input)) {
    throw new ContractValidationError([{ path: "document", message: "必须是对象" }]);
  }

  const issues = [];
  if (!Object.hasOwn(input, "version")) {
    issues.push({ path: "document.version", message: "必填项" });
  } else if (input.version !== V1_SCHEMA_VERSION) {
    issues.push({ path: "document.version", message: `V1.0 文件版本必须为 ${V1_SCHEMA_VERSION}` });
  }
  if (!Object.hasOwn(input, "jobs")) issues.push({ path: "document.jobs", message: "必填项" });
  for (const key of Object.keys(input)) {
    if (key !== "version" && key !== "jobs") issues.push({ path: `document.${key}`, message: "未知字段" });
  }
  if (issues.length > 0) throw new ContractValidationError(issues);

  return parseSchedulerDocument({ jobs: input.jobs });
}

export function serializeSchedulerFileV1(document: SchedulerDocument): SchedulerFileV1 {
  const validated = parseSchedulerDocument(document);
  return { version: V1_SCHEMA_VERSION, jobs: validated.jobs };
}

import { ContractValidationError } from "../../contracts/validation";
import type { SchedulerDocument } from "../../contracts/types";
import { parseSchedulerFileV1, serializeSchedulerFileV1, V1_SCHEMA_VERSION } from "./V1.0";

export const CURRENT_SCHEDULER_SCHEMA_VERSION = V1_SCHEMA_VERSION;

export class UnsupportedSchedulerSchemaVersionError extends Error {
  constructor(readonly version: string) {
    super(`scheduler.yaml 版本 ${version} 不受支持，当前仅支持 ${CURRENT_SCHEDULER_SCHEMA_VERSION}`);
    this.name = "UnsupportedSchedulerSchemaVersionError";
  }
}

export function parseVersionedSchedulerFile(input: unknown): SchedulerDocument {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new ContractValidationError([{ path: "document", message: "必须是对象" }]);
  }
  const file = input as Record<string, unknown>;

  if (!Object.hasOwn(file, "version") || typeof file.version !== "string") {
    throw new ContractValidationError([
      { path: "document.version", message: '必须是如 "V1.0" 的版本字符串' },
    ]);
  }

  switch (file.version) {
    case V1_SCHEMA_VERSION:
      return parseSchedulerFileV1(file);
    default:
      throw new UnsupportedSchedulerSchemaVersionError(file.version);
  }
}

export function serializeCurrentSchedulerFile(document: SchedulerDocument): unknown {
  switch (CURRENT_SCHEDULER_SCHEMA_VERSION) {
    case V1_SCHEMA_VERSION:
      return serializeSchedulerFileV1(document);
    default:
      throw new Error("当前 scheduler schema 没有对应的序列化器");
  }
}

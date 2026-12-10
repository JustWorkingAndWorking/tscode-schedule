import { ulid } from "ulid";
import { asExecutionId, asJobId, asTriggerId } from "../contracts/validation";
import type { ExecutionId, JobId, TriggerId } from "../contracts/types";

export function createJobId(): JobId {
  return asJobId(`job_${ulid()}`);
}

export function createTriggerId(): TriggerId {
  return asTriggerId(`tg_${ulid()}`);
}

export function createExecutionId(): ExecutionId {
  return asExecutionId(`exec_${ulid()}`);
}

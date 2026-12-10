import type { SchedulerErrorCode } from "../contracts/types";

export class SchedulerServiceError extends Error {
  constructor(readonly code: SchedulerErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "SchedulerServiceError";
  }
}

import type { DispatchRequest, Job, JobId, TriggerId, Utc8DateTime } from "../contracts/types";
import { SchedulerRepository, SchedulerRepositoryError } from "../storage/scheduler-repository";
import { isUtc8DateTime } from "../contracts/validation";

export class DispatchCoordinatorError extends Error {
  constructor(readonly code: "busy" | "session_busy" | "validation_error", message: string) {
    super(message);
    this.name = "DispatchCoordinatorError";
  }
}

export interface DispatchRepository {
  getJob(jobId: JobId): Promise<Job>;
  consumeTriggerOccurrence: SchedulerRepository["consumeTriggerOccurrence"];
}

export type ExecutionRunContext =
  | { source: "manual"; job_id: JobId; pid: string; requested_at: Utc8DateTime }
  | { source: "cron"; job_id: JobId; trigger_id: TriggerId; expected_at: Utc8DateTime };

export type JobExecutor = (job: Job, context?: ExecutionRunContext) => unknown | Promise<unknown>;

export class DispatchCoordinator {
  private readonly busyKeys = new Set<string>();

  constructor(
    private readonly repository: DispatchRepository,
    private readonly executor: JobExecutor,
    private readonly now: () => number = Date.now,
  ) {}

  async dispatch(request: DispatchRequest): Promise<unknown> {
    if (!isUtc8DateTime(request.expected_at)) {
      throw new DispatchCoordinatorError("validation_error", "expected_at 必须是有效的 UTC+08:00 时间");
    }
    const job = await this.repository.getJob(request.job_id);
    if (!job.enabled) throw new SchedulerRepositoryError("validation_error", "已停用任务不能定时执行");
    const trigger = job.triggers.find((entry) => entry.id === request.trigger_id);
    if (!trigger) throw new SchedulerRepositoryError("not_found", `找不到触发器：${request.trigger_id}`);

    return this.withJobLock(job, async () => {
      await this.repository.consumeTriggerOccurrence(
        request.job_id,
        request.trigger_id,
        request.expected_at,
        this.now(),
      );
      return this.executor(job, {
        source: "cron",
        job_id: request.job_id,
        trigger_id: request.trigger_id,
        expected_at: request.expected_at,
      });
    }, request.trigger_id);
  }

  async runJob(jobId: JobId, context?: ExecutionRunContext): Promise<unknown> {
    const job = await this.repository.getJob(jobId);
    return this.withJobLock(job, async () => this.executor(job, context));
  }

  private async withJobLock<T>(job: Job, operation: () => Promise<T>, triggerId?: TriggerId): Promise<T> {
    const keys = [`job:${job.id}`];
    if (triggerId) keys.push(`trigger:${triggerId}`);
    const sessionId = job.executions[0]?.type === "existing_session_prompt"
      ? job.executions[0].session_id
      : undefined;
    if (sessionId) keys.push(`session:${sessionId}`);
    const sessionKey = sessionId ? `session:${sessionId}` : undefined;
    if (keys.some((key) => this.busyKeys.has(key))) {
      const sessionBusy = sessionKey !== undefined && this.busyKeys.has(sessionKey);
      throw new DispatchCoordinatorError(
        sessionBusy ? "session_busy" : "busy",
        sessionBusy ? "目标会话正在执行，拒绝排队" : "任务或触发器正在执行，拒绝排队",
      );
    }
    keys.forEach((key) => this.busyKeys.add(key));
    try {
      return await operation();
    } finally {
      keys.forEach((key) => this.busyKeys.delete(key));
    }
  }
}

import {
  asUtc8DateTime,
  isJobId,
  isTriggerId,
  parseCreateJobInput,
  parseSaveJobInput,
  parseTriggerInput,
  parseUpdateJobInput,
} from "../contracts/validation";
import type {
  CreateJobInput,
  Execution,
  Job,
  JobId,
  SaveJobInput,
  Trigger,
  TriggerId,
  TriggerInput,
  Utc8DateTime,
  UpdateJobInput,
} from "../contracts/types";
import { createExecutionId, createJobId, createTriggerId } from "./ids";
import { SchedulerYamlStore } from "./scheduler-yaml";
import { consumeExpectedOccurrence } from "../cron/occurrence";

export class SchedulerRepositoryError extends Error {
  constructor(readonly code: "not_found" | "validation_error", message: string) {
    super(message);
    this.name = "SchedulerRepositoryError";
  }
}

export class SchedulerRepository {
  constructor(
    private readonly store = new SchedulerYamlStore(),
    private readonly clock: () => number = Date.now,
  ) {}

  async listJobs(): Promise<Job[]> {
    return (await this.store.load()).jobs;
  }

  async getJob(jobId: JobId): Promise<Job> {
    this.assertJobId(jobId);
    const document = await this.store.load();
    const job = document.jobs.find((entry) => entry.id === jobId);
    if (!job) throw new SchedulerRepositoryError("not_found", `找不到任务：${jobId}`);
    return job;
  }

  async createJob(input: CreateJobInput): Promise<Job> {
    const validInput = parseCreateJobInput(input);
    return this.store.updateDocument((document) => {
      const job = this.buildJob(validInput);
      return {
        document: { ...document, jobs: [...document.jobs, job] },
        result: job,
      };
    });
  }

  async saveJob(jobId: JobId, input: SaveJobInput): Promise<Job> {
    this.assertJobId(jobId);
    const validInput = parseSaveJobInput(input);
    return this.store.updateDocument((document) => {
      const index = document.jobs.findIndex((job) => job.id === jobId);
      if (index < 0) throw new SchedulerRepositoryError("not_found", `找不到任务：${jobId}`);

      const current = document.jobs[index];
      const currentTriggers = new Map(current.triggers.map((trigger) => [trigger.id, trigger]));
      const triggers = validInput.triggers.map(({ id, ...triggerInput }) => {
        if (!id) return this.buildTrigger(triggerInput);
        const previous = currentTriggers.get(id);
        if (!previous) throw new SchedulerRepositoryError("not_found", `计划规则已变化：${id}`);
        return { ...triggerInput, id: previous.id, state: previous.state } as Trigger;
      });
      const updated: Job = {
        ...current,
        name: validInput.name,
        description: validInput.description,
        enabled: triggers.length > 0 && validInput.enabled,
        triggers,
        executions: [this.preserveExecutionId(validInput.execution, current.executions[0])],
      };
      const jobs = [...document.jobs];
      jobs[index] = updated;
      return { document: { ...document, jobs }, result: updated };
    });
  }

  async updateJob(jobId: JobId, changes: UpdateJobInput): Promise<Job> {
    this.assertJobId(jobId);
    const validChanges = parseUpdateJobInput(changes);
    return this.store.updateDocument((document) => {
      const index = document.jobs.findIndex((job) => job.id === jobId);
      if (index < 0) throw new SchedulerRepositoryError("not_found", `找不到任务：${jobId}`);

      const current = document.jobs[index];
      const updated: Job = {
        ...current,
        enabled: validChanges.enabled,
        ...(validChanges.name !== undefined ? { name: validChanges.name } : {}),
        ...(Object.hasOwn(validChanges, "description") ? { description: validChanges.description } : {}),
        ...(validChanges.execution !== undefined
          ? { executions: [this.preserveExecutionId(validChanges.execution, current.executions[0])] }
          : {}),
      };
      const jobs = [...document.jobs];
      jobs[index] = updated;
      return { document: { ...document, jobs }, result: updated };
    });
  }

  async setJobEnabled(jobId: JobId, enabled: boolean): Promise<Job> {
    if (typeof enabled !== "boolean") {
      throw new SchedulerRepositoryError("validation_error", "enabled 必须是布尔值");
    }
    return this.updateJob(jobId, { enabled });
  }

  async deleteJob(jobId: JobId): Promise<boolean> {
    this.assertJobId(jobId);
    return this.store.updateDocument((document) => {
      const jobs = document.jobs.filter((job) => job.id !== jobId);
      return { document: jobs.length === document.jobs.length ? document : { ...document, jobs }, result: jobs.length !== document.jobs.length };
    });
  }

  async addTrigger(jobId: JobId, input: TriggerInput): Promise<Trigger> {
    this.assertJobId(jobId);
    const validInput = parseTriggerInput(input);
    return this.store.updateDocument((document) => {
      const index = document.jobs.findIndex((job) => job.id === jobId);
      if (index < 0) throw new SchedulerRepositoryError("not_found", `找不到任务：${jobId}`);

      const current = document.jobs[index];
      const trigger = this.buildTrigger(validInput);
      const updated = { ...current, triggers: [...current.triggers, trigger] };
      const jobs = [...document.jobs];
      jobs[index] = updated;
      return { document: { ...document, jobs }, result: trigger };
    });
  }

  async updateTrigger(jobId: JobId, triggerId: TriggerId, input: TriggerInput): Promise<Trigger> {
    this.assertJobId(jobId);
    this.assertTriggerId(triggerId);
    const validInput = parseTriggerInput(input);
    return this.store.updateDocument((document) => {
      const jobIndex = document.jobs.findIndex((job) => job.id === jobId);
      if (jobIndex < 0) throw new SchedulerRepositoryError("not_found", `找不到任务：${jobId}`);
      const currentJob = document.jobs[jobIndex];
      const triggerIndex = currentJob.triggers.findIndex((trigger) => trigger.id === triggerId);
      if (triggerIndex < 0) throw new SchedulerRepositoryError("not_found", `找不到触发器：${triggerId}`);

      const current = currentJob.triggers[triggerIndex];
      const updatedTrigger = { ...validInput, id: current.id, state: current.state } as Trigger;
      const triggers = [...currentJob.triggers];
      triggers[triggerIndex] = updatedTrigger;
      const updatedJob = { ...currentJob, triggers };
      const jobs = [...document.jobs];
      jobs[jobIndex] = updatedJob;
      return { document: { ...document, jobs }, result: updatedTrigger };
    });
  }

  async deleteTrigger(jobId: JobId, triggerId: TriggerId): Promise<boolean> {
    this.assertJobId(jobId);
    this.assertTriggerId(triggerId);
    return this.store.updateDocument((document) => {
      const jobIndex = document.jobs.findIndex((job) => job.id === jobId);
      if (jobIndex < 0) return { document, result: false };

      const current = document.jobs[jobIndex];
      const triggers = current.triggers.filter((trigger) => trigger.id !== triggerId);
      if (triggers.length === current.triggers.length) return { document, result: false };

      const updated: Job = {
        ...current,
        triggers,
        ...(triggers.length === 0 ? { enabled: false } : {}),
      };
      const jobs = [...document.jobs];
      jobs[jobIndex] = updated;
      return { document: { ...document, jobs }, result: true };
    });
  }

  async consumeTriggerOccurrence(
    jobId: JobId,
    triggerId: TriggerId,
    expectedAt: Utc8DateTime,
    nowEpochMilliseconds: number,
  ): Promise<Trigger> {
    this.assertJobId(jobId);
    this.assertTriggerId(triggerId);
    return this.store.updateDocument((document) => {
      const jobIndex = document.jobs.findIndex((job) => job.id === jobId);
      if (jobIndex < 0) throw new SchedulerRepositoryError("not_found", `找不到任务：${jobId}`);
      const job = document.jobs[jobIndex];
      if (!job.enabled) throw new SchedulerRepositoryError("validation_error", "已停用任务不能消费定时触发");
      const triggerIndex = job.triggers.findIndex((trigger) => trigger.id === triggerId);
      if (triggerIndex < 0) throw new SchedulerRepositoryError("not_found", `找不到触发器：${triggerId}`);

      const current = job.triggers[triggerIndex];
      const consumed = consumeExpectedOccurrence(current, job.created_at, expectedAt, nowEpochMilliseconds);
      const triggers = [...job.triggers];
      triggers[triggerIndex] = consumed;
      const jobs = [...document.jobs];
      jobs[jobIndex] = { ...job, triggers };
      return { document: { ...document, jobs }, result: consumed };
    });
  }

  private buildJob(input: CreateJobInput): Job {
    const job: Job = {
      id: createJobId(),
      name: input.name,
      enabled: input.triggers.length === 0 ? false : input.enabled,
      created_at: this.nowUtc8(),
      triggers: input.triggers.map((trigger) => this.buildTrigger(trigger)),
      executions: [this.buildExecution(input.execution)],
    };
    if (input.description !== undefined) job.description = input.description;
    return job;
  }

  private buildTrigger(input: TriggerInput): Trigger {
    return {
      ...input,
      id: createTriggerId(),
      state: { last_handled_at: null },
    } as Trigger;
  }

  private buildExecution(input: CreateJobInput["execution"]): Execution {
    return { ...input, id: createExecutionId() } as Execution;
  }

  private preserveExecutionId(input: CreateJobInput["execution"], current: Execution): Execution {
    return { ...input, id: current.id } as Execution;
  }

  private nowUtc8() {
    const minute = Math.floor(this.clock() / 60_000) * 60_000;
    const date = new Date(minute + 8 * 60 * 60 * 1000);
    const year = String(date.getUTCFullYear()).padStart(4, "0");
    const month = String(date.getUTCMonth() + 1).padStart(2, "0");
    const day = String(date.getUTCDate()).padStart(2, "0");
    const hour = String(date.getUTCHours()).padStart(2, "0");
    const minuteText = String(date.getUTCMinutes()).padStart(2, "0");
    return asUtc8DateTime(`${year}-${month}-${day}T${hour}:${minuteText}+08:00`);
  }

  private assertJobId(jobId: unknown): asserts jobId is JobId {
    if (!isJobId(jobId)) throw new SchedulerRepositoryError("validation_error", "任务 ID 格式无效");
  }

  private assertTriggerId(triggerId: unknown): asserts triggerId is TriggerId {
    if (!isTriggerId(triggerId)) throw new SchedulerRepositoryError("validation_error", "触发器 ID 格式无效");
  }
}

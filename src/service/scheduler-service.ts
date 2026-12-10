import { execFile } from "node:child_process";
import * as path from "node:path";
import { promisify } from "node:util";
import type { DispatchRequest, HealthResponse, Job, JobId, TestAgentCatalog, TestAgentCommandEntry, Utc8DateTime } from "../contracts/types";
import { fromEpochMinute, floorEpochMinute } from "../cron/time";
import { CronLogReader } from "../cron/log-reader";
import { SCHEDULER_BINARY_PATH } from "../cron/projector";
import { CronReconciler } from "../cron/reconciler";
import { DispatchCoordinator, type ExecutionRunContext } from "../scheduler/dispatch-coordinator";
import { SchedulerRepository } from "../storage/scheduler-repository";
import { DEFAULT_SCHEDULER_DATA_DIRECTORY, SchedulerYamlStore } from "../storage/scheduler-yaml";
import { TestAgentApiError, TestAgentClient } from "../testagent/client";
import { PromptExecutors } from "../testagent/executors";
import { mergeTestFlowCommands } from "../testflow/commands";
import type { TestFlowRunnerLike } from "../testflow/runner";
import { renderCronProjectionEntry } from "../cron/projector";
import { SchedulerUdsServer, DEFAULT_SCHEDULER_SOCKET_PATH } from "../uds/server";
import { acquireSchedulerServiceLock, ensureSchedulerRuntimeDirectory } from "./locks";
import { SchedulerServiceError } from "./errors";

export const DEFAULT_SCHEDULER_RUNTIME_DIRECTORY = "/run/tscode-schedule";
const CRON_HISTORY_PAGE_SIZE = 5;
const execFileAsync = promisify(execFile);

export interface ManualRunLogEntry {
  pid: string;
  event: "CMD" | "FAILED" | "TESTFLOW_FAILED";
  job_id: JobId;
  requested_at: Utc8DateTime;
  exit_code?: number;
}

export type ManualRunLogWriter = (entry: ManualRunLogEntry) => Promise<void>;

export interface TestFlowFailureLogEntry {
  pid: string;
  job_id: JobId;
  trigger_id: Extract<ExecutionRunContext, { source: "cron" }>["trigger_id"];
  expected_at: Extract<ExecutionRunContext, { source: "cron" }>["expected_at"];
  exit_code: number | null;
}

export type TestFlowFailureLogWriter = (entry: TestFlowFailureLogEntry) => Promise<void>;

export async function writeManualRunSyslog(entry: ManualRunLogEntry): Promise<void> {
  const command = `${SCHEDULER_BINARY_PATH} --manual-run --job-id ${entry.job_id} --requested-at ${entry.requested_at}`;
  await writeCronEvent(entry.pid, entry.event, command, entry.exit_code);
}

export async function writeTestFlowFailureSyslog(entry: TestFlowFailureLogEntry): Promise<void> {
  const command = renderCronProjectionEntry({
    jobId: entry.job_id,
    triggerId: entry.trigger_id,
    expectedAt: entry.expected_at,
  }).line;
  await writeCronEvent(entry.pid, "TESTFLOW_FAILED", command, entry.exit_code);
}

async function writeCronEvent(pid: string, event: "CMD" | "FAILED" | "TESTFLOW_FAILED", command: string, exitCode?: number | null): Promise<void> {
  const result = exitCode === undefined || exitCode === null ? "" : ` exit status ${exitCode}`;
  const message = `(root) ${event} (${command}${result})`;
  await execFileAsync("logger", ["-p", "cron.info", "-t", "CRON", `--id=${pid}`, "--", message], { timeout: 5_000 });
}

export interface SchedulerExecutorHandlers {
  runJob?: (jobId: JobId) => unknown | Promise<unknown>;
  dispatch?: (request: DispatchRequest) => unknown | Promise<unknown>;
}

export interface SchedulerServiceOptions {
  serviceVersion: string;
  dataDirectory?: string;
  runtimeDirectory?: string;
  socketPath?: string;
  cronFilePath?: string;
  now?: () => number;
  reconcileIntervalMilliseconds?: number;
  executors?: SchedulerExecutorHandlers;
  testAgentClient?: TestAgentClient;
  promptExecutors?: PromptExecutors;
  testFlowRunner?: TestFlowRunnerLike;
  readTestAgentEnvironment?: (port: number) => Promise<NodeJS.ProcessEnv>;
  dispatchCoordinator?: DispatchCoordinator;
  logReader?: CronLogReader;
  manualRunLogWriter?: ManualRunLogWriter;
  testFlowFailureLogWriter?: TestFlowFailureLogWriter;
}

export class SchedulerService {
  readonly store: SchedulerYamlStore;
  readonly repository: SchedulerRepository;
  readonly cronReconciler: CronReconciler;
  readonly udsServer: SchedulerUdsServer;
  readonly logReader: CronLogReader;
  readonly testAgentClient: TestAgentClient;
  readonly promptExecutors: PromptExecutors;
  readonly dispatchCoordinator: DispatchCoordinator;

  private readonly runtimeDirectory: string;
  private readonly serviceVersion: string;
  private readonly now: () => number;
  private readonly executors: SchedulerExecutorHandlers;
  private readonly manualRunLogWriter: ManualRunLogWriter | undefined;
  private readonly testFlowFailureLogWriter: TestFlowFailureLogWriter;
  private manualRunSequence = 0;
  private testFlowFailureSequence = 0;
  private releaseOwnerLock: (() => Promise<void>) | undefined;
  private unsubscribeStore: (() => void) | undefined;
  private unsubscribeReconciled: (() => void) | undefined;
  private startPromise: Promise<void> | undefined;
  private started = false;
  private startupError: unknown;
  private reconcilePending = true;
  private yamlLastReconciledAt: Utc8DateTime | null = null;

  constructor(options: SchedulerServiceOptions) {
    if (!options.serviceVersion.trim()) throw new SchedulerServiceError("validation_error", "SchedulerService 必须提供版本号");
    this.serviceVersion = options.serviceVersion;
    this.now = options.now ?? Date.now;
    this.executors = options.executors ?? {};
    this.manualRunLogWriter = options.manualRunLogWriter;
    this.testFlowFailureLogWriter = options.testFlowFailureLogWriter ?? writeTestFlowFailureSyslog;
    this.runtimeDirectory = options.runtimeDirectory ?? DEFAULT_SCHEDULER_RUNTIME_DIRECTORY;
    const socketPath = options.socketPath ?? path.join(this.runtimeDirectory, "scheduler.sock");
    this.store = new SchedulerYamlStore(options.dataDirectory ?? DEFAULT_SCHEDULER_DATA_DIRECTORY);
    this.repository = new SchedulerRepository(this.store, this.now);
    this.testAgentClient = options.testAgentClient ?? new TestAgentClient();
    this.promptExecutors = options.promptExecutors ?? new PromptExecutors({
      client: this.testAgentClient,
      ...(options.testFlowRunner ? { testFlowRunner: options.testFlowRunner } : {}),
      ...(options.readTestAgentEnvironment ? { readTestAgentEnvironment: options.readTestAgentEnvironment } : {}),
      onTestFlowFailure: (context, exit) => this.recordTestFlowFailure(context, exit.exitCode),
    });
    this.dispatchCoordinator = options.dispatchCoordinator ?? new DispatchCoordinator(
      this.repository,
      (job, context) => this.executeJob(job, context),
      this.now,
    );
    this.cronReconciler = new CronReconciler(
      this.store,
      options.cronFilePath,
      this.now,
      options.reconcileIntervalMilliseconds,
    );
    this.logReader = options.logReader ?? new CronLogReader();
    this.udsServer = new SchedulerUdsServer(this.repository, {
      health: () => this.getHealth(),
      getCatalog: () => this.getCatalog(),
      getCommands: (directory) => this.getCommands(directory),
      runJob: (jobId) => this.runJob(jobId),
      dispatch: (request) => this.dispatch(request),
      getHistory: (jobId, page) => this.getHistory(jobId, page),
    }, socketPath);
  }

  async start(): Promise<void> {
    if (this.started) return;
    if (!this.startPromise) this.startPromise = this.startInternal();
    try {
      await this.startPromise;
    } finally {
      this.startPromise = undefined;
    }
  }

  async stop(): Promise<void> {
    this.started = false;
    await this.promptExecutors.dispose();
    await this.cronReconciler.stop();
    this.unsubscribeStore?.();
    this.unsubscribeStore = undefined;
    this.unsubscribeReconciled?.();
    this.unsubscribeReconciled = undefined;
    try {
      await this.udsServer.close();
    } finally {
      const release = this.releaseOwnerLock;
      this.releaseOwnerLock = undefined;
      if (release) await release();
    }
  }

  getHealth(): HealthResponse {
    const cronLast = this.cronReconciler.lastSuccessfulAt;
    const yamlLast = this.yamlLastReconciledAt ?? cronLast;
    const degraded = this.startupError !== undefined ||
      this.reconcilePending ||
      this.cronReconciler.lastError !== undefined ||
      yamlLast === null ||
      cronLast === null;

    return {
      status: !this.started ? "starting" : degraded ? "degraded" : "ready",
      service_version: this.serviceVersion,
      yaml_last_reconciled_at: yamlLast,
      cron_last_reconciled_at: cronLast,
    };
  }

  private async startInternal(): Promise<void> {
    await ensureSchedulerRuntimeDirectory(this.runtimeDirectory);
    this.releaseOwnerLock = await acquireSchedulerServiceLock(this.runtimeDirectory);
    try {
      this.unsubscribeStore = this.store.onCommit(() => {
        this.yamlLastReconciledAt = this.nowUtc8();
        this.reconcilePending = true;
        this.startupError = undefined;
      });
      this.unsubscribeReconciled = this.cronReconciler.onReconciled(() => {
        this.reconcilePending = false;
        this.startupError = undefined;
      });

      try {
        await this.store.load();
        this.yamlLastReconciledAt = this.nowUtc8();
        this.startupError = undefined;
      } catch (error) {
        this.startupError = error;
        this.reconcilePending = true;
      }

      await this.cronReconciler.start((error) => {
        this.startupError = error;
        this.reconcilePending = true;
      });
      await this.udsServer.start();
      this.started = true;
    } catch (error) {
      await this.cleanupAfterFailedStart();
      if (error instanceof SchedulerServiceError) throw error;
      throw new SchedulerServiceError("service_unavailable", "SchedulerService UDS 启动失败", { cause: error });
    }
  }

  private async cleanupAfterFailedStart(): Promise<void> {
    this.started = false;
    await this.promptExecutors.dispose();
    await this.cronReconciler.stop();
    this.unsubscribeStore?.();
    this.unsubscribeStore = undefined;
    this.unsubscribeReconciled?.();
    this.unsubscribeReconciled = undefined;
    try {
      await this.udsServer.close();
    } finally {
      const release = this.releaseOwnerLock;
      this.releaseOwnerLock = undefined;
      if (release) await release();
    }
  }

  private async runJob(jobId: JobId): Promise<unknown> {
    const entry = {
      pid: `${process.pid}${String(++this.manualRunSequence).padStart(4, "0")}`,
      job_id: jobId,
      requested_at: this.nowUtc8(),
    };
    const context: ExecutionRunContext = { source: "manual", ...entry };
    const execute = () => this.executors.runJob
      ? this.executors.runJob(jobId)
      : this.dispatchCoordinator.runJob(jobId, context);
    let result: unknown;
    try {
      result = await execute();
    } catch (error) {
      if (this.manualRunLogWriter) await this.manualRunLogWriter({ ...entry, event: "FAILED" }).catch(() => undefined);
      throw error;
    }

    if (!this.manualRunLogWriter) return result;

    let historyRecorded = true;
    try {
      await this.manualRunLogWriter({ ...entry, event: "CMD" });
    } catch {
      historyRecorded = false;
    }
    return typeof result === "object" && result !== null && !Array.isArray(result)
      ? { ...(result as Record<string, unknown>), history_recorded: historyRecorded }
      : { result, history_recorded: historyRecorded };
  }

  private async dispatch(request: DispatchRequest): Promise<unknown> {
    return this.executors.dispatch
      ? this.executors.dispatch(request)
      : this.dispatchCoordinator.dispatch(request);
  }

  private async executeJob(job: Job, context?: ExecutionRunContext): Promise<unknown> {
    const execution = job.executions[0];
    try {
      return execution.type === "new_session_prompt"
        ? await this.promptExecutors.runNew(execution, context)
        : await this.promptExecutors.runExisting(execution, context);
    } catch (error) {
      if (error instanceof SchedulerServiceError) throw error;
      if (error instanceof TestAgentApiError) {
        throw new SchedulerServiceError("service_unavailable", error.message, { cause: error });
      }
      throw new SchedulerServiceError("internal_error", "TestAgent executor 执行失败", { cause: error });
    }
  }

  private async getCatalog(): Promise<TestAgentCatalog> {
    try {
      return await this.testAgentClient.getCatalog();
    } catch (error) {
      if (error instanceof TestAgentApiError) {
        throw new SchedulerServiceError("service_unavailable", error.message, { cause: error });
      }
      throw new SchedulerServiceError("internal_error", "TestAgent catalog 获取失败", { cause: error });
    }
  }

  private async getCommands(directory?: string): Promise<TestAgentCommandEntry[]> {
    try {
      return mergeTestFlowCommands(await this.testAgentClient.getCommands(directory));
    } catch { return mergeTestFlowCommands([]); }
  }

  private async recordTestFlowFailure(context: ExecutionRunContext, exitCode: number | null): Promise<void> {
    if (context.source === "manual") {
      await this.manualRunLogWriter?.({
        pid: context.pid,
        event: "TESTFLOW_FAILED",
        job_id: context.job_id,
        requested_at: context.requested_at,
        ...(exitCode === null ? {} : { exit_code: exitCode }),
      });
      return;
    }
    const pid = `${process.pid}${String(++this.testFlowFailureSequence).padStart(6, "0")}`;
    await this.testFlowFailureLogWriter({
      pid,
      job_id: context.job_id,
      trigger_id: context.trigger_id,
      expected_at: context.expected_at,
      exit_code: exitCode,
    });
  }

  private async getHistory(jobId: JobId, requestedPage = 1): Promise<unknown> {
    const snapshot = await this.logReader.read(this.now());
    const runs = snapshot.runs
      .filter((run) => run.job_id === jobId)
      .sort((left, right) => right.started_at.localeCompare(left.started_at) || right.pid.localeCompare(left.pid));
    const total = runs.length;
    const pageCount = Math.ceil(total / CRON_HISTORY_PAGE_SIZE);
    const page = pageCount === 0 ? 1 : Math.min(requestedPage, pageCount);
    const start = (page - 1) * CRON_HISTORY_PAGE_SIZE;
    return {
      status: snapshot.status,
      history_complete: snapshot.history_complete,
      warnings: snapshot.warnings,
      runs: runs.slice(start, start + CRON_HISTORY_PAGE_SIZE),
      pagination: {
        page,
        page_size: CRON_HISTORY_PAGE_SIZE,
        total,
        page_count: pageCount,
        has_previous: page > 1,
        has_next: page < pageCount,
      },
    };
  }

  private nowUtc8(): Utc8DateTime {
    return fromEpochMinute(floorEpochMinute(this.now()));
  }
}

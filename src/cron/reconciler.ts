import { SchedulerYamlStore } from "../storage/scheduler-yaml";
import type { Utc8DateTime } from "../contracts/types";
import { writeManagedCronFile, type CronFileWriteResult } from "./managed-file";
import { generateCronProjection, CRON_MANAGED_FILE_PATH } from "./projector";
import { floorEpochMinute, fromEpochMinute } from "./time";

export class CronReconciler {
  private timer: NodeJS.Timeout | undefined;
  private unsubscribe: (() => void) | undefined;
  private started = false;
  private operationQueue: Promise<void> = Promise.resolve();
  private readonly reconciledListeners = new Set<(at: Utc8DateTime) => void>();
  private errorHandler: (error: unknown) => void = (error) => {
    const message = error instanceof Error ? error.message : "未知错误";
    process.emitWarning(`Cron 对账失败：${message}`);
  };
  lastError: unknown;
  lastSuccessfulAt: Utc8DateTime | null = null;

  constructor(
    private readonly store: SchedulerYamlStore,
    private readonly filePath = CRON_MANAGED_FILE_PATH,
    private readonly clock: () => number = Date.now,
    private readonly intervalMilliseconds = 60_000,
  ) {}

  async start(onError?: (error: unknown) => void): Promise<void> {
    if (this.started) return;
    this.started = true;
    if (onError) this.errorHandler = onError;
    this.unsubscribe = this.store.onCommit(() => {
      void this.runBackgroundReconcile();
    });
    this.timer = setInterval(() => {
      void this.runBackgroundReconcile();
    }, this.intervalMilliseconds);
    this.timer.unref();
    await this.runBackgroundReconcile();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.started = false;
    await this.operationQueue;
  }

  onReconciled(listener: (at: Utc8DateTime) => void): () => void {
    this.reconciledListeners.add(listener);
    return () => this.reconciledListeners.delete(listener);
  }

  async reconcile(): Promise<CronFileWriteResult> {
    const operation = this.operationQueue.then(async () => {
      const document = await this.store.load();
      const content = generateCronProjection(document, this.clock());
      const result = await writeManagedCronFile(content, this.filePath);
      this.lastError = undefined;
      this.lastSuccessfulAt = fromEpochMinute(floorEpochMinute(this.clock()));
      for (const listener of this.reconciledListeners) {
        try {
          listener(this.lastSuccessfulAt);
        } catch {
          process.emitWarning("Cron 对账完成监听器失败");
        }
      }
      return result;
    }).catch((error) => {
      this.lastError = error;
      throw error;
    });
    this.operationQueue = operation.then(() => undefined, () => undefined);
    return operation;
  }

  private async runBackgroundReconcile(): Promise<void> {
    try {
      await this.reconcile();
    } catch (error) {
      try {
        this.errorHandler(error);
      } catch {
        process.emitWarning("Cron 对账错误处理器自身失败");
      }
    }
  }
}

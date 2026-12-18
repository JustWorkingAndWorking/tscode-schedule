import { spawn, type ChildProcess } from "node:child_process";
import { Transform, Writable } from "node:stream";
import { finished } from "node:stream/promises";
import { StringDecoder } from "node:string_decoder";
import type { ExecutionRunContext } from "../scheduler/dispatch-coordinator";
import { SchedulerServiceError } from "../service/errors";
import { resolveTestFlowInstallation, TestFlowInstallationError, type TestFlowInstallation } from "./installation";
import { TestFlowOutputLog, type TestFlowOutputLogLike, type TestFlowOutputRunResult } from "./output-log";

export interface TestFlowChildInput {
  command: "sdt-run" | "sdt-yolo-run";
  stageId: string;
  args?: string[];
  sessionId: string;
  workspace: string;
  serverUrl: string;
  userText: string;
  providerId?: string;
  modelId?: string;
  agent?: string;
  runContext: ExecutionRunContext;
}

export interface TestFlowChildExit {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  spawnError: boolean;
  outputLogError: boolean;
}

export interface TestFlowRunnerLike {
  start(input: TestFlowChildInput, onExit: (exit: TestFlowChildExit) => void | Promise<void>, testAgentEnvironment: NodeJS.ProcessEnv): Promise<void>;
  dispose(): Promise<void>;
}

export interface TestFlowRunnerOptions {
  env?: NodeJS.ProcessEnv;
  installation?: () => Promise<TestFlowInstallation>;
  spawn?: typeof spawn;
  shutdownGraceMilliseconds?: number;
  outputLog?: TestFlowOutputLogLike;
}

interface RunningChild {
  child: ChildProcess;
  closed: Promise<void>;
}

export class TestFlowRunner implements TestFlowRunnerLike {
  private readonly children = new Map<string, RunningChild>();
  private readonly outputLog: TestFlowOutputLogLike;
  private disposed = false;

  constructor(private readonly options: TestFlowRunnerOptions = {}) {
    this.outputLog = options.outputLog ?? new TestFlowOutputLog();
  }

  async start(
    input: TestFlowChildInput,
    onExit: (exit: TestFlowChildExit) => void | Promise<void>,
    testAgentEnvironment: NodeJS.ProcessEnv,
  ): Promise<void> {
    if (this.disposed) throw new SchedulerServiceError("service_unavailable", "TestFlow executor 已停止");
    if (this.children.has(input.sessionId)) {
      throw new SchedulerServiceError("session_busy", "目标会话已有 TestFlow 阶段正在运行");
    }

    let installation: TestFlowInstallation;
    try { installation = await (this.options.installation ?? (() => resolveTestFlowInstallation()))(); }
    catch (error) {
      const message = error instanceof TestFlowInstallationError ? error.message : "TestFlow CLI 不可用";
      throw new SchedulerServiceError("service_unavailable", message);
    }
    if (this.disposed) throw new SchedulerServiceError("service_unavailable", "TestFlow executor 已停止");
    const inherited = { ...(this.options.env ?? process.env) };
    delete inherited.OPENCODE_SERVER_PASSWORD;
    delete inherited.OPENCODE_SERVER_USERNAME;
    delete inherited.TESTAGENT_CLOUD_GITEE_BRANCH;
    Object.assign(inherited, testAgentEnvironment);
    if (typeof inherited.OPENCODE_SERVER_PASSWORD !== "string" || !inherited.OPENCODE_SERVER_PASSWORD) {
      throw new SchedulerServiceError("service_unavailable", "TestAgent 服务密码环境变量不可用");
    }
    const childEnv = buildTestFlowEnvironment(inherited, input, installation.resourcesPath);
    const args = ["run", input.stageId, ...(input.args ?? []), ...(input.command === "sdt-yolo-run" ? ["--unattended"] : [])];

    let outputSession;
    try {
      outputSession = await this.outputLog.beginRun({
        task_id: input.runContext.job_id,
        source: input.runContext.source,
        stage_id: input.stageId,
        ...(input.runContext.source === "cron" ? {
          trigger_id: input.runContext.trigger_id,
          expected_at: input.runContext.expected_at,
        } : {}),
      });
    } catch {
      throw new SchedulerServiceError("service_unavailable", "TestFlow 输出日志不可用或权限不安全");
    }

    let child: ChildProcess;
    try {
      child = (this.options.spawn ?? spawn)(installation.binaryPath, args, {
        cwd: input.workspace,
        env: childEnv,
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch {
      await outputSession.finish({ exit_code: null, signal: null, spawn_error: true, output_log_error: false }).catch(() => undefined);
      throw new SchedulerServiceError("service_unavailable", "无法启动 TestFlow 子进程");
    }

    let resolveClosed!: () => void;
    const closed = new Promise<void>((resolve) => { resolveClosed = resolve; });
    const running: RunningChild = { child, closed };
    this.children.set(input.sessionId, running);

    let outputLogError = false;
    const output = new Writable({
      write: (chunk: Buffer | string, _encoding, callback) => {
        void outputSession.writeOutput(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)).then(
          () => callback(),
          () => callback(new Error("TestFlow 输出日志写入失败")),
        );
      },
    });
    const outputFinished = finished(output).catch(() => { outputLogError = true; });
    let outputFailureTimer: NodeJS.Timeout | undefined;
    const stopChildForOutputFailure = (): void => {
      outputLogError = true;
      if (outputFailureTimer) return;
      try { child.kill("SIGTERM"); } catch { /* The child may have exited concurrently. */ }
      outputFailureTimer = setTimeout(() => {
        if (this.children.get(input.sessionId) === running) {
          try { child.kill("SIGKILL"); } catch { /* The child may have exited concurrently. */ }
        }
      }, this.options.shutdownGraceMilliseconds ?? 5_000);
      outputFailureTimer.unref();
    };
    output.on("error", () => {
      stopChildForOutputFailure();
    });
    if (child.stdout && child.stderr) {
      const stdoutDecoder = createUtf8Decoder();
      const stderrDecoder = createUtf8Decoder();
      stdoutDecoder.once("error", failOutputStream);
      stderrDecoder.once("error", failOutputStream);
      child.stdout.once("error", failOutputStream);
      child.stderr.once("error", failOutputStream);
      child.stdout.pipe(stdoutDecoder).pipe(output, { end: false });
      child.stderr.pipe(stderrDecoder).pipe(output, { end: false });
    } else {
      failOutputStream();
      output.destroy(new Error("TestFlow output stream unavailable"));
    }

    function failOutputStream(): void {
      stopChildForOutputFailure();
      output.destroy(new Error("TestFlow output stream failed"));
    }

    await new Promise<void>((resolve, reject) => {
      let started = false;
      let spawnError = false;

      child.once("spawn", () => {
        started = true;
        resolve();
      });
      child.once("error", () => {
        spawnError = true;
      });
      child.once("close", (exitCode, signal) => {
        if (outputFailureTimer) clearTimeout(outputFailureTimer);
        if (!output.destroyed) output.end();
        void (async () => {
          await outputFinished;
          const result: TestFlowOutputRunResult = {
            exit_code: exitCode,
            signal: signal as NodeJS.Signals | null,
            spawn_error: spawnError,
            output_log_error: outputLogError,
          };
          try { await outputSession.finish(result); } catch { outputLogError = true; }

          if (started) {
            await Promise.resolve(onExit({
              exitCode,
              signal: signal as NodeJS.Signals | null,
              spawnError,
              outputLogError,
            })).catch(() => undefined);
            if (this.children.get(input.sessionId) === running) this.children.delete(input.sessionId);
            resolveClosed();
            return;
          }
          if (this.children.get(input.sessionId) === running) this.children.delete(input.sessionId);
          reject(new SchedulerServiceError("service_unavailable", "无法启动 TestFlow 子进程"));
          resolveClosed();
        })().catch(() => {
          if (this.children.get(input.sessionId) === running) this.children.delete(input.sessionId);
          reject(new SchedulerServiceError("service_unavailable", "无法完成 TestFlow 输出日志"));
          resolveClosed();
        });
      });
    });
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    const running = [...this.children.values()];
    for (const entry of running) {
      try { entry.child.kill("SIGTERM"); } catch { /* Continue stopping other children. */ }
    }
    const grace = this.options.shutdownGraceMilliseconds ?? 5_000;
    await Promise.all(running.map(async (entry) => {
      if (this.childrenHas(entry)) {
        await waitForClose(entry.closed, grace);
        if (this.childrenHas(entry)) {
          try { entry.child.kill("SIGKILL"); } catch { /* The child may have exited concurrently. */ }
        }
      }
      await entry.closed;
    }));
  }

  private childrenHas(entry: RunningChild): boolean {
    return [...this.children.values()].includes(entry);
  }
}

export function buildTestFlowEnvironment(
  inherited: NodeJS.ProcessEnv,
  input: Pick<TestFlowChildInput, "sessionId" | "serverUrl" | "userText" | "providerId" | "modelId" | "agent">,
  resourcesPath: string,
): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = { ...inherited };
  environment.OPENCODE_SERVER_URL = input.serverUrl;
  environment.OPENCODE_SESSION_ID = input.sessionId;
  environment.OPENCODE_PROVIDER_ID = input.providerId ?? "";
  environment.OPENCODE_MODEL_ID = input.modelId ?? "";
  if (input.agent) environment.OPENCODE_AGENT = input.agent;
  else delete environment.OPENCODE_AGENT;
  environment.SDT_USER_TEXT = input.userText;
  environment.SDT_BRANCH = inherited.TESTAGENT_CLOUD_GITEE_BRANCH?.trim() || "default";
  environment.KILO_INTEGRATION = "1";
  environment._TESTFLOW_RESOURCES_DIR = resourcesPath;
  return environment;
}

function waitForClose(closed: Promise<void>, milliseconds: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(), milliseconds);
    timer.unref();
    void closed.then(() => { clearTimeout(timer); resolve(); });
  });
}

function createUtf8Decoder(): Transform {
  const decoder = new StringDecoder("utf8");
  return new Transform({
    transform(chunk: Buffer | string, _encoding, callback) {
      const text = decoder.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      callback(null, Buffer.from(text, "utf8"));
    },
    flush(callback) {
      const remainder = decoder.end();
      if (remainder) this.push(Buffer.from(remainder, "utf8"));
      callback();
    },
  });
}

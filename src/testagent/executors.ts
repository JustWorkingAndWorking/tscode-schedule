import { SchedulerServiceError } from "../service/errors";
import type { ExecutionRunContext } from "../scheduler/dispatch-coordinator";
import { parseTestFlowCommand, TestFlowCommandValidationError } from "../testflow/commands";
import { TestFlowRunner, type TestFlowChildExit, type TestFlowRunnerLike } from "../testflow/runner";
import { readTestAgentProcessEnvironment, TestAgentProcessEnvironmentError } from "./process-environment";
import { TestAgentClient, TESTAGENT_COMMAND_TIMEOUT_MILLISECONDS } from "./client";
import { getSlashCommandCandidate, matchSlashCommand } from "./command-input";

export interface RuntimeState { status: "submitting" | "running" | "idle" | "error"; }
export type EventSubscriber = (sessionId: string, update: (event: "session.idle" | "session.error") => void) => (() => void);
export interface PromptExecutorOptions {
  client: TestAgentClient;
  subscribe?: EventSubscriber;
  testFlowRunner?: TestFlowRunnerLike;
  readTestAgentEnvironment?: (port: number) => Promise<NodeJS.ProcessEnv>;
  onTestFlowFailure?: (context: ExecutionRunContext, exit: TestFlowChildExit) => void | Promise<void>;
}

interface TestAgentRuntimeEnvironment {
  serverUrl: string;
  environment: NodeJS.ProcessEnv;
}

export class PromptExecutors {
  private readonly states = new Map<string, RuntimeState>();
  private readonly active = new Set<string>();
  private readonly subscriptions = new Map<string, () => void>();
  private readonly commandControllers = new Map<string, AbortController>();
  private readonly testFlowRunner: TestFlowRunnerLike;
  constructor(private readonly options: PromptExecutorOptions) {
    this.testFlowRunner = options.testFlowRunner ?? new TestFlowRunner();
  }

  private getTestFlowCommand(prompt: string) {
    try { return parseTestFlowCommand(prompt); }
    catch (error) {
      if (error instanceof TestFlowCommandValidationError) {
        throw new SchedulerServiceError("validation_error", error.message);
      }
      throw error;
    }
  }

  private async resolveCommand(prompt: string, directory?: string) {
    const candidate = getSlashCommandCandidate(prompt);
    if (!candidate) return undefined;
    try { return matchSlashCommand(prompt, await this.options.client.getCommands(directory)); }
    catch { return undefined; }
  }

  private subscribe(sessionId: string, update: (event: "session.idle" | "session.error") => void): void {
    let terminal = false;
    let unsubscribe: (() => void) | undefined;
    const onTerminal = (event: "session.idle" | "session.error") => {
      if (terminal) return;
      terminal = true;
      update(event);
      this.subscriptions.delete(sessionId);
      unsubscribe?.();
    };
    unsubscribe = this.options.subscribe
      ? this.options.subscribe(sessionId, onTerminal)
      : this.options.client.subscribeEvents?.(sessionId, onTerminal);
    if (terminal) unsubscribe?.();
    else if (unsubscribe) this.subscriptions.set(sessionId, unsubscribe);
  }

  private startCommand(sessionId: string, payload: Record<string, unknown>, releaseSession = false): void {
    const controller = new AbortController();
    this.commandControllers.set(sessionId, controller);
    this.states.set(sessionId, { status: "running" });
    this.subscribe(sessionId, event => this.states.set(sessionId, { status: event === "session.idle" ? "idle" : "error" }));
    void this.options.client.request(
      `/session/${encodeURIComponent(sessionId)}/command`,
      "POST",
      payload,
      TESTAGENT_COMMAND_TIMEOUT_MILLISECONDS,
      controller.signal,
      false,
    ).then(() => {
      if (this.states.get(sessionId)?.status !== "error") this.states.set(sessionId, { status: "idle" });
    }).catch(() => {
      this.states.set(sessionId, { status: "error" });
    }).finally(() => {
      this.subscriptions.get(sessionId)?.();
      this.subscriptions.delete(sessionId);
      if (this.commandControllers.get(sessionId) === controller) this.commandControllers.delete(sessionId);
      if (releaseSession) this.active.delete(sessionId);
    });
  }

  async dispose(): Promise<void> {
    for (const controller of this.commandControllers.values()) controller.abort();
    this.commandControllers.clear();
    for (const unsubscribe of this.subscriptions.values()) {
      try { unsubscribe(); } catch { /* Continue disposing the remaining session streams. */ }
    }
    this.subscriptions.clear();
    await this.testFlowRunner.dispose();
  }

  getState(sessionId: string): RuntimeState | undefined { const state = this.states.get(sessionId); return state ? { ...state } : undefined; }

  async runNew(input: { directory: string; title?: string; agent: string; model?: string; prompt: string }, context?: ExecutionRunContext): Promise<{ session_id: string; accepted: true }> {
    if (!input.directory.startsWith("/") || input.directory.length > 1000 || input.directory.includes("\0") || !input.agent || !input.prompt) throw new SchedulerServiceError("validation_error", "新会话执行参数无效");
    const testFlowCommand = this.getTestFlowCommand(input.prompt);
    if (testFlowCommand && !context) throw new SchedulerServiceError("validation_error", "TestFlow 运行缺少任务来源信息");
    const command = testFlowCommand ? undefined : await this.resolveCommand(input.prompt, input.directory);
    const testAgentRuntime = testFlowCommand ? await this.readTestAgentRuntimeEnvironment() : undefined;
    const query = `?directory=${encodeURIComponent(input.directory)}`;
    const created = await this.options.client.request(`/session${query}`, "POST", input.title ? { title: input.title } : {});
    if (created === null || typeof created !== "object" || !("id" in created) || typeof (created as {id: unknown}).id !== "string") throw new SchedulerServiceError("service_unavailable", "TestAgent 未返回有效会话");
    const id = (created as {id: string}).id;
    const model = input.model?.split("/");
    const payload = { agent: input.agent, parts: [{ type: "text", text: input.prompt }], ...(model?.length === 2 ? { model: { providerID: model[0], modelID: model[1] } } : {}) };
    this.states.set(id, { status: "submitting" });
    try {
      if (testFlowCommand) {
        const [providerId, modelId] = model?.length === 2 ? model : ["", ""];
        await this.startTestFlow(id, input.directory, input.prompt, testFlowCommand, {
          providerId,
          modelId,
          agent: input.agent,
        }, context!, testAgentRuntime);
      } else if (command) {
        this.startCommand(id, {
          command: command.name,
          arguments: command.arguments,
          agent: input.agent,
          ...(input.model ? { model: input.model } : {}),
        });
      } else {
        await this.options.client.request(`/session/${encodeURIComponent(id)}/prompt_async`, "POST", payload);
        this.states.set(id, { status: "running" });
        this.subscribe(id, event => this.states.set(id, { status: event === "session.idle" ? "idle" : "error" }));
      }
      return { session_id: id, accepted: true };
    } catch (error) { this.states.set(id, { status: "error" }); throw error; }
  }

  async runExisting(input: { session_id: string; agent: string; prompt: string }, context?: ExecutionRunContext): Promise<{ accepted: true }> {
    const id = input.session_id;
    if (!id || !input.agent || !input.prompt) throw new SchedulerServiceError("validation_error", "已有会话执行参数无效");
    const testFlowCommand = this.getTestFlowCommand(input.prompt);
    if (testFlowCommand && !context) throw new SchedulerServiceError("validation_error", "TestFlow 运行缺少任务来源信息");
    if (this.active.has(id)) throw new SchedulerServiceError("session_busy", "目标会话正在处理中");
    this.active.add(id);
    try {
      const [sessions, currentStatus] = await Promise.all([
        this.options.client.request("/session?limit=50"),
        this.options.client.getSessionStatus(id),
      ]);
      const list = Array.isArray(sessions) ? sessions : (sessions as any)?.data;
      const target = Array.isArray(list) ? list.find(s => s && (s.id === id || s.session_id === id)) : undefined;
      if (!target) throw new SchedulerServiceError("not_found", "目标会话不存在");
      if (currentStatus !== "idle" || target.status === "busy" || target.status === "running" || this.states.get(id)?.status === "running") throw new SchedulerServiceError("session_busy", "目标会话正在处理中");
      const directory = typeof target.directory === "string" && target.directory.startsWith("/") && target.directory.length <= 1000 && !target.directory.includes("\0")
        ? target.directory
        : undefined;
      const command = testFlowCommand ? undefined : await this.resolveCommand(input.prompt, directory);
      this.states.set(id, { status: "submitting" });
      try {
        if (testFlowCommand) {
          if (!directory) throw new SchedulerServiceError("validation_error", "无法确定目标会话的工作目录");
          const sessionContext = await this.options.client.getSessionExecutionContext(id);
          const testAgentRuntime = await this.readTestAgentRuntimeEnvironment();
          await this.startTestFlow(id, directory, input.prompt, testFlowCommand, sessionContext, context!, testAgentRuntime);
        } else if (command) {
          this.startCommand(id, {
            command: command.name,
            arguments: command.arguments,
            agent: input.agent,
          }, true);
        } else {
          await this.options.client.request(`/session/${encodeURIComponent(id)}/prompt_async`, "POST", { agent: input.agent, parts: [{ type: "text", text: input.prompt }] });
          this.states.set(id, { status: "running" });
          this.subscribe(id, event => { this.states.set(id, { status: event === "session.idle" ? "idle" : "error" }); this.active.delete(id); });
        }
        return { accepted: true };
      } catch (error) { this.states.set(id, { status: "error" }); throw error; }
    } catch (error) { this.active.delete(id); throw error; }
  }

  private async startTestFlow(
    sessionId: string,
    workspace: string,
    userText: string,
    command: NonNullable<ReturnType<typeof parseTestFlowCommand>>,
    context: Pick<import("../testflow/runner").TestFlowChildInput, "providerId" | "modelId" | "agent">,
    runContext: ExecutionRunContext,
    testAgentRuntime?: TestAgentRuntimeEnvironment,
  ): Promise<void> {
    if (!workspace.startsWith("/") || workspace.includes("\0")) {
      throw new SchedulerServiceError("validation_error", "TestFlow 工作目录无效");
    }
    if (!testAgentRuntime) throw new SchedulerServiceError("service_unavailable", "TestAgent 服务环境不可用");
    this.active.add(sessionId);
    this.states.set(sessionId, { status: "running" });
    try {
      await this.testFlowRunner.start({
        command: command.name,
        stageId: command.stageId,
        args: command.args,
        sessionId,
        workspace,
        serverUrl: testAgentRuntime.serverUrl,
        userText,
        runContext,
        ...context,
      }, async (exit) => {
        const failed = exit.spawnError || exit.outputLogError || exit.exitCode !== 0 || exit.signal !== null;
        if (failed && runContext && this.options.onTestFlowFailure) {
          await Promise.resolve(this.options.onTestFlowFailure(runContext, {
            ...exit,
            ...(exit.outputLogError ? { exitCode: exit.exitCode === null || exit.exitCode === 0 ? 1 : exit.exitCode } : {}),
            ...(!exit.outputLogError && exit.spawnError ? { exitCode: null } : {}),
          })).catch(() => undefined);
        }
        this.states.set(sessionId, { status: failed ? "error" : "idle" });
        this.active.delete(sessionId);
      }, testAgentRuntime.environment);
    } catch (error) {
      this.active.delete(sessionId);
      this.states.set(sessionId, { status: "error" });
      throw error;
    }
  }

  private async readTestAgentRuntimeEnvironment(): Promise<TestAgentRuntimeEnvironment> {
    const port = await this.options.client.getServerPort();
    let testAgentEnvironment: NodeJS.ProcessEnv;
    try {
      testAgentEnvironment = await (this.options.readTestAgentEnvironment ?? readTestAgentProcessEnvironment)(port);
    } catch (error) {
      const message = error instanceof TestAgentProcessEnvironmentError
        ? error.message
        : "无法读取 TestAgent 服务进程环境";
      throw new SchedulerServiceError("service_unavailable", message, { cause: error });
    }
    return { serverUrl: `http://127.0.0.1:${port}`, environment: testAgentEnvironment };
  }
}

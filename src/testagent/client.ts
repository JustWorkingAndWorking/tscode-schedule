import { readFile } from "node:fs/promises";
import type { AgentCatalogEntry, ProviderCatalogEntry, SessionCatalogEntry, TestAgentCatalog, TestAgentCommandEntry } from "../contracts/types";

export const TESTAGENT_CONFIG_PATH = "/root/.local/share/testagent/server.json";
export const TESTAGENT_COMMAND_TIMEOUT_MILLISECONDS = 240_000;
export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;
export type TestAgentSessionStatus = "idle" | "retry" | "busy";

export interface TestAgentClientOptions {
  configPath?: string;
  username?: string;
  timeoutMilliseconds?: number;
  fetch?: FetchLike;
  readConfig?: (path: string) => Promise<string>;
}

export interface TestAgentSessionExecutionContext {
  providerId: string;
  modelId: string;
  agent?: string;
}

type Json = Record<string, unknown>;
const object = (value: unknown): value is Json => value !== null && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const rows = (value: unknown): unknown[] => Array.isArray(value) ? value : [];

export class TestAgentApiError extends Error {
  constructor(message: string, readonly status?: number) { super(message); this.name = "TestAgentApiError"; }
}

export class TestAgentClient {
  private readonly configPath: string;
  private readonly username: string;
  private readonly timeout: number;
  private readonly fetcher: FetchLike;
  private readonly readConfig: (path: string) => Promise<string>;

  constructor(options: TestAgentClientOptions = {}) {
    this.configPath = options.configPath ?? TESTAGENT_CONFIG_PATH;
    this.username = options.username ?? "opencode";
    this.timeout = options.timeoutMilliseconds ?? 10_000;
    this.fetcher = options.fetch ?? fetch;
    this.readConfig = options.readConfig ?? (path => readFile(path, "utf8"));
  }

  async request(path: string, method = "GET", body?: unknown, timeoutMilliseconds = this.timeout, signal?: AbortSignal, parseResponse = true): Promise<unknown> {
    const verb = method.toUpperCase();
    if (!isAllowedRequest(path, verb)) throw new TestAgentApiError("不支持的 TestAgent API 路径或 HTTP 方法");
    if (!Number.isSafeInteger(timeoutMilliseconds) || timeoutMilliseconds <= 0) throw new TestAgentApiError("TestAgent 请求超时配置无效");
    const config = await this.readServerConfig();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMilliseconds);
    const abortRequest = () => controller.abort();
    if (signal?.aborted) controller.abort();
    else signal?.addEventListener("abort", abortRequest, { once: true });
    try {
      const authorization = `Basic ${Buffer.from(`${this.username}:${config.password}`, "utf8").toString("base64")}`;
      const response = await this.fetcher(`http://127.0.0.1:${config.port}${path}`, {
        method: verb, headers: { Authorization: authorization, Accept: "application/json", ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: controller.signal,
      });
      if (response.status === 204 && verb === "POST") return { accepted: true };
      if (!response.ok) throw new TestAgentApiError(`TestAgent 请求失败（HTTP ${response.status}）`, response.status);
      if (response.status === 204) return null;
      if (!parseResponse) {
        await response.body?.cancel().catch(() => undefined);
        return null;
      }
      try { return await response.json(); } catch { throw new TestAgentApiError("TestAgent 响应格式无效"); }
    } catch (error) {
      if (error instanceof TestAgentApiError) throw error;
      if (signal?.aborted) throw new TestAgentApiError("TestAgent 请求已取消");
      throw new TestAgentApiError(error instanceof Error && error.name === "AbortError" ? "TestAgent 请求超时" : "TestAgent 请求失败");
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abortRequest);
    }
  }

  async getServerUrl(): Promise<string> {
    return `http://127.0.0.1:${await this.getServerPort()}`;
  }

  async getServerPort(): Promise<number> {
    let config: unknown;
    try { config = JSON.parse(await this.readConfig(this.configPath)); }
    catch { throw new TestAgentApiError("TestAgent 服务配置无效"); }
    if (!object(config) || !Number.isInteger(config.port) || Number(config.port) < 1 || Number(config.port) > 65535) {
      throw new TestAgentApiError("TestAgent 服务配置无效");
    }
    return Number(config.port);
  }

  private async readServerConfig(): Promise<{ port: number; password: string }> {
    let config: unknown;
    try { config = JSON.parse(await this.readConfig(this.configPath)); }
    catch { throw new TestAgentApiError("TestAgent 服务配置无效"); }
    if (!object(config) || !Number.isInteger(config.port) || Number(config.port) < 1 || Number(config.port) > 65535 || !text(config.password)) {
      throw new TestAgentApiError("TestAgent 服务配置无效");
    }
    return { port: Number(config.port), password: config.password };
  }

  async getCatalog(): Promise<TestAgentCatalog> {
    const [agentsRaw, providersRaw, configRaw, sessionsRaw] = await Promise.all([
      this.request("/agent"), this.request("/provider"), this.request("/config/providers"), this.request("/session?limit=50"),
    ]);
    const agentList = Array.isArray(agentsRaw) ? agentsRaw : object(agentsRaw) ? rows(agentsRaw.data) : [];
    const agents: AgentCatalogEntry[] = agentList.filter((a): a is Json => object(a) && text(a.name) && (a.hidden === undefined || a.hidden === null || typeof a.hidden === "boolean"))
      .filter(a => a.hidden !== true && a.mode === "primary").map(a => ({ name: a.name as string, mode: "primary", hidden: false }));
    const allProviders = object(providersRaw) ? providerRows(providersRaw.all) : [];
    const providerById = new Map(allProviders.filter((provider) => text(provider.id)).map((provider) => [provider.id as string, provider]));
    const connected = object(providersRaw) ? providersRaw.connected : undefined;
    const connectedProviders = connected === undefined
      ? allProviders.filter((provider) => provider.connected === true)
      : connectedRows(connected, providerById);
    const configProviders = Array.isArray(configRaw) ? configRaw : object(configRaw) ? configRaw.providers : undefined;
    if (!Array.isArray(configProviders) && !object(configProviders)) {
      throw new TestAgentApiError("TestAgent provider 配置响应格式无效");
    }
    const disabledProviders = new Set(providerRows(configProviders)
      .filter((provider) => provider.disabled === true || provider.enabled === false)
      .map((provider) => provider.id)
      .filter(text));
    const providers: ProviderCatalogEntry[] = connectedProviders
      .filter((provider) => provider.connected !== false && text(provider.id) && text(provider.name) && !disabledProviders.has(provider.id))
      .map((provider) => ({
        id: provider.id as string,
        name: provider.name as string,
        connected: true,
        models: normalizeModels(provider.models),
      }));
    const sessionList = Array.isArray(sessionsRaw) ? sessionsRaw : object(sessionsRaw) ? rows(sessionsRaw.data) : [];
    const sessions: SessionCatalogEntry[] = sessionList.filter((s): s is Json => object(s) && text(s.id ?? s.session_id))
      .map(s => ({ session_id: (s.id ?? s.session_id) as string, ...(text(s.title) ? { title: s.title } : {}), ...(text(s.directory) ? { directory: s.directory } : {}), ...(text(s.status) ? { status: s.status } : {}) }));
    return { agents, providers, sessions };
  }

  async getCommands(directory?: string): Promise<TestAgentCommandEntry[]> {
    const path = directory === undefined ? "/command" : `/command?directory=${encodeURIComponent(directory)}`;
    const raw = await this.request(path);
    const list = Array.isArray(raw) ? raw : object(raw) && Array.isArray(raw.data) ? raw.data : undefined;
    if (!list) throw new TestAgentApiError("TestAgent command 响应格式无效");
    return list.filter((command): command is Json => object(command) && text(command.name))
      .map((command) => ({ name: command.name as string, ...(text(command.description) ? { description: command.description } : {}) }));
  }

  async getSessionStatus(sessionId: string): Promise<TestAgentSessionStatus> {
    const statuses = await this.request("/session/status");
    if (!object(statuses)) throw new TestAgentApiError("TestAgent session status 响应格式无效");
    const status = statuses[sessionId];
    if (status === undefined) return "idle";
    if (!object(status) || !["idle", "retry", "busy"].includes(String(status.type))) {
      throw new TestAgentApiError("TestAgent session status 响应格式无效");
    }
    return status.type as TestAgentSessionStatus;
  }

  async getSessionExecutionContext(sessionId: string): Promise<TestAgentSessionExecutionContext> {
    if (!/^[A-Za-z0-9_-]{1,200}$/.test(sessionId)) throw new TestAgentApiError("TestAgent session ID 无效");
    const raw = await this.request(`/session/${encodeURIComponent(sessionId)}/message?limit=20`);
    const messages = Array.isArray(raw) ? raw : object(raw) && Array.isArray(raw.data) ? raw.data : undefined;
    if (!messages) throw new TestAgentApiError("TestAgent session message 响应格式无效");
    const assistant = messages.find((message) => object(message) && object(message.info) && message.info.role === "assistant");
    if (!object(assistant) || !object(assistant.info)) return { providerId: "", modelId: "" };
    const info = assistant.info;
    const modelAvailable = text(info.providerID) && text(info.modelID);
    return {
      providerId: modelAvailable ? info.providerID as string : "",
      modelId: modelAvailable ? info.modelID as string : "",
      ...(text(info.agent) ? { agent: info.agent } : {}),
    };
  }

  subscribeEvents(sessionId: string, update: (event: "session.idle" | "session.error") => void): () => void {
    const controller = new AbortController();
    let disposed = false;
    let terminal = false;
    const timer = setTimeout(() => controller.abort(), this.timeout);
    const failMonitor = () => {
      if (disposed || terminal) return;
      terminal = true;
      update("session.error");
    };
    void (async () => {
      try {
        const config = await this.readServerConfig();
        const authorization = `Basic ${Buffer.from(`${this.username}:${config.password}`, "utf8").toString("base64")}`;
        const response = await this.fetcher(`http://127.0.0.1:${config.port}/global/event`, {
          headers: { Authorization: authorization, Accept: "text/event-stream" }, signal: controller.signal,
        });
        clearTimeout(timer);
        if (!response.ok || !response.body) {
          failMonitor();
          return;
        }
        const contentType = response.headers.get("content-type");
        if (contentType && !contentType.toLowerCase().includes("text/event-stream")) {
          failMonitor();
          return;
        }
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let pending = "";
        while (!disposed) {
          const { value, done } = await reader.read();
          if (done) break;
          pending += decoder.decode(value, { stream: true });
          const blocks = pending.split(/\r?\n\r?\n/);
          pending = blocks.pop() ?? "";
          for (const block of blocks) {
            let eventName = "";
            let data = "";
            for (const line of block.split(/\r?\n/)) {
              if (line.startsWith("event:")) eventName = line.slice(6).trim();
              if (line.startsWith("data:")) data += line.slice(5).trim();
            }
            if (eventName !== "message" && eventName !== "") continue;
            try {
              const envelope: unknown = JSON.parse(data);
              if (!object(envelope)) continue;
              const payload = object(envelope.payload) ? envelope.payload : envelope;
              const properties = object(payload.properties) ? payload.properties : payload;
              const id = properties.sessionID ?? properties.session_id ?? properties.id;
              const type = payload.type ?? envelope.type;
              if (id === sessionId && (type === "session.idle" || type === "session.error")) {
                terminal = true;
                update(type);
                await reader.cancel().catch(() => undefined);
                return;
              }
            } catch { /* 忽略不完整或无关的事件数据 */ }
          }
        }
        failMonitor();
      } catch {
        failMonitor();
      }
      finally { clearTimeout(timer); }
    })();
    return () => { disposed = true; controller.abort(); };
  }
}

function isAllowedRequest(path: string, method: string): boolean {
  if (["/agent", "/provider", "/config/providers", "/session?limit=50", "/session/status"].includes(path)) {
    return method === "GET";
  }
  if (path === "/command") return method === "GET";
  if (/^\/session\/[A-Za-z0-9_-]{1,200}\/message(?:\?limit=20)?$/.test(path)) return method === "GET";
  if (path.startsWith("/command?")) {
    const query = new URLSearchParams(path.slice(path.indexOf("?") + 1));
    const keys = [...query.keys()];
    const directory = query.get("directory");
    return method === "GET" && keys.length === 1 && keys[0] === "directory" &&
      (directory?.startsWith("/") ?? false) && !directory?.includes("\0");
  }
  if (path.startsWith("/session?")) {
    const query = new URLSearchParams(path.slice(path.indexOf("?") + 1));
    const keys = [...query.keys()];
    const directory = query.get("directory");
    return method === "POST" && keys.length === 1 && keys[0] === "directory" &&
      (directory?.startsWith("/") ?? false) && !directory?.includes("\0");
  }
  return method === "POST" && /^\/session\/[^/]+\/(?:prompt_async|command)$/.test(path);
}

function providerRows(value: unknown): Json[] {
  if (Array.isArray(value)) return value.filter(object);
  if (!object(value)) return [];
  return Object.entries(value).flatMap(([id, provider]) =>
    object(provider) ? [{ ...provider, id: text(provider.id) ? provider.id : id }] : [],
  );
}

function connectedRows(value: unknown, all: Map<string, Json>): Json[] {
  if (Array.isArray(value)) {
    return value.flatMap((entry): Json[] => {
      if (typeof entry === "string") {
        const provider = all.get(entry);
        return provider ? [{ ...provider, connected: true }] : [];
      }
      if (!object(entry)) return [];
      const id = text(entry.id) ? entry.id : undefined;
      const base = id ? all.get(id) : undefined;
      return [{ ...(base ?? {}), ...entry, ...(id ? { id } : {}), connected: entry.connected !== false }];
    });
  }
  if (object(value)) {
    return Object.entries(value).flatMap(([id, state]) => {
      if (state === false || state === null) return [];
      const base = all.get(id);
      if (object(state)) return [{ ...(base ?? {}), ...state, id, connected: state.connected !== false }];
      return base ? [{ ...base, connected: true }] : [];
    });
  }
  return [];
}

function normalizeModels(value: unknown): ProviderCatalogEntry["models"] {
  const models: [string, unknown][] = Array.isArray(value)
    ? value.filter(object).map((model) => [text(model.id) ? model.id : "", model])
    : object(value) ? Object.entries(value) : [];
  return models
    .filter(([id, model]) => text(id) && object(model) && model.status !== "disabled")
    .map(([id, model]) => ({
      id,
      name: text((model as Json).name) ? (model as Json).name as string : id,
      ...(text((model as Json).status) ? { status: (model as Json).status as string } : {}),
      ...((model as Json).is_default === true ? { is_default: true } : {}),
    }));
}

import { constants } from "node:fs";
import { chmod, lstat, mkdir, unlink } from "node:fs/promises";
import * as net from "node:net";
import * as path from "node:path";
import type {
  DispatchRequest,
  HealthResponse,
  JobId,
  SchedulerRequest,
  TriggerId,
} from "../contracts/types";
import { SchedulerRepository } from "../storage/scheduler-repository";
import {
  MAX_UDS_LINE_BYTES,
  MAX_UDS_PENDING_REQUESTS,
  parseUdsRequestLine,
  requiresSerializedExecution,
  schedulerErrorResponse,
  serializeUdsResponse,
  UdsProtocolError,
  type SchedulerUdsResponse,
} from "./protocol";

export const DEFAULT_SCHEDULER_SOCKET_PATH = "/run/tscode-schedule/scheduler.sock";
const SOCKET_DIRECTORY_MODE = 0o700;
const SOCKET_FILE_MODE = 0o600;

export class SchedulerUdsServerError extends Error {
  constructor(readonly code: "conflict" | "io_error", message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "SchedulerUdsServerError";
  }
}

export interface SchedulerUdsHandlers {
  health(): HealthResponse | Promise<HealthResponse>;
  getCatalog?(): unknown | Promise<unknown>;
  getCommands?(directory?: string): unknown | Promise<unknown>;
  runJob?(jobId: JobId): unknown | Promise<unknown>;
  dispatch?(request: DispatchRequest): unknown | Promise<unknown>;
  getHistory?(jobId: JobId, page?: number): unknown | Promise<unknown>;
}

export class SchedulerUdsServer {
  private server: net.Server | undefined;
  private socketIdentity: { dev: number; ino: number } | undefined;
  private readonly connections = new Set<net.Socket>();
  private mutationQueue: Promise<void> = Promise.resolve();

  constructor(
    private readonly repository: SchedulerRepository,
    private readonly handlers: SchedulerUdsHandlers,
    readonly socketPath = DEFAULT_SCHEDULER_SOCKET_PATH,
  ) {}

  async start(): Promise<void> {
    if (this.server) return;
    if (!isWindowsPipe(this.socketPath)) await this.ensureSocketDirectory();

    const server = net.createServer({ allowHalfOpen: true }, (socket) => this.handleConnection(socket));
    this.server = server;
    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (error: NodeJS.ErrnoException) => reject(error);
        server.once("error", onError);
        server.listen(this.socketPath, () => {
          server.removeListener("error", onError);
          server.on("error", () => process.emitWarning("UDS listener 运行期间发生错误"));
          resolve();
        });
      });

      if (!isWindowsPipe(this.socketPath)) {
        await chmod(this.socketPath, SOCKET_FILE_MODE);
        const socketStat = await lstat(this.socketPath);
        if (!socketStat.isSocket()) throw new Error("UDS 路径不是 socket");
        this.socketIdentity = { dev: socketStat.dev, ino: socketStat.ino };
      }
    } catch (error) {
      this.server = undefined;
      await closeServer(server).catch(() => undefined);
      if (isNodeError(error) && error.code === "EADDRINUSE") {
        throw new SchedulerUdsServerError("conflict", "UDS 路径已被占用；不会自动删除", { cause: error });
      }
      throw new SchedulerUdsServerError("io_error", "无法创建或保护 UDS listener", { cause: error });
    }
  }

  async close(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    if (!server) return;
    for (const socket of this.connections) socket.destroy();
    await closeServer(server);

    if (isWindowsPipe(this.socketPath) || !this.socketIdentity) return;
    try {
      const current = await lstat(this.socketPath);
      if (
        current.isSocket() &&
        current.dev === this.socketIdentity.dev &&
        current.ino === this.socketIdentity.ino
      ) {
        await unlink(this.socketPath);
      }
    } catch (error) {
      if (!isNodeError(error) || error.code !== "ENOENT") {
        throw new SchedulerUdsServerError("io_error", "无法清理本服务创建的 UDS socket", { cause: error });
      }
    } finally {
      this.socketIdentity = undefined;
    }
  }

  private async ensureSocketDirectory(): Promise<void> {
    const directory = path.dirname(this.socketPath);
    try {
      await mkdir(directory, { recursive: true, mode: SOCKET_DIRECTORY_MODE });
      const directoryStat = await lstat(directory);
      if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) {
        throw new Error("UDS 目录不是普通目录");
      }
      if (process.platform !== "win32") await chmod(directory, SOCKET_DIRECTORY_MODE);
    } catch (error) {
      throw new SchedulerUdsServerError("io_error", "无法创建或保护 UDS 目录", { cause: error });
    }
  }

  private handleConnection(socket: net.Socket): void {
    this.connections.add(socket);
    socket.once("close", () => this.connections.delete(socket));
    socket.setEncoding("utf8");
    let buffer = "";
    let queuedRequests = 0;
    let ended = false;
    let queue = Promise.resolve();

    const rejectAndClose = (error: UdsProtocolError) => {
      if (ended || socket.destroyed) return;
      ended = true;
      const response = serializeUdsResponse({ ok: false, error: schedulerErrorResponse(error) });
      queue = queue.then(() => new Promise<void>((resolve) => {
        if (socket.destroyed) return resolve();
        socket.end(response, resolve);
      }));
    };

    const enqueueLine = (line: string) => {
      queuedRequests += 1;
      if (queuedRequests > MAX_UDS_PENDING_REQUESTS) {
        rejectAndClose(new UdsProtocolError("line_too_large", "UDS 连接的待处理请求过多"));
        return;
      }
      queue = queue.then(async () => {
        let response: SchedulerUdsResponse;
        try {
          const request = parseUdsRequestLine(line);
          response = { ok: true, data: await this.executeRequest(request) ?? null };
        } catch (error) {
          response = { ok: false, error: schedulerErrorResponse(error) };
        }
        queuedRequests -= 1;
        if (!socket.destroyed) socket.write(serializeUdsResponse(response));
      });
    };

    socket.on("data", (chunk: string) => {
      if (ended) return;
      buffer += chunk;
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        let line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (line.endsWith("\r")) line = line.slice(0, -1);
        if (Buffer.byteLength(line, "utf8") > MAX_UDS_LINE_BYTES) {
          rejectAndClose(new UdsProtocolError("line_too_large", "UDS 请求超过最大行长度"));
          return;
        }
        enqueueLine(line);
        if (ended) return;
        newline = buffer.indexOf("\n");
      }
      if (Buffer.byteLength(buffer, "utf8") > MAX_UDS_LINE_BYTES) {
        rejectAndClose(new UdsProtocolError("line_too_large", "UDS 请求超过最大行长度"));
      }
    });

    socket.on("end", () => {
      if (ended) return;
      if (buffer.length > 0) {
        rejectAndClose(new UdsProtocolError("invalid_json", "UDS 请求行必须以换行结束"));
        return;
      }
      ended = true;
      queue = queue.then(() => new Promise<void>((resolve) => {
        if (socket.destroyed) return resolve();
        socket.end(resolve);
      }));
    });
    socket.on("error", () => undefined);
  }

  private executeRequest(request: SchedulerRequest): Promise<unknown> {
    if (!requiresSerializedExecution(request.action)) return Promise.resolve(this.handleRequest(request));
    const operation = this.mutationQueue.then(() => this.handleRequest(request));
    this.mutationQueue = operation.then(() => undefined, () => undefined);
    return operation;
  }

  private async handleRequest(request: SchedulerRequest): Promise<unknown> {
    switch (request.action) {
      case "health":
        return this.handlers.health();
      case "get_catalog":
        if (!this.handlers.getCatalog) throw new ServiceUnavailableError("TestAgent catalog 尚未就绪");
        return this.handlers.getCatalog();
      case "get_commands":
        if (!this.handlers.getCommands) throw new ServiceUnavailableError("TestAgent command catalog 尚未就绪");
        return this.handlers.getCommands(request.directory);
      case "list_jobs":
        return this.repository.listJobs();
      case "get_history":
        if (!this.handlers.getHistory) throw new ServiceUnavailableError("历史日志服务尚未就绪");
        return this.handlers.getHistory(request.job_id, request.page);
      case "create_job":
        return this.repository.createJob(request.job);
      case "save_job":
        return this.repository.saveJob(request.job_id, request.job);
      case "update_job":
        return this.repository.updateJob(request.job_id, request.changes);
      case "delete_job":
        return this.repository.deleteJob(request.job_id);
      case "add_trigger":
        return this.repository.addTrigger(request.job_id, request.trigger);
      case "update_trigger":
        return this.repository.updateTrigger(request.job_id, request.trigger_id, request.trigger);
      case "delete_trigger":
        return this.repository.deleteTrigger(request.job_id, request.trigger_id);
      case "set_job_enabled":
        return this.repository.setJobEnabled(request.job_id, request.enabled);
      case "run_job":
        await this.repository.getJob(request.job_id);
        if (!this.handlers.runJob) throw new ServiceUnavailableError("任务执行器尚未就绪");
        return this.handlers.runJob(request.job_id);
      case "dispatch":
        const job = await this.repository.getJob(request.job_id);
        if (!job.triggers.some((trigger) => trigger.id === request.trigger_id)) {
          throw new ServiceUnavailableError("任务中不存在指定 trigger");
        }
        if (!this.handlers.dispatch) throw new ServiceUnavailableError("dispatch 服务尚未就绪");
        return this.handlers.dispatch(request);
    }
  }
}

class ServiceUnavailableError extends Error {
  readonly code = "service_unavailable" as const;

  constructor(message: string) {
    super(message);
    this.name = "ServiceUnavailableError";
  }
}

function isWindowsPipe(socketPath: string): boolean {
  return process.platform === "win32" && socketPath.startsWith("\\\\.\\pipe\\");
}

function closeServer(server: net.Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

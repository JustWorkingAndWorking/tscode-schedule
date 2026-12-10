import * as net from "node:net";
import type { SchedulerError, SchedulerRequest } from "../contracts/types";
import { MAX_UDS_LINE_BYTES } from "./protocol";

export const SCHEDULER_REQUEST_TIMEOUT_MILLISECONDS = 5_000;
export const SCHEDULER_SERIALIZED_REQUEST_TIMEOUT_MILLISECONDS = 30_000;

export class SchedulerUdsRemoteError extends Error {
  constructor(readonly code: SchedulerError["code"], message: string) {
    super(message);
    this.name = "SchedulerUdsRemoteError";
  }
}

export class SchedulerUdsClientError extends Error {
  constructor(readonly code: "timeout" | "connection" | "protocol", message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "SchedulerUdsClientError";
  }
}

export async function requestSchedulerUds(
  socketPath: string,
  request: SchedulerRequest,
  timeoutMilliseconds = SCHEDULER_REQUEST_TIMEOUT_MILLISECONDS,
): Promise<unknown> {
  if (!Number.isSafeInteger(timeoutMilliseconds) || timeoutMilliseconds <= 0) {
    throw new SchedulerUdsClientError("timeout", "UDS 超时必须是正整数");
  }
  const line = `${JSON.stringify(request)}\n`;
  if (Buffer.byteLength(line, "utf8") > MAX_UDS_LINE_BYTES) {
    throw new SchedulerUdsClientError("protocol", "UDS 请求超过最大行长度");
  }

  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    socket.setEncoding("utf8");
    let responseBuffer = "";
    let settled = false;
    const timer = setTimeout(() => {
      fail(new SchedulerUdsClientError("timeout", "UDS 请求超时"));
      socket.destroy();
    }, timeoutMilliseconds);

    const finish = (callback: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      callback();
      socket.destroy();
    };

    const fail = (error: Error) => finish(() => reject(error));

    socket.once("connect", () => socket.write(line));
    socket.on("data", (chunk: string) => {
      responseBuffer += chunk;
      const newline = responseBuffer.indexOf("\n");
      if (newline < 0) {
        if (Buffer.byteLength(responseBuffer, "utf8") > MAX_UDS_LINE_BYTES) {
          fail(new SchedulerUdsClientError("protocol", "UDS 响应超过最大行长度"));
        }
        return;
      }

      const responseLine = responseBuffer.slice(0, newline);
      if (Buffer.byteLength(responseLine, "utf8") > MAX_UDS_LINE_BYTES) {
        fail(new SchedulerUdsClientError("protocol", "UDS 响应超过最大行长度"));
        return;
      }
      try {
        const response = JSON.parse(responseLine) as unknown;
        if (!isRecord(response) || typeof response.ok !== "boolean") {
          throw new SchedulerUdsClientError("protocol", "UDS 响应格式无效");
        }
        if (!response.ok) {
          if (!isRecord(response.error) || typeof response.error.code !== "string" || typeof response.error.message !== "string") {
            throw new SchedulerUdsClientError("protocol", "UDS 错误响应格式无效");
          }
          throw new SchedulerUdsRemoteError(response.error.code as SchedulerError["code"], response.error.message);
        }
        if (!Object.hasOwn(response, "data")) throw new SchedulerUdsClientError("protocol", "UDS 响应缺少 data");
        finish(() => resolve(response.data));
      } catch (error) {
        fail(error instanceof Error ? error : new SchedulerUdsClientError("protocol", "UDS 响应解析失败"));
      }
    });

    socket.once("error", (error) => {
      fail(new SchedulerUdsClientError("connection", "无法连接 SchedulerService UDS", { cause: error }));
    });
    socket.once("end", () => {
      if (!settled) fail(new SchedulerUdsClientError("protocol", "UDS 在返回完整响应前关闭连接"));
    });
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

import { readdir, readFile, readlink } from "node:fs/promises";
import * as path from "node:path";

const LISTEN_STATE = "0A";
const ENVIRONMENT_KEYS = [
  "OPENCODE_SERVER_PASSWORD",
  "OPENCODE_SERVER_USERNAME",
  "TESTAGENT_CLOUD_GITEE_BRANCH",
] as const;

export class TestAgentProcessEnvironmentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TestAgentProcessEnvironmentError";
  }
}

export interface TestAgentProcessEnvironmentDependencies {
  platform?: string;
  procRoot?: string;
  readdir?: (directory: string) => Promise<string[]>;
  readFile?: (filePath: string, encoding?: BufferEncoding) => Promise<Buffer | string>;
  readlink?: (filePath: string) => Promise<string>;
}

export async function readTestAgentProcessEnvironment(
  port: number,
  dependencies: TestAgentProcessEnvironmentDependencies = {},
): Promise<NodeJS.ProcessEnv> {
  if ((dependencies.platform ?? process.platform) !== "linux") {
    throw new TestAgentProcessEnvironmentError("读取 TestAgent 服务进程环境仅支持 Linux");
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new TestAgentProcessEnvironmentError("TestAgent 服务端口无效");
  }

  const procRoot = dependencies.procRoot ?? "/proc";
  const fsReaddir = dependencies.readdir ?? readdir;
  const fsReadFile = dependencies.readFile ?? readFile;
  const fsReadlink = dependencies.readlink ?? readlink;
  const socketInodes = await getListeningSocketInodes(port, procRoot, fsReadFile);
  if (socketInodes.size === 0) {
    throw new TestAgentProcessEnvironmentError("无法定位 TestAgent 服务监听进程");
  }

  let processIds: string[];
  try { processIds = await fsReaddir(procRoot); }
  catch { throw new TestAgentProcessEnvironmentError("无法检查 TestAgent 服务进程"); }

  const owners = new Set<string>();
  for (const processId of processIds) {
    if (!/^\d+$/.test(processId)) continue;
    const descriptorsPath = path.posix.join(procRoot, processId, "fd");
    let descriptors: string[];
    try { descriptors = await fsReaddir(descriptorsPath); }
    catch { continue; }
    for (const descriptor of descriptors) {
      let target: string;
      try { target = await fsReadlink(path.posix.join(descriptorsPath, descriptor)); }
      catch { continue; }
      const match = /^socket:\[(\d+)\]$/.exec(target);
      if (match && socketInodes.has(match[1])) owners.add(processId);
    }
  }

  if (owners.size === 0) throw new TestAgentProcessEnvironmentError("无法确认 TestAgent 服务监听进程身份");

  const environments: NodeJS.ProcessEnv[] = [];
  for (const processId of owners) {
    let raw: Buffer | string;
    try { raw = await fsReadFile(path.posix.join(procRoot, processId, "environ")); }
    catch { throw new TestAgentProcessEnvironmentError("无法读取 TestAgent 服务进程环境"); }
    const projected = projectEnvironment(raw);
    if (!projected.OPENCODE_SERVER_PASSWORD) {
      throw new TestAgentProcessEnvironmentError("TestAgent 服务进程未提供密码环境变量");
    }
    environments.push(projected);
  }

  const first = environments[0];
  if (environments.some((environment) => !sameEnvironment(first, environment))) {
    throw new TestAgentProcessEnvironmentError("TestAgent 服务监听进程的环境不唯一");
  }
  return first;
}

async function getListeningSocketInodes(
  port: number,
  procRoot: string,
  fsReadFile: NonNullable<TestAgentProcessEnvironmentDependencies["readFile"]>,
): Promise<Set<string>> {
  const inodes = new Set<string>();
  const tcpFiles = [path.posix.join(procRoot, "net/tcp"), path.posix.join(procRoot, "net/tcp6")];
  for (const tcpFile of tcpFiles) {
    let raw: Buffer | string;
    try { raw = await fsReadFile(tcpFile, "utf8"); }
    catch (error) {
      if (isNodeError(error) && error.code === "ENOENT" && tcpFile.endsWith("tcp6")) continue;
      throw new TestAgentProcessEnvironmentError("无法检查 TestAgent 服务监听端口");
    }
    const contents = typeof raw === "string" ? raw : raw.toString("utf8");
    // Linux proc tables mark LISTEN as 0A; the socket inode is field 10.
    for (const line of contents.split(/\r?\n/u).slice(1)) {
      const fields = line.trim().split(/\s+/u);
      if (fields.length < 10 || fields[3] !== LISTEN_STATE || !/^\d+$/.test(fields[9])) continue;
      const portField = fields[1].split(":").at(-1);
      if (portField && Number.parseInt(portField, 16) === port) inodes.add(fields[9]);
    }
  }
  return inodes;
}

function projectEnvironment(raw: Buffer | string): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {};
  const wanted = new Set<string>(ENVIRONMENT_KEYS);
  const contents = typeof raw === "string" ? raw : raw.toString("utf8");
  for (const entry of contents.split("\0")) {
    const separator = entry.indexOf("=");
    if (separator < 1) continue;
    const name = entry.slice(0, separator);
    if (!wanted.has(name)) continue;
    const value = entry.slice(separator + 1);
    if (Object.hasOwn(environment, name) && environment[name] !== value) {
      throw new TestAgentProcessEnvironmentError("TestAgent 服务进程环境中的认证变量不唯一");
    }
    environment[name] = value;
  }
  return environment;
}

function sameEnvironment(left: NodeJS.ProcessEnv, right: NodeJS.ProcessEnv): boolean {
  return ENVIRONMENT_KEYS.every((key) => left[key] === right[key]);
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

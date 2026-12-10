import { access, constants, realpath, stat } from "node:fs/promises";
import { execFile } from "node:child_process";
import * as path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
export const TESTFLOW_HELP_TIMEOUT_MILLISECONDS = 5_000;

export interface TestFlowInstallation {
  binaryPath: string;
  resourcesPath: string;
}

export type TestFlowCheckState = "ok" | "missing" | "unreadable" | "not_applicable";

export interface TestFlowCheckResult {
  state: TestFlowCheckState;
  message: string;
}

export class TestFlowInstallationError extends Error {
  constructor(readonly code: "binary_missing" | "resources_missing", message: string) {
    super(message);
    this.name = "TestFlowInstallationError";
  }
}

export interface TestFlowInstallationDependencies {
  platform?: string;
  pathValue?: string;
  cwd?: string;
  access?: (path: string, mode?: number) => Promise<void>;
  realpath?: (path: string) => Promise<string>;
  stat?: (path: string) => Promise<{ isDirectory(): boolean }>;
}

export interface TestFlowPreflightDependencies extends TestFlowInstallationDependencies {
  execHelp?: (binaryPath: string) => Promise<{ stdout: string; stderr: string }>;
}

export async function resolveTestFlowInstallation(
  dependencies: TestFlowInstallationDependencies = {},
): Promise<TestFlowInstallation> {
  const platform = dependencies.platform ?? process.platform;
  const pathValue = dependencies.pathValue ?? process.env.PATH ?? "";
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  const delimiter = platform === "win32" ? ";" : ":";
  const binaryName = platform === "win32" ? "testflow.exe" : "testflow";
  const fsAccess = dependencies.access ?? access;
  const fsRealpath = dependencies.realpath ?? realpath;
  const fsStat = dependencies.stat ?? stat;
  let missingResources = false;

  for (const entry of pathValue.split(delimiter)) {
    const candidate = pathApi.resolve(entry || dependencies.cwd || process.cwd(), binaryName);
    try {
      await fsAccess(candidate, constants.X_OK);
      const binaryPath = await fsRealpath(candidate);
      await fsAccess(binaryPath, constants.X_OK);
      const resourcesPath = pathApi.join(pathApi.dirname(binaryPath), "testflow-res");
      let resourcesExist = false;
      try { resourcesExist = (await fsStat(resourcesPath)).isDirectory(); } catch { /* 尝试 PATH 中其他安装位置 */ }
      if (!resourcesExist) {
        missingResources = true;
        continue;
      }
      return { binaryPath, resourcesPath };
    } catch (error) {
      if (!isNodeError(error) || error.code !== "ENOENT") continue;
    }
  }

  if (missingResources) throw new TestFlowInstallationError("resources_missing", "TestFlow 资源目录 testflow-res 缺失");
  throw new TestFlowInstallationError("binary_missing", "当前 PATH 中未找到可执行的 TestFlow CLI");
}

export async function checkTestFlowAvailability(
  dependencies: TestFlowPreflightDependencies = {},
): Promise<TestFlowCheckResult> {
  if ((dependencies.platform ?? process.platform) !== "linux") {
    return { state: "not_applicable", message: "TestFlow 运行依赖仅适用于 Linux 平台" };
  }

  let installation: TestFlowInstallation;
  try {
    installation = await resolveTestFlowInstallation(dependencies);
  } catch (error) {
    const message = error instanceof TestFlowInstallationError ? error.message : "无法检查 TestFlow 安装";
    return { state: "missing", message };
  }

  try {
    const help = await (dependencies.execHelp ?? defaultExecHelp)(installation.binaryPath);
    if (!`${help.stdout}\n${help.stderr}`.includes("--unattended")) {
      return { state: "missing", message: "TestFlow CLI 不支持 --unattended" };
    }
  } catch {
    return { state: "unreadable", message: "无法检查 TestFlow run --help" };
  }

  return { state: "ok", message: "TestFlow CLI、资源目录和无人值守参数可用" };
}

async function defaultExecHelp(binaryPath: string): Promise<{ stdout: string; stderr: string }> {
  return await execFileAsync(binaryPath, ["run", "--help"], {
    timeout: TESTFLOW_HELP_TIMEOUT_MILLISECONDS,
    maxBuffer: 64 * 1024,
    windowsHide: true,
  });
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

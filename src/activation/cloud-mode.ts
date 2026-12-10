import { lstat } from "node:fs/promises";

export const CLOUD_MODE_ENVIRONMENT_VARIABLE = "TESTAGENT_CLOUD_MODE";
export const CLOUD_MODE_MARKER_PATH = "/etc/tscode-cloud-mode";

const TRUTHY_VALUES = new Set(["1", "01", "true", "yes", "on"]);

export async function isCloudMode(
  environment: Record<string, string | undefined> = process.env,
  markerPath = CLOUD_MODE_MARKER_PATH,
): Promise<boolean> {
  const value = environment[CLOUD_MODE_ENVIRONMENT_VARIABLE];
  if (value !== undefined && TRUTHY_VALUES.has(value.trim().toLowerCase())) return true;

  try {
    const marker = await lstat(markerPath);
    return marker.isFile() && !marker.isSymbolicLink();
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") return false;
    throw new Error("无法检查 TestAgent Cloud 环境文件", { cause: error });
  }
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

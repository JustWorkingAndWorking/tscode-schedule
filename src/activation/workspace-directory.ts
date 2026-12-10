import * as path from "node:path";

const DEFAULT_WORKSPACE_DIRECTORY = "/app";

export function getDefaultWorkspaceDirectory(repository: string | undefined): string {
  const value = repository?.trim();
  if (!value || value.startsWith("/") || value.includes("\0") || value.split("/").includes("..")) {
    return DEFAULT_WORKSPACE_DIRECTORY;
  }
  const directory = path.posix.normalize(path.posix.join(DEFAULT_WORKSPACE_DIRECTORY, value));
  return directory.startsWith(`${DEFAULT_WORKSPACE_DIRECTORY}/`) ? directory : DEFAULT_WORKSPACE_DIRECTORY;
}

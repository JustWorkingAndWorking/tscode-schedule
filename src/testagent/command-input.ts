import type { TestAgentCommandEntry } from "../contracts/types";

export interface ParsedSlashCommand {
  name: string;
  arguments: string;
}

export function getSlashCommandCandidate(input: string): string | undefined {
  if (!input.startsWith("/")) return undefined;
  return /^\/([^\s]*)/u.exec(input)?.[1] ?? "";
}

export function matchSlashCommand(
  input: string,
  commands: readonly TestAgentCommandEntry[],
): ParsedSlashCommand | undefined {
  const parsed = parseSlashCommand(input);
  if (!parsed || !commands.some((command) => command.name === parsed.name)) return undefined;
  return parsed;
}

export function parseSlashCommand(input: string): ParsedSlashCommand | undefined {
  const candidate = getSlashCommandCandidate(input);
  if (candidate === undefined || !candidate) return undefined;
  const tokenLength = candidate.length + 1;
  return { name: candidate, arguments: input.slice(tokenLength).replace(/^\s+/u, "") };
}

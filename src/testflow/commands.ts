import type { TestAgentCommandEntry } from "../contracts/types";
import { parseSlashCommand } from "../testagent/command-input";

export const BUILTIN_TESTFLOW_COMMANDS: readonly TestAgentCommandEntry[] = [
  { name: "sdt-run", description: "运行指定 TestFlow 阶段" },
  { name: "sdt-yolo-run", description: "以无人值守模式运行指定 TestFlow 阶段" },
];

export interface TestFlowCommand {
  name: "sdt-run" | "sdt-yolo-run";
  stageId: string;
  unattended: boolean;
}

export class TestFlowCommandValidationError extends Error {
  constructor(readonly commandName: string) {
    super(`内置命令 /${commandName} 必须提供非空的 stage_id。`);
    this.name = "TestFlowCommandValidationError";
  }
}

export function mergeTestFlowCommands(commands: readonly TestAgentCommandEntry[]): TestAgentCommandEntry[] {
  const builtInNames = new Set(BUILTIN_TESTFLOW_COMMANDS.map((command) => command.name));
  return [
    ...BUILTIN_TESTFLOW_COMMANDS,
    ...commands.filter((command) => !builtInNames.has(command.name as TestFlowCommand["name"])),
  ];
}

export function parseTestFlowCommand(input: string): TestFlowCommand | undefined {
  const parsed = parseSlashCommand(input);
  if (!parsed || (parsed.name !== "sdt-run" && parsed.name !== "sdt-yolo-run")) return undefined;

  const stageId = parsed.arguments;
  if (!stageId.trim() || stageId.includes("\0")) {
    throw new TestFlowCommandValidationError(parsed.name);
  }

  return {
    name: parsed.name,
    stageId,
    unattended: parsed.name === "sdt-yolo-run",
  };
}

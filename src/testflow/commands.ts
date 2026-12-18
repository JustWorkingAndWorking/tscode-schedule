import type { TestAgentCommandEntry } from "../contracts/types";
import { parseSlashCommand } from "../testagent/command-input";

export const BUILTIN_TESTFLOW_COMMANDS: readonly TestAgentCommandEntry[] = [
  { name: "sdt-run", description: "运行指定 TestFlow 阶段" },
  { name: "sdt-yolo-run", description: "以无人值守模式运行指定 TestFlow 阶段" },
];

export interface TestFlowCommand {
  name: "sdt-run" | "sdt-yolo-run";
  stageId: string;
  args: string[];
  unattended: boolean;
}

export class TestFlowCommandValidationError extends Error {
  constructor(readonly commandName: string, reason = "必须提供非空的 stage_id。") {
    super(`内置命令 /${commandName} ${reason}`);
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

  if (parsed.arguments.includes("\0")) {
    throw new TestFlowCommandValidationError(parsed.name, "参数不能包含 NUL 字符。");
  }
  const tokens = tokenizeArguments(parsed.arguments);
  if (!tokens) {
    throw new TestFlowCommandValidationError(parsed.name, "参数引号未闭合。");
  }
  if (tokens.length === 0 || !tokens[0].trim()) {
    throw new TestFlowCommandValidationError(parsed.name);
  }

  return {
    name: parsed.name,
    stageId: tokens[0],
    args: tokens.slice(1),
    unattended: parsed.name === "sdt-yolo-run",
  };
}

function tokenizeArguments(input: string): string[] | undefined {
  const tokens: string[] = [];
  let token = "";
  let quote: "'" | '"' | undefined;
  let tokenStarted = false;

  for (let index = 0; index < input.length; index += 1) {
    const character = input[index];
    if (quote) {
      if (character === quote) quote = undefined;
      else token += character;
      continue;
    }
    if (character === "'" || character === '"') {
      quote = character;
      tokenStarted = true;
    } else if (/\s/u.test(character)) {
      if (tokenStarted) {
        tokens.push(token);
        token = "";
        tokenStarted = false;
      }
    } else {
      token += character;
      tokenStarted = true;
    }
  }
  if (quote) return undefined;
  if (tokenStarted) tokens.push(token);
  return tokens;
}

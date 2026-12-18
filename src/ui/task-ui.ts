import * as vscode from "vscode";
import { randomBytes } from "node:crypto";
import type { AgentCatalogEntry, CreateJobInput, ExecutionInput, Job, JobId, SchedulerRequest, TestAgentCommandEntry, TriggerInput } from "../contracts/types";
import { getUpcomingOccurrences } from "../cron/occurrence";
import { asJobId, asTriggerId, asUtc8DateTime, isUtc8DateTime, parseCreateJobInput, parseTriggerInput } from "../contracts/validation";

export interface TaskUiCatalog {
  agents: AgentCatalogEntry[];
  models: { id: string; name: string; available: boolean }[];
  sessions: { session_id: string; title?: string; directory?: string }[];
}
export interface TaskUiClient {
  request(request: SchedulerRequest): Promise<unknown>;
  checkReadiness(force?: boolean): Promise<void>;
  prepareHelper(): Promise<void>;
  startCron(): Promise<void>;
  getCatalog(): Promise<TaskUiCatalog>;
  getCommands(directory?: string): Promise<TestAgentCommandEntry[]>;
  getDefaultDirectory(): string;
}
type HistoryRun = { time?: string; status?: string; source?: "cron" | "manual" };
type HistoryPage = { runs: HistoryRun[]; page: number; pageCount: number; total: number; hasPrevious: boolean; hasNext: boolean; warnings: string[] };
let taskPanel: vscode.WebviewPanel | undefined;

export class TaskUiActionRequiredError extends Error {
  constructor(message: string, readonly action: "startCron") {
    super(message);
    this.name = "TaskUiActionRequiredError";
  }
}

export function registerTaskUi(context: vscode.ExtensionContext, client: TaskUiClient, showStatusBar = true): vscode.Disposable {
  const command = vscode.commands.registerCommand("openTasksUI", () => openTaskPage(context, client));
  const disposables: vscode.Disposable[] = [command];
  if (showStatusBar) {
    const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 10);
    status.text = "$(calendar) 定时任务";
    status.tooltip = "管理和执行定时任务";
    status.command = "openTasksUI";
    status.show();
    disposables.push(status);
  }
  context.subscriptions.push(...disposables);
  return vscode.Disposable.from(...disposables);
}

async function openTaskPage(context: vscode.ExtensionContext, client: TaskUiClient): Promise<void> {
  if (taskPanel) {
    taskPanel.reveal(vscode.ViewColumn.One);
    return;
  }
  const panel = vscode.window.createWebviewPanel("tscodeSchedule.tasks", "定时任务", vscode.ViewColumn.One, { enableScripts: true, localResourceRoots: [] });
  taskPanel = panel;
  let jobs: Job[] = [];
  const commandCatalogCache = new Map<string, { createdAt: number; promise: Promise<TestAgentCommandEntry[]> }>();
  const getCommandCatalog = async (directory?: string): Promise<TestAgentCommandEntry[]> => {
    const key = directory ?? "";
    const cached = commandCatalogCache.get(key);
    if (cached && Date.now() - cached.createdAt < 30_000) return cached.promise;
    const promise = client.getCommands(directory);
    commandCatalogCache.set(key, { createdAt: Date.now(), promise });
    try { return await promise; }
    catch (error) {
      if (commandCatalogCache.get(key)?.promise === promise) commandCatalogCache.delete(key);
      throw error;
    }
  };
  const publish = (state: "loading" | "error" | "empty" | "ready", message = "", action?: "startCron") => panel.webview.postMessage({ type: "state", state, message, action, jobs: state === "ready" ? jobs.map(safeJob) : [] });
  const load = async (force = false) => {
    publish("loading");
    try {
      await client.checkReadiness(force);
      const health = await client.request({ action: "health" });
      if (!isRecord(health) || health.status !== "ready") throw new Error("定时任务服务暂不可用，请检查运行环境后重试。");
      jobs = extractJobs(await client.request({ action: "list_jobs" }));
      publish(jobs.length ? "ready" : "empty");
    } catch (error) { publish("error", safeError(error), error instanceof TaskUiActionRequiredError ? error.action : undefined); }
  };
  const listener = panel.webview.onDidReceiveMessage(async (raw: unknown) => {
    if (!isRecord(raw) || typeof raw.type !== "string") return;
    try {
      switch (raw.type) {
        case "ready": if (hasOnly(raw, ["type"])) void load(); break;
        case "refresh": if (hasOnly(raw, ["type"])) await load(true); break;
        case "startCron":
          if (!hasOnly(raw, ["type"])) break;
          try { await client.startCron(); await load(true); }
          catch (error) { publish("error", safeError(error), error instanceof TaskUiActionRequiredError ? error.action : undefined); }
          break;
        case "catalog":
          if (!hasOnly(raw, ["type"])) break;
          try { panel.webview.postMessage({ type: "catalog", value: safeCatalog(await client.getCatalog()), defaultDirectory: client.getDefaultDirectory() }); }
          catch { panel.webview.postMessage({ type: "catalogError", message: "无法加载可选目标，请刷新重试。", defaultDirectory: client.getDefaultDirectory() }); }
          break;
        case "commands": {
          if (!hasOnly(raw, ["type", "requestId", "directory"]) || !Number.isSafeInteger(raw.requestId) ||
            (raw.directory !== undefined && (typeof raw.directory !== "string" || raw.directory.length > 1000 || !raw.directory.startsWith("/") || raw.directory.includes("\0")))) break;
          const requestId = raw.requestId as number;
          const directory = typeof raw.directory === "string" ? raw.directory : undefined;
          try {
            const commands = await getCommandCatalog(directory);
            panel.webview.postMessage({ type: "commands", requestId, value: commands });
          } catch {
            panel.webview.postMessage({ type: "commandsError", requestId });
          }
          break;
        }
        case "submit": {
          if (!hasOnly(raw, ["type", "form"]) || !isRecord(raw.form)) break;
          const issue = await saveForm(raw.form, client, await client.getCatalog());
          if (issue) panel.webview.postMessage({ type: "formError", field: issue.field, message: issue.message });
          else { panel.webview.postMessage({ type: "formSaved" }); await load(); }
          break;
        }
        case "history": {
          if (!hasOnly(raw, ["type", "jobId", "page"]) || typeof raw.jobId !== "string" || (raw.page !== undefined && (typeof raw.page !== "number" || !Number.isSafeInteger(raw.page) || raw.page < 1))) break;
          const jobId = asJobId(raw.jobId);
          try {
            const result = await client.request({ action: "get_history", job_id: jobId, ...(typeof raw.page === "number" ? { page: raw.page } : {}) });
            panel.webview.postMessage({ type: "history", jobId, ...extractHistory(result) });
          } catch (error) {
            panel.webview.postMessage({ type: "historyError", jobId, message: safeError(error) });
          }
          break;
        }
        case "run": case "toggle": case "delete": case "edit": {
          if (!hasOnly(raw, ["type", "jobId"]) || typeof raw.jobId !== "string") break;
          const job = jobs.find((item) => item.id === raw.jobId);
          if (!job) break;
          const jobId = asJobId(raw.jobId);
          if (raw.type === "run") {
            const result = await client.request({ action: "run_job", job_id: jobId });
            const historyWarning = isRecord(result) && result.history_recorded === false;
            panel.webview.postMessage({ type: "notice", message: historyWarning ? "已提交手动运行请求，但历史日志写入失败。" : "已提交手动运行请求。" });
          }
          else if (raw.type === "toggle") { await client.request({ action: "set_job_enabled", job_id: jobId, enabled: !job.enabled && job.triggers.length > 0 }); await load(); }
          else if (raw.type === "delete") {
            const answer = await vscode.window.showWarningMessage("删除此任务？此操作不可撤销。", { modal: true }, "删除");
            if (answer === "删除") { await client.request({ action: "delete_job", job_id: jobId }); await load(); }
          } else panel.webview.postMessage({ type: "edit", job: editableJob(job) });
          break;
        }
      }
    } catch (error) { panel.webview.postMessage({ type: "notice", message: safeError(error) }); }
  });
  panel.onDidDispose(() => {
    listener.dispose();
    if (taskPanel === panel) taskPanel = undefined;
  }, null, context.subscriptions);
  context.subscriptions.push(panel);
  panel.webview.html = pageHtml(createNonce());
}

async function saveForm(form: Record<string, unknown>, client: TaskUiClient, catalog: TaskUiCatalog): Promise<{ field: string; message: string } | undefined> {
  const allowed = ["jobId", "name", "description", "enabled", "rules", "directory", "title", "sessionId", "agent", "model", "prompt", "executionType"];
  if (!hasOnly(form, allowed) || !["name", "prompt", "agent", "enabled", "executionType", "rules"].every((key) => Object.hasOwn(form, key))) return { field: "form", message: "表单内容无效，请重新填写。" };
  const text = (key: string, max: number) => typeof form[key] === "string" && (form[key] as string).length <= max ? form[key] as string : "";
  if (typeof form.name !== "string" || form.name.length > 200) return { field: "name", message: "请输入不超过 200 个字符的内容。" };
  if (typeof form.description !== "string" || form.description.length > 1000) return { field: "description", message: "不能超过 1000 个字符。" };
  if (typeof form.prompt !== "string" || form.prompt.length > 20000) return { field: "prompt", message: "不能超过 20000 个字符。" };
  const name = text("name", 200).trim(), prompt = text("prompt", 20000), agent = text("agent", 200);
  if (!name) return { field: "name", message: "请输入任务名称。" };
  if (!prompt.trim()) return { field: "prompt", message: "请输入任务提示。" };
  if (!agent || !catalog.agents.some((entry) => !entry.hidden && entry.name === agent)) return { field: "agent", message: "请选择一个可用的 Agent。" };
  const enabled = form.enabled === true;
  let execution: ExecutionInput;
  if (form.executionType === "existing_session_prompt") {
    const session_id = text("sessionId", 300);
    if (!session_id || session_id.length > 300 || !catalog.sessions.some((entry) => entry.session_id === session_id)) return { field: "sessionId", message: "请选择一个可用的目标会话。" };
    execution = { type: "existing_session_prompt", session_id, agent, prompt };
  } else if (form.executionType === "new_session_prompt") {
    const directory = text("directory", 1000);
    if (typeof form.directory !== "string" || form.directory.length > 1000 || !directory.startsWith("/") || directory.includes("\0")) return { field: "directory", message: "请输入绝对 Linux 路径。" };
    if (typeof form.title !== "string" || form.title.length > 200) return { field: "title", message: "会话标题不能超过 200 个字符。" };
    const title = text("title", 200);
    if (title && !title.trim()) return { field: "title", message: "会话标题不能只包含空白字符。" };
    if (typeof form.model !== "string" || form.model.length > 200) return { field: "model", message: "模型名称无效。" };
    const model = text("model", 200);
    if (model && !catalog.models.some((entry) => entry.available && entry.id === model)) return { field: "model", message: "所选模型已不可用，请刷新后重选。" };
    execution = { type: "new_session_prompt", directory, ...(title.trim() ? { title } : {}), agent, ...(model ? { model } : {}), prompt };
  } else return { field: "executionType", message: "请选择执行方式。" };
  let submitted: { id?: string; trigger: TriggerInput }[];
  try {
      const rules = JSON.parse(text("rules", 20000));
      if (!Array.isArray(rules) || rules.length > 50) throw new Error();
      submitted = rules.map((rule) => {
        if (!isRecord(rule) || !hasOnly(rule, ["id", "type", "runAt", "expression", "unit", "amount", "startAt", "endAt"])) throw new Error();
        const window = triggerWindowFromForm(rule);
        let candidate: unknown;
        if (rule.type === "once" && validDateTime(rule.runAt)) candidate = { ...window, type: "one_shot", run_at: asUtc8DateTime(`${rule.runAt}+08:00`) };
        else if (rule.type === "cron" && typeof rule.expression === "string") candidate = { ...window, type: "cron", expression: rule.expression };
        else if (rule.type === "interval" && typeof rule.unit === "string" && ["minutes", "hours", "days", "weeks", "months", "years"].includes(rule.unit) && Number.isSafeInteger(rule.amount) && Number(rule.amount) > 0) candidate = { ...window, type: "interval", every: { [rule.unit]: Number(rule.amount) } };
        else throw new Error();
        return { ...(typeof rule.id === "string" ? { id: rule.id } : {}), trigger: parseTriggerInput(candidate) };
      });
  } catch { return { field: "rules", message: "请检查各条计划规则及时间设置。" }; }
  const triggers = submitted.map(({ trigger }) => trigger);
  const description = text("description", 1000);
  const candidate: CreateJobInput = { name, ...(description ? { description } : {}), enabled: enabled && triggers.length > 0, triggers, execution };
  try { parseCreateJobInput(candidate); } catch { return { field: "form", message: "请检查必填项和计划设置。" }; }
  if (typeof form.jobId === "string" && form.jobId) {
    const job_id = asJobId(form.jobId);
    await client.request({
      action: "save_job",
      job_id,
      job: {
        name,
        description,
        enabled: candidate.enabled,
        execution,
        triggers: submitted.map(({ id, trigger }) => ({ ...(id ? { id: asTriggerId(id) } : {}), ...trigger })),
      },
    });
  } else await client.request({ action: "create_job", job: candidate });
  return undefined;
}

function triggerWindowFromForm(rule: Record<string, unknown>): { start_at?: ReturnType<typeof asUtc8DateTime>; end_at?: ReturnType<typeof asUtc8DateTime> } {
  const window: { start_at?: ReturnType<typeof asUtc8DateTime>; end_at?: ReturnType<typeof asUtc8DateTime> } = {};
  for (const [formKey, triggerKey] of [["startAt", "start_at"], ["endAt", "end_at"]] as const) {
    const value = rule[formKey];
    if (value === undefined) continue;
    if (!isUtc8DateTime(value)) throw new Error("计划规则时间边界无效");
    window[triggerKey] = asUtc8DateTime(value);
  }
  return window;
}

function pageHtml(nonce: string): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>定时任务</title>
  <style>
    * { box-sizing: border-box; }
    [hidden] { display: none !important; }
    body {
      margin: 0;
      color: var(--vscode-foreground);
      background: var(--vscode-editor-background);
      font-family: var(--vscode-font-family);
      font-size: var(--vscode-font-size);
    }
    button, input, textarea, select { font: inherit; }
    button, select, input, textarea { border-radius: 7px; }
    button {
      min-height: 28px;
      padding: 4px 10px;
      color: var(--vscode-button-secondaryForeground, var(--vscode-foreground));
      background: var(--vscode-button-secondaryBackground, var(--vscode-input-background));
      border: 1px solid var(--vscode-button-secondaryBorder, transparent);
      cursor: pointer;
    }
    button:hover { background: var(--vscode-button-secondaryHoverBackground, var(--vscode-list-hoverBackground)); }
    button:focus-visible, select:focus-visible, input:focus-visible, textarea:focus-visible, summary:focus-visible {
      outline: 1px solid var(--vscode-focusBorder);
      outline-offset: 1px;
    }
    button.primary {
      color: var(--vscode-button-foreground);
      background: var(--vscode-button-background);
      border-color: var(--vscode-button-border, transparent);
    }
    button.primary:hover { background: var(--vscode-button-hoverBackground); }
    button:disabled, button.primary:disabled:hover { color: var(--vscode-disabledForeground); background: var(--vscode-button-secondaryBackground, var(--vscode-input-background)); border-color: var(--vscode-button-secondaryBorder, transparent); cursor: not-allowed; }
    .page { width: min(100%, 980px); margin: 0 auto; padding: 24px 28px 40px; }
    .page-header, .toolbar, .task-heading, .section-heading, .dialog-header, .dialog-footer, .button-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
    }
    .page-header { padding-bottom: 18px; border-bottom: 1px solid var(--vscode-panel-border); }
    h1 { margin: 0; font-size: 22px; line-height: 1.3; font-weight: 600; }
    h2 { margin: 0; font-size: 18px; font-weight: 600; }
    h3 { margin: 0; font-size: 13px; font-weight: 600; }
    p { margin: 0; }
    .subtitle, .muted, .field-hint, .footer-note { color: var(--vscode-descriptionForeground); }
    .subtitle { margin-top: 5px; }
    .toolbar { justify-content: flex-end; flex-wrap: wrap; }
    #feedback { margin: 12px 0 0; padding: 8px 10px; border-left: 2px solid var(--vscode-focusBorder); background: var(--vscode-editor-background); }
    #feedback[hidden] { display: none; }
    #main { padding-top: 16px; }
    .task-list { display: grid; gap: 12px; margin: 0; padding: 0; list-style: none; }
    .task-card { padding: 12px 14px; border: 1px solid var(--vscode-panel-border); background: var(--vscode-editorWidget-background, var(--vscode-editor-background)); }
    .task-heading { align-items: flex-start; }
    .task-action { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
    .task-action select { max-width: 145px; }
    .title-line { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
    .task-title {
      min-height: 0;
      padding: 0;
      color: var(--vscode-foreground);
      background: transparent;
      border: 0;
      font-size: 15px;
      font-weight: 600;
      text-align: left;
    }
    .task-title:hover { color: var(--vscode-foreground); background: transparent; text-decoration: none; }
    .badge { display: inline-flex; align-items: center; min-height: 20px; padding: 1px 7px; color: var(--vscode-badge-foreground); background: var(--vscode-badge-background); font-size: 11px; white-space: nowrap; }
    .badge.manual { color: var(--vscode-descriptionForeground); background: var(--vscode-editorWidget-background, var(--vscode-input-background)); }
    .task-plan { margin-top: 7px; color: var(--vscode-descriptionForeground); line-height: 1.45; overflow-wrap: anywhere; }
    .task-details { display: flex; flex-wrap: wrap; gap: 18px; margin-top: 11px; }
    .detail { display: grid; gap: 2px; min-width: 150px; }
    .detail-label { color: var(--vscode-descriptionForeground); font-size: 11px; }
    .detail-value { overflow-wrap: anywhere; }
    select, input, textarea {
      min-height: 28px;
      padding: 4px 7px;
      color: var(--vscode-input-foreground);
      background: var(--vscode-input-background);
      border: 1px solid var(--vscode-input-border, var(--vscode-widget-border));
    }
    select {
      max-width: 100%;
      color: var(--vscode-dropdown-foreground, var(--vscode-input-foreground));
      background: var(--vscode-dropdown-background, var(--vscode-input-background));
      border-color: var(--vscode-dropdown-border, var(--vscode-input-border, var(--vscode-widget-border)));
    }
    input::placeholder, textarea::placeholder { color: var(--vscode-input-placeholderForeground, var(--vscode-descriptionForeground)); }
    details { margin-top: 10px; border-top: 1px solid var(--vscode-panel-border); }
    summary { width: fit-content; margin-top: 9px; color: var(--vscode-textLink-foreground); cursor: pointer; }
    .optional-field { margin: 4px 0 6px; border: 0; }
    .optional-field > summary { margin: 0; padding: 5px 0; color: var(--vscode-descriptionForeground); }
    .optional-field[open] > summary { margin-bottom: 8px; }
    .optional-field > .form-field { margin-top: 8px; }
    .history-list { display: grid; gap: 0; margin-top: 8px; }
    .history-row { display: grid; grid-template-columns: 48px minmax(0, 1fr) auto; align-items: center; gap: 10px; padding: 7px 0; border-top: 1px solid var(--vscode-panel-border); }
    .history-source { color: var(--vscode-descriptionForeground); font-size: 12px; }
    .history-row span:nth-child(2) { color: var(--vscode-descriptionForeground); }
    .empty-state, .error-state, .loading-state { padding: 18px 16px; border: 1px solid var(--vscode-panel-border); background: var(--vscode-editor-background); }
    .empty-state h2, .error-state h2 { margin-bottom: 5px; }
    .empty-state p, .error-state p { margin: 0 0 12px; color: var(--vscode-descriptionForeground); }
    .error-state { border-left: 3px solid var(--vscode-editorError-foreground, var(--vscode-errorForeground)); }
    .loading-state { color: var(--vscode-descriptionForeground); }
    dialog {
      width: min(760px, calc(100vw - 28px));
      max-width: 760px;
      max-height: calc(100vh - 32px);
      padding: 0;
      color: var(--vscode-foreground);
      background: var(--vscode-editorWidget-background, var(--vscode-editor-background));
      border: 1px solid var(--vscode-widget-border, var(--vscode-panel-border));
      box-shadow: 0 4px 16px var(--vscode-widget-shadow, rgba(0, 0, 0, .2));
    }
    dialog::backdrop { background: rgba(0, 0, 0, .28); }
    body.vscode-light dialog::backdrop { background: rgba(0, 0, 0, .18); }
    body.vscode-dark dialog::backdrop { background: rgba(0, 0, 0, .4); }
    body.vscode-high-contrast dialog::backdrop { background: rgba(0, 0, 0, .45); }
    .dialog-shell { display: flex; flex-direction: column; max-height: calc(100vh - 34px); }
    .dialog-header { flex: none; padding: 16px 20px 13px; border-bottom: 1px solid var(--vscode-panel-border); }
    .dialog-close { min-width: 56px; }
    .dialog-body { min-height: 0; overflow: auto; padding: 16px 20px 8px; }
    .form-section { margin: 0 0 16px; padding: 0 0 16px; border: 0; border-bottom: 1px solid var(--vscode-panel-border); }
    .form-section:last-of-type { margin-bottom: 0; }
    .section-heading { margin-bottom: 10px; }
    .form-grid { display: grid; grid-template-columns: minmax(0, 1fr); gap: 12px; }
    .form-field { display: grid; min-width: 0; gap: 5px; }
    .form-field > span:first-child { font-weight: 500; }
    .field-hint { font-size: 12px; line-height: 1.4; }
    .field-warning { color: var(--vscode-editorWarning-foreground, var(--vscode-inputValidation-warningForeground, var(--vscode-descriptionForeground))); }
    .form-field input, .form-field select, .form-field textarea { width: 100%; }
    textarea { min-height: 150px; resize: vertical; }
    textarea.description { min-height: 72px; }
    .prompt-editor { position: relative; min-width: 0; }
    .prompt-editor textarea { display: block; min-height: 75px; }
    .execution-config-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
    .execution-config-grid.single-field { grid-template-columns: minmax(0, 1fr); }
    .command-menu { position: absolute; z-index: 20; top: auto; right: 0; bottom: calc(100% + 4px); left: 0; max-height: 220px; overflow: auto; border: 1px solid var(--vscode-menu-border, var(--vscode-widget-border)); border-radius: 9px; color: var(--vscode-menu-foreground, var(--vscode-foreground)); background: var(--vscode-menu-background, var(--vscode-editorWidget-background)); box-shadow: 0 6px 18px var(--vscode-widget-shadow, rgba(0, 0, 0, .2)); }
    .command-option { display: grid; grid-template-columns: minmax(0, auto) minmax(0, 1fr); align-items: baseline; gap: 10px; padding: 7px 10px; cursor: pointer; }
    .command-option[aria-selected="true"], .command-option:hover { color: var(--vscode-menu-selectionForeground, var(--vscode-foreground)); background: var(--vscode-menu-selectionBackground, var(--vscode-list-hoverBackground)); }
    .command-option-name { font-family: var(--vscode-editor-font-family, var(--vscode-font-family)); font-weight: 600; }
    .command-option-description { min-width: 0; overflow: hidden; color: var(--vscode-descriptionForeground); text-overflow: ellipsis; white-space: nowrap; }
    .command-menu-status { padding: 8px 10px; color: var(--vscode-descriptionForeground); }
    input[aria-invalid="true"], select[aria-invalid="true"], textarea[aria-invalid="true"] { border-color: var(--vscode-inputValidation-errorBorder, var(--vscode-errorForeground)); }
    .field-error { color: var(--vscode-errorForeground); font-size: 12px; line-height: 1.35; }
    .field-error[hidden] { display: none; }
    .form-error { margin-bottom: 12px; padding: 8px 10px; color: var(--vscode-errorForeground); border-left: 2px solid var(--vscode-errorForeground); background: var(--vscode-inputValidation-errorBackground); }
    .form-error[hidden] { display: none; }
    .rule-empty { margin: 10px 0; padding: 11px 12px; color: var(--vscode-descriptionForeground); border: 1px dashed var(--vscode-panel-border); border-radius: 9px; }
    .rule-list { display: grid; gap: 8px; margin-top: 10px; }
    .rule-card { padding: 10px 12px; border: 1px solid var(--vscode-panel-border); background: var(--vscode-editor-background); }
    .rule-card.invalid { border-color: var(--vscode-inputValidation-errorBorder, var(--vscode-errorForeground)); }
    .rule-heading { display: grid; grid-template-columns: auto minmax(150px, 230px) minmax(0, 1fr) auto; align-items: center; gap: 10px; }
    .rule-index { color: var(--vscode-descriptionForeground); font-size: 12px; white-space: nowrap; }
    .rule-type { width: 100%; min-width: 0; }
    .remove-rule { justify-self: end; }
    .rule-fields { margin-top: 10px; }
    .rule-fields[hidden] { display: none; }
    input[type="datetime-local"] { color: var(--vscode-foreground); color-scheme: inherit; }
    input[type="datetime-local"]::-webkit-calendar-picker-indicator { color: var(--vscode-foreground); opacity: 1; cursor: pointer; }
    .rule-error { display: block; margin-top: 8px; }
    .rule-error[hidden] { display: none; }
    .interval-controls { display: grid; grid-template-columns: minmax(0, 1fr); gap: 10px; margin-top: 6px; }
    .switch-row { display: flex; align-items: center; gap: 9px; cursor: pointer; }
    .switch-row input { width: 16px; min-height: 16px; height: 16px; margin: 0; accent-color: var(--vscode-checkbox-selectBackground, var(--vscode-focusBorder)); }
    .dialog-footer { flex: none; padding: 11px 20px; border-top: 1px solid var(--vscode-panel-border); border-radius: 0 0 15px 15px; background: var(--vscode-editorWidget-background, var(--vscode-editor-background)); }
    .footer-note { font-size: 12px; }
    .button-row { justify-content: flex-end; }
    button, select, input, textarea { border-radius: 7px; }
    button { min-height: 32px; padding: 5px 12px; }
    .page { padding-top: 26px; }
    .page-header {
      align-items: center;
      margin-bottom: 16px;
      padding: 18px 20px;
      border: 1px solid var(--vscode-panel-border);
      border-radius: 16px;
      background: var(--vscode-editorWidget-background, var(--vscode-editor-background));
      box-shadow: none;
    }
    .page-brand { display: flex; align-items: center; gap: 8px; min-width: 0; }
    .calendar-icon { flex: none; width: 24px; height: 24px; color: var(--vscode-foreground); }
    .page-copy { min-width: 0; }
    .page-header h1 { font-size: 20px; }
    .page-header .subtitle { margin-top: 3px; }
    .toolbar { align-items: center; }
    .count-pill { padding: 2px 7px; color: var(--vscode-badge-foreground); background: var(--vscode-badge-background); border: 0; border-radius: 999px; font-size: 11px; white-space: nowrap; }
    .task-card {
      padding: 15px 16px 12px;
      border-radius: 13px;
      transition: background-color .12s ease;
    }
    .task-card:hover { border-color: var(--vscode-focusBorder); background: var(--vscode-list-hoverBackground); }
    .title-line { gap: 9px; }
    .task-title { font-size: 16px; }
    .badge { min-height: 23px; padding: 2px 10px; border: 1px solid transparent; border-radius: 999px; font-size: 11px; font-weight: 500; }
    .badge.enabled { color: var(--vscode-testing-iconPassed, var(--vscode-badge-foreground)); border-color: var(--vscode-testing-iconPassed, var(--vscode-panel-border)); background: var(--vscode-editor-background); }
    .badge.disabled { color: var(--vscode-descriptionForeground); border-color: var(--vscode-panel-border); background: var(--vscode-editor-background); }
    .badge.manual { color: var(--vscode-textLink-foreground); border-color: var(--vscode-panel-border); border-radius: 999px; }
    .task-plan { margin-top: 8px; }
    .task-details { gap: 18px; margin-top: 12px; }
    .detail { flex: 1 1 180px; gap: 4px; min-width: 0; padding: 9px 11px; border: 1px solid var(--vscode-panel-border); border-radius: 9px; background: var(--vscode-editor-background); }
    .detail-label { font-size: 12px; letter-spacing: normal; text-transform: none; }
    .detail-value { line-height: 1.4; }
    .task-action { gap: 7px; }
    .more-menu { position: relative; margin: 0; border: 0; }
    .more-menu > summary { display: grid; place-items: center; width: 34px; height: 32px; margin: 0; padding: 0; color: var(--vscode-icon-foreground, var(--vscode-foreground)); border: 1px solid var(--vscode-panel-border); border-radius: 8px; background: var(--vscode-editor-background); font-size: 18px; list-style: none; }
    .more-menu > summary::-webkit-details-marker { display: none; }
    .more-menu[open] > summary, .more-menu > summary:hover { background: var(--vscode-toolbar-hoverBackground, var(--vscode-list-hoverBackground)); }
    .more-list { position: absolute; z-index: 5; top: calc(100% + 6px); right: 0; min-width: 160px; padding: 5px; border: 1px solid var(--vscode-menu-border, var(--vscode-panel-border)); border-radius: 10px; background: var(--vscode-menu-background, var(--vscode-editorWidget-background)); box-shadow: 0 6px 18px var(--vscode-widget-shadow, rgba(0, 0, 0, .2)); }
    .more-list button { display: block; width: 100%; min-height: 30px; padding: 5px 9px; color: var(--vscode-menu-foreground, var(--vscode-foreground)); border-radius: 6px; background: transparent; text-align: left; }
    .more-list button:hover { color: var(--vscode-menu-selectionForeground, var(--vscode-foreground)); background: var(--vscode-menu-selectionBackground, var(--vscode-list-hoverBackground)); }
    .more-list .danger-action { color: var(--vscode-errorForeground); }
    .history { margin-top: 13px; border-top: 1px solid var(--vscode-panel-border); border-radius: 0; }
    .history > summary { margin-top: 10px; font-size: 12px; }
    .history-content { margin-top: 8px; padding: 10px 12px; border: 1px solid var(--vscode-panel-border); border-radius: 10px; background: var(--vscode-editor-background); }
    .history-content > button { margin-top: 8px; }
    .history-pagination { display: flex; align-items: center; justify-content: space-between; gap: 10px; margin-top: 10px; }
    .history-pagination[hidden] { display: none; }
    .history-page-label { color: var(--vscode-descriptionForeground); font-size: 12px; text-align: center; }
    .history-row { border-color: var(--vscode-panel-border); }
    .empty-state, .error-state, .loading-state { padding: 22px; border: 1px solid var(--vscode-panel-border); border-radius: 14px; background: var(--vscode-editor-background); box-shadow: none; }
    .empty-state { border-style: dashed; }
    .error-state { padding-left: 12px; border-left-width: 4px; }
    .error-actions { display: flex; flex-wrap: wrap; gap: 8px; }
    dialog { overflow: hidden; border-radius: 16px; }
    .dialog-header { border-radius: 15px 15px 0 0; }
    .dialog-body { background: var(--vscode-editorWidget-background, var(--vscode-editor-background)); }
    .form-section { margin-bottom: 12px; padding: 13px 14px 14px; border: 1px solid var(--vscode-panel-border); border-radius: 12px; background: var(--vscode-editor-background); }
    .form-section:last-of-type { margin-bottom: 0; border-bottom: 1px solid var(--vscode-panel-border); }
    .section-heading { margin-bottom: 9px; }
    .rule-empty { border-radius: 9px; }
    .rule-card { border-radius: 10px; }
    body.vscode-high-contrast button,
    body.vscode-high-contrast select,
    body.vscode-high-contrast input,
    body.vscode-high-contrast textarea,
    body.vscode-high-contrast .task-card,
    body.vscode-high-contrast .page-header,
    body.vscode-high-contrast .form-section,
    body.vscode-high-contrast .dialog-header,
    body.vscode-high-contrast .dialog-footer,
    body.vscode-high-contrast .history,
    body.vscode-high-contrast .history-row,
    body.vscode-high-contrast .rule-empty,
    body.vscode-high-contrast .rule-card,
    body.vscode-high-contrast .command-menu,
    body.vscode-high-contrast .more-list,
    body.vscode-high-contrast dialog { border-color: var(--vscode-contrastBorder, var(--vscode-panel-border)); }
    body.vscode-high-contrast .task-card:hover { border-bottom-color: var(--vscode-contrastActiveBorder, var(--vscode-contrastBorder, var(--vscode-panel-border))); }
    body.vscode-high-contrast input[aria-invalid="true"],
    body.vscode-high-contrast select[aria-invalid="true"],
    body.vscode-high-contrast textarea[aria-invalid="true"],
    body.vscode-high-contrast .rule-card.invalid { border-color: var(--vscode-inputValidation-errorBorder, var(--vscode-errorForeground)); }
    @media (prefers-reduced-motion: reduce) {
      .task-card { transition: none; }
    }
    @media (max-width: 640px) {
      .page { padding: 16px 14px 28px; }
      .page-header { align-items: flex-start; flex-direction: column; }
      .toolbar { width: 100%; justify-content: flex-start; }
      .task-heading { flex-direction: column; }
      .rule-heading { grid-template-columns: auto minmax(0, 1fr) minmax(0, 1fr) auto; gap: 7px; }
      .dialog-header, .dialog-body, .dialog-footer { padding-right: 14px; padding-left: 14px; }
      .dialog-footer { align-items: flex-end; flex-direction: column; }
      .button-row { width: 100%; }
      .execution-config-grid { grid-template-columns: minmax(0, 1fr); }
    }
    @media (max-width: 390px) {
      .detail { min-width: 100%; }
      .toolbar button { flex: 1; }
    }
  </style>
</head>
<body>
  <div class="page">
    <header class="page-header">
      <div class="page-brand">
        <svg class="calendar-icon" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
          <rect x="2.25" y="3" width="11.5" height="10.5" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.3" />
          <path d="M5 1.5v3M11 1.5v3M2.7 6.2h10.6M5 8.5h1M8 8.5h1M11 8.5h.1M5 10.8h1M8 10.8h1" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" />
        </svg>
        <div class="page-copy">
          <h1>定时任务</h1>
          <p class="subtitle">创建并管理定时任务，查看运行历史。</p>
        </div>
      </div>
      <div class="toolbar">
        <span class="count-pill" id="taskCount" hidden></span>
       <button type="button" id="refresh">刷新</button>
        <button type="button" id="new" class="primary" disabled>新建任务</button>
      </div>
    </header>
    <div id="feedback" role="status" aria-live="polite" hidden></div>
    <main id="main" aria-live="polite"><div class="loading-state">正在检查定时任务服务…</div></main>
  </div>

  <dialog id="modal" aria-labelledby="dialogTitle">
    <form id="form" novalidate>
      <div class="dialog-shell">
        <header class="dialog-header">
          <div>
            <h2 id="dialogTitle">新建任务</h2>
          </div>
          <button type="button" id="close" class="dialog-close" aria-label="关闭表单">关闭</button>
        </header>
        <div class="dialog-body">
          <input type="hidden" name="jobId">
          <input type="hidden" name="enabled" value="true">
          <input type="hidden" name="rules">
          <p class="form-error" id="formError" role="alert" hidden></p>

          <section class="form-section" aria-labelledby="basicHeading">
            <div class="section-heading"><h3 id="basicHeading">任务信息</h3></div>
            <label class="form-field">
              <span>名称</span>
              <input name="name" required maxlength="200" autocomplete="off" aria-describedby="nameError">
              <span class="field-error" data-error="name" id="nameError" hidden></span>
            </label>
            <details class="optional-field" id="descriptionDetails">
              <summary>描述（可选）</summary>
              <label class="form-field">
                <textarea class="description" name="description" maxlength="1000" rows="2" autocomplete="off" aria-describedby="descriptionError"></textarea>
                <span class="field-error" data-error="description" id="descriptionError" hidden></span>
              </label>
            </details>
          </section>

          <section class="form-section" aria-labelledby="targetHeading">
            <div class="section-heading"><h3 id="targetHeading">触发器</h3></div>
            <label class="form-field">
              <span>触发行为</span>
              <select name="executionType" aria-label="执行方式" aria-describedby="executionTypeError">
                <option value="new_session_prompt">新建会话</option>
                <option value="existing_session_prompt">已有会话</option>
              </select>
              <span class="field-error" data-error="executionType" id="executionTypeError" hidden></span>
            </label>
            <label class="form-field newTarget">
              <span>工作目录</span>
              <input name="directory" value="/app" autocomplete="off" placeholder="绝对 Linux 路径" aria-describedby="directoryHint directoryError">
              <span class="field-hint" id="directoryHint">新会话使用的工作目录。</span>
              <span class="field-error" data-error="directory" id="directoryError" hidden></span>
            </label>
            <details class="newTarget optional-field" id="titleDetails">
              <summary>会话标题（可选）</summary>
              <label class="form-field">
                <input name="title" maxlength="200" autocomplete="off" aria-describedby="titleError">
                <span class="field-error" data-error="title" id="titleError" hidden></span>
              </label>
            </details>
            <label class="form-field oldTarget" hidden>
              <span>目标会话</span>
              <select name="sessionId" aria-describedby="sessionError"></select>
              <span class="field-error" data-error="sessionId" id="sessionError" hidden></span>
            </label>
          </section>

          <section class="form-section" aria-labelledby="promptHeading">
            <div class="section-heading"><h3 id="promptHeading">任务配置</h3></div>
            <label class="form-field">
              <span>发送给 Agent 的提示词</span>
              <div class="prompt-editor">
                <textarea name="prompt" required maxlength="20000" rows="3" autocomplete="off" aria-describedby="commandHint promptError" aria-controls="commandMenu" aria-expanded="false"></textarea>
                <div class="command-menu" id="commandMenu" role="listbox" aria-label="可用命令" hidden></div>
              </div>
              <span class="field-hint" id="commandHint" role="status" aria-live="polite" hidden></span>
              <span class="field-error" data-error="prompt" id="promptError" hidden></span>
            </label>
          </section>

          <section class="form-section" aria-labelledby="configHeading">
            <div class="section-heading"><h3 id="configHeading">执行配置</h3></div>
            <div class="execution-config-grid">
              <label class="form-field">
                <span>Agent</span>
                <select name="agent" aria-describedby="agentError"></select>
                <span class="field-error" data-error="agent" id="agentError" hidden></span>
              </label>
              <label class="form-field modelField">
                <span>模型</span>
                <select name="model" aria-describedby="modelError"></select>
                <span class="field-error" data-error="model" id="modelError" hidden></span>
              </label>
            </div>
            <p class="field-hint catalog-status" id="catalogStatus" role="status" aria-live="polite"></p>
          </section>

          <section class="form-section" aria-labelledby="scheduleHeading">
            <div class="section-heading">
              <h3 id="scheduleHeading">定时计划</h3>
              <button type="button" id="addRule">添加计划</button>
            </div>
            <p class="field-hint">可用添加多个定时计划，任意一个满足条件便会触发，全部时间采用北京时区。</p>
            <p class="rule-empty" id="rulesEmpty">尚未添加定时计划。</p>
            <div class="rule-list" id="rulesEditor"></div>
            <span class="field-error" data-error="rules" id="rulesError" hidden></span>
          </section>
        </div>
        <footer class="dialog-footer">
          <div class="button-row">
            <button type="button" id="cancel">取消</button>
            <button type="submit" id="submit" class="primary">创建</button>
          </div>
        </footer>
      </div>
    </form>
  </dialog>

  <script nonce="${nonce}">
    const api = acquireVsCodeApi();
    const main = document.querySelector('#main');
    const modal = document.querySelector('#modal');
    const form = document.querySelector('#form');
    const editor = document.querySelector('#rulesEditor');
    const rulesEmpty = document.querySelector('#rulesEmpty');
    const feedback = document.querySelector('#feedback');
    const formError = document.querySelector('#formError');
    const taskCount = document.querySelector('#taskCount');
    const newButton = document.querySelector('#new');
    let jobs = [];
    let editing = null;
    let submitting = false;
    let submissionAttempted = false;
    let rulesTouched = false;
    let ruleSequence = 0;
    const touchedFields = new Set();
    let sessions = [];
    let directoryManuallyEdited = false;
    let commands = [];
    let commandsReady = false;
    let commandsFailed = false;
    let commandRequestPending = false;
    let commandRequestId = 0;
    let commandMenuDismissed = false;
    let commandMenuToken;
    let activeCommandIndex = -1;
    let visibleCommandCandidates = [];
    const promptInput = form.elements.prompt;
    const commandMenu = document.querySelector('#commandMenu');
    const commandHint = document.querySelector('#commandHint');

    const esc = value => String(value ?? '').replace(/[&<>"']/g, character => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[character]));
    const send = (type, extra = {}) => api.postMessage({ type, ...extra });
    function commandDirectory() {
      const directory = form.elements.executionType.value === 'new_session_prompt'
        ? form.elements.directory.value
        : sessions.find(item => item.session_id === form.elements.sessionId.value)?.directory;
      return typeof directory === 'string' && directory.startsWith('/') && directory.length <= 1000 && !directory.includes(String.fromCharCode(0))
        ? directory
        : undefined;
    }
    function slashCommandState(value) {
      if (!value.startsWith('/')) return undefined;
      let candidateEnd = 1;
      while (candidateEnd < value.length && value[candidateEnd].trim() !== '') candidateEnd++;
      return { candidate: value.slice(1, candidateEnd), hasArguments: candidateEnd < value.length };
    }
    function setCommandHint(text, warning = false) {
      commandHint.textContent = text;
      commandHint.hidden = !text;
      commandHint.classList.toggle('field-warning', warning && !!text);
    }
    function hideCommandMenu() {
      commandMenu.hidden = true;
      commandMenu.replaceChildren();
      promptInput.setAttribute('aria-expanded', 'false');
      promptInput.removeAttribute('aria-activedescendant');
      visibleCommandCandidates = [];
      activeCommandIndex = -1;
    }
    function showCommandLoading() {
      if (commandMenuDismissed) { hideCommandMenu(); return; }
      const status = document.createElement('div');
      status.className = 'command-menu-status';
      status.setAttribute('role', 'status');
      status.textContent = '正在加载命令清单…';
      commandMenu.replaceChildren(status);
      commandMenu.hidden = false;
      promptInput.setAttribute('aria-expanded', 'true');
      promptInput.removeAttribute('aria-activedescendant');
    }
    function renderCommandCandidates(candidate) {
      const prefix = candidate.toLowerCase();
      const matches = commands.filter(command => command.name.toLowerCase().startsWith(prefix));
      if (!matches.length || commandMenuDismissed) { hideCommandMenu(); return matches.length > 0; }
      if (commandMenuToken !== candidate) {
        commandMenuToken = candidate;
        activeCommandIndex = 0;
      }
      visibleCommandCandidates = matches;
      commandMenu.replaceChildren();
      matches.forEach((command, index) => {
        const option = document.createElement('div');
        option.className = 'command-option';
        option.id = 'command-option-' + commandRequestId + '-' + index;
        option.dataset.commandIndex = String(index);
        option.setAttribute('role', 'option');
        option.setAttribute('aria-selected', String(index === activeCommandIndex));
        const name = document.createElement('span');
        name.className = 'command-option-name';
        name.textContent = '/' + command.name;
        option.append(name);
        if (typeof command.description === 'string' && command.description) {
          const description = document.createElement('span');
          description.className = 'command-option-description';
          description.textContent = command.description;
          option.append(description);
        }
        commandMenu.append(option);
      });
      commandMenu.hidden = false;
      promptInput.setAttribute('aria-expanded', 'true');
      updateActiveCommandOption();
      return true;
    }
    function updateActiveCommandOption() {
      const options = Array.from(commandMenu.querySelectorAll('[role="option"]'));
      options.forEach((option, index) => option.setAttribute('aria-selected', String(index === activeCommandIndex)));
      const active = options[activeCommandIndex];
      if (active) {
        promptInput.setAttribute('aria-activedescendant', active.id);
        active.scrollIntoView?.({ block: 'nearest' });
      } else promptInput.removeAttribute('aria-activedescendant');
    }
    function moveCommandSelection(direction) {
      if (!visibleCommandCandidates.length) return;
      activeCommandIndex = (activeCommandIndex + direction + visibleCommandCandidates.length) % visibleCommandCandidates.length;
      updateActiveCommandOption();
    }
    function selectCommand(index) {
      const command = visibleCommandCandidates[index];
      const state = slashCommandState(promptInput.value);
      if (!command || !state) return;
      const commandText = '/' + command.name;
      const suffix = promptInput.value.slice(state.candidate.length + 1);
      const nextValue = commandText + (suffix || ' ');
      promptInput.value = nextValue;
      const caret = suffix ? commandText.length : nextValue.length;
      promptInput.setSelectionRange(caret, caret);
      commandMenuDismissed = true;
      hideCommandMenu();
      promptInput.focus();
      promptInput.dispatchEvent(new Event('input', { bubbles: true }));
    }
    function resetCommandCatalog() {
      commandRequestId++;
      commands = [];
      commandsReady = false;
      commandsFailed = false;
      commandRequestPending = false;
      commandMenuToken = undefined;
      commandMenuDismissed = false;
      hideCommandMenu();
    }
    function requestCommands() {
      commandRequestId++;
      commands = [];
      commandsReady = false;
      commandsFailed = false;
      commandRequestPending = true;
      const directory = commandDirectory();
      send('commands', { requestId: commandRequestId, ...(directory ? { directory } : {}) });
    }
    function updateCommandHint() {
      const state = slashCommandState(promptInput.value);
      if (!state) {
        if (commandRequestPending) {
          commandRequestId++;
          commandRequestPending = false;
        }
        commandMenuToken = undefined;
        hideCommandMenu();
        setCommandHint('');
        return;
      }
      if (!commandsReady && !commandsFailed) {
        if (!commandRequestPending) requestCommands();
        if (!state.hasArguments) showCommandLoading();
        else hideCommandMenu();
        setCommandHint('正在加载命令清单…');
        return;
      }
      if (commandsFailed) {
        hideCommandMenu();
        setCommandHint('无法加载命令清单清单。', true);
        return;
      }

      const exact = commands.find(command => command.name === state.candidate);
      if (state.hasArguments) {
        hideCommandMenu();
        if (exact) setCommandHint('将执行命令 /' + exact.name);
        else setCommandHint('命令 /' + state.candidate + ' 未找到，请重新指定会话路径等参数后重试。', true);
        return;
      }

      renderCommandCandidates(state.candidate);
      if (exact) setCommandHint('将执行命令 /' + exact.name);
      else setCommandHint('命令 /' + state.candidate + ' 未找到，请重新指定会话路径等参数后重试。', true);
    }

    function render(state, message = '', action = '') {
      feedback.hidden = true;
      taskCount.hidden = true;
      newButton.disabled = state === 'loading' || state === 'error';
      if (state === 'loading') {
        main.innerHTML = '<div class="loading-state" role="status">正在加载定时任务…</div>';
        return;
      }
      if (state === 'error') {
        const actionButton = action === 'startCron' ? '<button type="button" class="primary" data-action="startCron">启动 cron</button>' : '';
        main.innerHTML = '<section class="error-state" role="alert"><h2>暂时无法使用定时任务</h2><p>' + esc(message || '请检查运行环境后重试。') + '</p><div class="error-actions">' + actionButton + '<button type="button" data-action="refresh">重新检查</button></div></section>';
        return;
      }
      if (state === 'empty') {
        jobs = [];
        main.innerHTML = '<section class="empty-state"><h2>暂无定时任务</h2><p>创建任务后，可在这里管理定时任务和查看运行历史。</p><button type="button" class="primary" data-action="new">新建任务</button></section>';
        return;
      }
      taskCount.textContent = jobs.length + ' 个任务';
      taskCount.hidden = false;
      main.innerHTML = '<div class="task-list">' + jobs.map(renderJob).join('') + '</div>';
    }

    function renderJob(job) {
      const status = job.hasTriggers ? (job.enabled ? '已启用' : '已停用') : '仅手动';
      const statusClass = job.hasTriggers ? (job.enabled ? 'badge enabled' : 'badge disabled') : 'badge manual';
      const toggleOption = job.hasTriggers ? '<button type="button" data-action="toggle" data-id="' + esc(job.id) + '">' + (job.enabled ? '停用计划' : '启用计划') + '</button>' : '';
      return '<article class="task-card" aria-label="任务：' + esc(job.name) + '">' +
        '<div class="task-heading"><div><div class="title-line"><button type="button" class="task-title" data-action="edit" data-id="' + esc(job.id) + '">' + esc(job.name) + '</button><span class="' + statusClass + '">' + status + '</span></div>' +
        '<p class="task-plan">' + esc(job.plan) + '</p></div><div class="task-action"><button type="button" class="run-button" data-action="run" data-id="' + esc(job.id) + '">立即运行</button>' +
        '<details class="more-menu"><summary aria-label="' + esc(job.name) + ' 的更多操作"><span aria-hidden="true">⋯</span></summary><div class="more-list"><button type="button" data-action="edit" data-id="' + esc(job.id) + '">编辑任务</button>' + toggleOption + '<button type="button" class="danger-action" data-action="delete" data-id="' + esc(job.id) + '">删除任务</button></div></details></div></div>' +
        '<div class="task-details"><div class="detail"><span class="detail-label">下次运行</span><span class="detail-value">' + esc(job.next) + '</span></div><div class="detail"><span class="detail-label">执行方式</span><span class="detail-value">' + esc(job.executionSummary) + '</span></div></div>' +
        '<details class="history" data-history="' + esc(job.id) + '" data-page="1"><summary>运行历史</summary><div class="history-content"><p class="history-warning muted">显示最近的运行记录。</p><div class="history-list"><p class="muted">展开后加载历史。</p></div><div class="history-pagination" hidden><button type="button" data-action="historyPage" data-direction="previous" data-id="' + esc(job.id) + '">上一页</button><span class="history-page-label"></span><button type="button" data-action="historyPage" data-direction="next" data-id="' + esc(job.id) + '">下一页</button></div></div></details></article>';
    }

    function requestHistory(jobId, page = 1) {
      const details = document.querySelector('[data-history="' + CSS.escape(jobId) + '"]');
      if (!details) return;
      details.dataset.page = String(page);
      details.querySelector('.history-list').innerHTML = '<p class="muted">正在加载历史…</p>';
      details.querySelector('.history-pagination').hidden = true;
      send('history', { jobId, page });
    }

    function addRule(rule = { type: 'once', runAt: '', expression: '', unit: 'minutes', amount: 1 }) {
      const card = document.createElement('div');
      card.className = 'rule-card rule';
      card.dataset.id = rule.id || '';
      card.dataset.startAt = rule.start_at || '';
      card.dataset.endAt = rule.end_at || '';

      const heading = document.createElement('div');
      heading.className = 'rule-heading';
      const type = document.createElement('select');
      type.className = 'rule-type';
      type.setAttribute('aria-label', '计划类型');
      [['once', '一次性执行'], ['interval', '固定间隔'], ['cron', '自定义 Cron 表达式']].forEach(([value, label]) => {
        const option = document.createElement('option');
        option.value = value;
        option.textContent = label;
        type.append(option);
      });
      type.value = rule.type;
      const index = document.createElement('span');
      index.className = 'rule-index';
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'remove-rule';
      remove.textContent = '移除';
      remove.setAttribute('aria-label', '移除此计划');
      const spacer = document.createElement('span');
      spacer.className = 'rule-heading-spacer';
      spacer.setAttribute('aria-hidden', 'true');
      heading.append(index, type, spacer, remove);

      const fields = document.createElement('div');
      fields.className = 'rule-fields';
      const once = document.createElement('label');
      once.className = 'form-field once-fields';
      once.innerHTML = '<span>运行时间</span><input class="run-at" type="datetime-local" aria-label="运行时间">';
      const interval = document.createElement('div');
      interval.className = 'interval-fields';
      interval.innerHTML = '<div class="interval-controls"><label class="form-field"><span>每</span><input class="amount" type="number" min="1" step="1"></label><label class="form-field"><span></span><select class="unit"><option value="minutes">分钟</option><option value="hours">小时</option><option value="days">天</option><option value="weeks">周</option><option value="months">月</option><option value="years">年</option></select></label></div>';
      const cron = document.createElement('label');
      cron.className = 'form-field cron-fields';
      cron.innerHTML = '<span>Cron 表达式</span><input class="expression" autocomplete="off" placeholder="例如：0 9 * * 1-5">';
      const ruleError = document.createElement('span');
      ruleError.className = 'field-error rule-error';
      ruleError.id = 'rule-error-' + (++ruleSequence);
      ruleError.hidden = true;
      fields.append(once, interval, cron, ruleError);
      card.append(heading, fields);
      card.querySelectorAll('input,select').forEach(control => control.setAttribute('aria-describedby', ruleError.id));

      const runAt = card.querySelector('.run-at');
      const amount = card.querySelector('.amount');
      const unit = card.querySelector('.unit');
      const expression = card.querySelector('.expression');
      runAt.value = rule.runAt || '';
      amount.value = rule.amount || 1;
      unit.value = rule.unit || 'minutes';
      expression.value = rule.expression || '';
      const updateType = () => {
        once.hidden = type.value !== 'once';
        interval.hidden = type.value !== 'interval';
        cron.hidden = type.value !== 'cron';
        index.textContent = '定时计划 ' + (Array.from(editor.children).indexOf(card) + 1);
      };
      type.addEventListener('change', () => { updateType(); rulesTouched = true; validateRuleInputs(true); });
      remove.addEventListener('click', () => { card.remove(); updateRulesEmpty(); renumberRules(); rulesTouched = true; validateRuleInputs(true); });
      editor.append(card);
      updateType();
      updateRulesEmpty();
    }

    function renumberRules() {
      Array.from(editor.children).forEach((card, index) => { card.querySelector('.rule-index').textContent = '定时计划 ' + (index + 1); });
    }
    function updateRulesEmpty() { rulesEmpty.hidden = editor.children.length > 0; }
    function rulesValue() {
      return Array.from(editor.querySelectorAll('.rule')).map(rule => ({
        ...(rule.dataset.id ? { id: rule.dataset.id } : {}),
        ...(rule.dataset.startAt ? { startAt: rule.dataset.startAt } : {}),
        ...(rule.dataset.endAt ? { endAt: rule.dataset.endAt } : {}),
        type: rule.querySelector('.rule-type').value,
        runAt: rule.querySelector('.run-at').value,
        expression: rule.querySelector('.expression').value,
        unit: rule.querySelector('.unit').value,
        amount: Number(rule.querySelector('.amount').value)
      }));
    }

    function toggleFields() {
      const existing = form.elements.executionType.value === 'existing_session_prompt';
      document.querySelectorAll('.newTarget').forEach(field => { field.hidden = existing; });
      document.querySelector('.oldTarget').hidden = !existing;
      document.querySelector('.modelField').hidden = existing;
      document.querySelector('.execution-config-grid').classList.toggle('single-field', existing);
    }
    function setFieldError(name, message) {
      const error = document.querySelector('[data-error="' + CSS.escape(name) + '"]');
      if (error) { error.textContent = message; error.hidden = !message; }
      if (message && name === 'description') document.querySelector('#descriptionDetails').open = true;
      if (message && name === 'title') document.querySelector('#titleDetails').open = true;
      const control = form.querySelector('[name="' + CSS.escape(name) + '"]');
      if (control && control.type !== 'hidden') {
        if (message) control.setAttribute('aria-invalid', 'true');
        else control.removeAttribute('aria-invalid');
      }
      if (name === 'form') { formError.textContent = message; formError.hidden = !message; }
    }
    function fieldMessage(name) {
      const control = form.elements.namedItem(name);
      if (!control || !('value' in control)) return '';
      const value = String(control.value || '');
      const existing = form.elements.executionType.value === 'existing_session_prompt';
      if (name === 'name' && !value.trim()) return '请输入任务名称。';
      if (name === 'name' && value.length > 200) return '任务名称不能超过 200 个字符。';
      if (name === 'description' && value.length > 1000) return '描述不能超过 1000 个字符。';
      if (name === 'executionType' && !['new_session_prompt', 'existing_session_prompt'].includes(value)) return '请选择执行方式。';
      if (name === 'directory' && !existing && (!value.startsWith('/') || value.length > 1000 || value.indexOf(String.fromCharCode(0)) !== -1)) return '请输入有效的绝对 Linux 路径。';
      if (name === 'title' && !existing && value.length > 200) return '会话标题不能超过 200 个字符。';
      if (name === 'title' && !existing && value && !value.trim()) return '会话标题不能只包含空白字符。';
      if (name === 'sessionId' && existing && (!value || Array.from(control.options).find(option => option.value === value)?.disabled)) return '请选择一个仍可用的目标会话。';
      if (name === 'prompt' && !value.trim()) return '请输入任务提示。';
      if (name === 'prompt' && value.length > 20000) return '任务提示不能超过 20000 个字符。';
      if (name === 'prompt') {
        const state = slashCommandState(value);
        if (state && ['sdt-run', 'sdt-yolo-run'].includes(state.candidate)) {
          const commandArguments = value.slice(state.candidate.length + 1);
          if (commandArguments.includes(String.fromCharCode(0))) {
            return '命令 /' + state.candidate + ' 的参数不能包含 NUL 字符。';
          }
          let stageId = '';
          let currentToken = '';
          let currentTokenStarted = false;
          let stageComplete = false;
          let quote = '';
          for (const character of commandArguments) {
            if (quote) {
              if (character === quote) quote = '';
              else if (!stageComplete) currentToken += character;
            } else if (character === '"' || character === "'") {
              quote = character;
              if (!stageComplete) currentTokenStarted = true;
            } else if (/\\s/u.test(character)) {
              if (!stageComplete && currentTokenStarted) {
                stageId = currentToken;
                stageComplete = true;
              }
            } else {
              if (!stageComplete) {
                currentToken += character;
                currentTokenStarted = true;
              }
            }
          }
          if (!stageComplete) stageId = currentToken;
          if (quote) return '命令 /' + state.candidate + ' 的参数引号未闭合。';
          if (!stageId.trim()) {
            return '命令 /' + state.candidate + ' 需要填写有效的 stage_id。';
          }
        }
      }
      if (name === 'agent' && (!value || Array.from(control.options).find(option => option.value === value)?.disabled)) return '请选择一个可用的 Agent。';
      if (name === 'model' && !existing && value && (!Array.from(control.options).some(option => option.value === value) || Array.from(control.options).find(option => option.value === value)?.disabled)) return '请选择可用模型。';
      return '';
    }
    function validateField(name, show = false) {
      const message = fieldMessage(name);
      if (show || submissionAttempted || touchedFields.has(name)) setFieldError(name, message);
      return !message;
    }
    function validLocalDateTime(value) {
      return /^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d$/.test(value) && !Number.isNaN(Date.parse(value + ':00+08:00'));
    }
    function validateRuleInputs(show = false) {
      let valid = true;
      const display = show || submissionAttempted || rulesTouched;
      editor.querySelectorAll('.rule').forEach(rule => {
        const type = rule.querySelector('.rule-type').value;
        const message = type === 'once'
          ? (validLocalDateTime(rule.querySelector('.run-at').value) ? '' : '请选择有效的运行时间。')
          : type === 'cron'
            ? (rule.querySelector('.expression').value.trim().split(/\\s+/).length === 5 ? '' : '请输入 Cron 表达式。')
            : (Number.isSafeInteger(Number(rule.querySelector('.amount').value)) && Number(rule.querySelector('.amount').value) > 0 ? '' : '间隔数量必须是大于 0 的整数。');
        const error = rule.querySelector('.rule-error');
        error.textContent = message;
        error.hidden = !message || !display;
        rule.classList.toggle('invalid', !!message && display);
        rule.querySelectorAll('[aria-invalid="true"]').forEach(control => control.removeAttribute('aria-invalid'));
        if (message && display) {
          const control = type === 'once' ? rule.querySelector('.run-at') : type === 'cron' ? rule.querySelector('.expression') : rule.querySelector('.amount');
          control.setAttribute('aria-invalid', 'true');
        }
        if (message) valid = false;
      });
      const groupMessage = editor.children.length > 50 ? '最多可以添加 50 条计划。' : '';
      if (groupMessage) valid = false;
      setFieldError('rules', display ? groupMessage : '');
      return valid;
    }
    function validateForm() {
      submissionAttempted = true;
      formError.textContent = '';
      formError.hidden = true;
      feedback.hidden = true;
      const fields = ['name', 'description', 'executionType', 'directory', 'title', 'sessionId', 'prompt', 'agent', 'model'];
      let valid = true;
      fields.forEach(name => { if (!validateField(name, true)) valid = false; });
      if (!validateRuleInputs(true)) valid = false;
      return valid;
    }
    function clearErrors() {
      document.querySelectorAll('.field-error').forEach(field => { field.textContent = ''; field.hidden = true; });
      form.querySelectorAll('[aria-invalid="true"]').forEach(field => field.removeAttribute('aria-invalid'));
      editor.querySelectorAll('.rule.invalid').forEach(rule => rule.classList.remove('invalid'));
      formError.textContent = '';
      formError.hidden = true;
      document.querySelector('#catalogStatus').textContent = '';
      feedback.hidden = true;
      submissionAttempted = false;
      rulesTouched = false;
      touchedFields.clear();
    }
    function setSubmitting(value) {
      submitting = value;
      document.querySelector('#submit').disabled = value;
      document.querySelector('#cancel').disabled = value;
      document.querySelector('#close').disabled = value;
    }
    function openForm(job) {
      editing = job || null;
      directoryManuallyEdited = false;
      resetCommandCatalog();
      setSubmitting(false);
      form.reset();
      document.querySelector('#descriptionDetails').open = false;
      document.querySelector('#titleDetails').open = false;
      editor.replaceChildren();
      clearErrors();
      form.elements.jobId.value = job ? job.id : '';
      form.elements.name.value = job ? job.name : '';
      form.elements.description.value = job ? job.description || '' : '';
      form.elements.enabled.value = job ? String(job.enabled) : 'true';
      if (job) {
        form.elements.executionType.value = job.execution.type;
        form.elements.prompt.value = job.execution.prompt;
        if (job.execution.type === 'new_session_prompt') {
          form.elements.directory.value = job.execution.directory;
          form.elements.title.value = job.execution.title || '';
        }
        job.triggers.forEach(addRule);
      } else addRule();
      document.querySelector('#dialogTitle').textContent = job ? '编辑任务' : '新建任务';
      document.querySelector('#submit').textContent = job ? '保存' : '创建';
      toggleFields();
      updateRulesEmpty();
      modal.showModal();
      send('catalog');
    }

    function fillSelect(select, items, getValue, getLabel, emptyText, emptyPosition = 'first', emptyDisabled = false) {
      select.replaceChildren();
      const appendEmpty = () => {
        const option = document.createElement('option');
        option.value = '';
        option.textContent = emptyText;
        option.disabled = emptyDisabled;
        select.append(option);
      };
      if (emptyPosition === 'first' || (emptyPosition === 'only' && items.length === 0)) appendEmpty();
      items.forEach(item => {
        const option = document.createElement('option');
        option.value = getValue(item);
        option.textContent = getLabel(item);
        select.append(option);
      });
      if (emptyPosition === 'last') appendEmpty();
    }
    function selectSavedValue(select, value, label) {
      if (value && !Array.from(select.options).some(option => option.value === value)) {
        const option = document.createElement('option');
        option.value = value;
        option.textContent = label + '（当前不可用）';
        option.disabled = true;
        select.prepend(option);
      }
      select.value = value;
    }
    function applyDefaultDirectory(value) {
      if (editing || directoryManuallyEdited || typeof value !== 'string' || !value.startsWith('/') || value.length > 1000 || value.includes(String.fromCharCode(0))) return;
      form.elements.directory.value = value;
    }
    function showFieldError(field, message) {
      submissionAttempted = true;
      setFieldError(field, message);
    }

    function handleFormField(event) {
      const target = event.target;
      if (!(target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement)) return;
      if (target.closest('.rule')) {
        rulesTouched = true;
        validateRuleInputs(true);
        return;
      }
      if (!target.name) return;
      touchedFields.add(target.name);
      if (target.name === 'directory') directoryManuallyEdited = true;
      validateField(target.name, true);
      if (target.name === 'executionType') {
        toggleFields();
        ['directory', 'title', 'sessionId', 'model'].forEach(name => validateField(name, submissionAttempted || touchedFields.has(name)));
      }
    }

    newButton.addEventListener('click', () => { if (!newButton.disabled) openForm(); });
    document.querySelector('#refresh').addEventListener('click', () => send('refresh'));
    document.querySelector('#addRule').addEventListener('click', () => { rulesTouched = true; addRule(); validateRuleInputs(true); });
    const closeForm = () => { if (!submitting) { editing = null; modal.close(); } };
    document.querySelector('#close').addEventListener('click', closeForm);
    document.querySelector('#cancel').addEventListener('click', closeForm);
    modal.addEventListener('cancel', event => { if (submitting) event.preventDefault(); });
    modal.addEventListener('close', () => { editing = null; });
    form.addEventListener('input', event => {
      handleFormField(event);
      if (event.target?.name === 'prompt') {
        commandMenuDismissed = false;
        updateCommandHint();
      }
    });
    form.addEventListener('change', event => {
      handleFormField(event);
      if (['executionType', 'directory', 'sessionId'].includes(event.target?.name)) {
        resetCommandCatalog();
        updateCommandHint();
      }
    });
    promptInput.addEventListener('keydown', event => {
      if (commandMenu.hidden) return;
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        moveCommandSelection(event.key === 'ArrowDown' ? 1 : -1);
      } else if ((event.key === 'Enter' || event.key === 'Tab') && visibleCommandCandidates.length) {
        event.preventDefault();
        selectCommand(activeCommandIndex);
      } else if (event.key === 'Escape') {
        event.preventDefault();
        commandMenuDismissed = true;
        hideCommandMenu();
      }
    });
    promptInput.addEventListener('blur', () => {
      if (!commandMenu.hidden) {
        commandMenuDismissed = true;
        hideCommandMenu();
      }
    });
    commandMenu.addEventListener('pointerdown', event => {
      if (event.target instanceof Element && event.target.closest('[role="option"]')) event.preventDefault();
    });
    commandMenu.addEventListener('click', event => {
      if (!(event.target instanceof Element)) return;
      const option = event.target.closest('[data-command-index]');
      if (option) selectCommand(Number(option.dataset.commandIndex));
    });

    document.addEventListener('click', event => {
      if (!(event.target instanceof Element)) return;
      const button = event.target.closest('[data-action]');
      if (!button) return;
      const action = button.dataset.action;
      if (action === 'new') { openForm(); return; }
      if (action === 'refresh') { send('refresh'); return; }
      if (action === 'startCron') { button.disabled = true; button.textContent = '正在启动…'; send('startCron'); return; }
      if (action === 'historyPage') {
        const details = button.closest('.history');
        const currentPage = Number(details.dataset.page || '1');
        requestHistory(details.dataset.history, button.dataset.direction === 'next' ? currentPage + 1 : Math.max(1, currentPage - 1));
        return;
      }
      const menu = button.closest('.more-menu');
      if (menu) menu.open = false;
      send(action, { jobId: button.dataset.id });
    });
    main.addEventListener('toggle', event => {
      const details = event.target;
      if (details instanceof HTMLDetailsElement && details.classList.contains('history') && details.open) {
        requestHistory(details.dataset.history, 1);
      }
    }, true);

    form.addEventListener('submit', event => {
      event.preventDefault();
      if (submitting) return;
      if (!validateForm()) return;
      setSubmitting(true);
      const data = Object.fromEntries(new FormData(form));
      data.enabled = form.elements.enabled.value === 'true';
      data.model = form.elements.model.value;
      data.rules = JSON.stringify(rulesValue());
      send('submit', { form: data });
    });

    window.addEventListener('message', event => {
      const message = event.data;
      if (!message || typeof message !== 'object') return;
      if (message.type === 'state') {
        jobs = message.jobs || [];
        render(message.state, message.message, message.action);
      } else if (message.type === 'edit') {
        openForm(message.job);
      } else if (message.type === 'catalog') {
        const catalog = message.value;
        sessions = catalog.sessions;
        fillSelect(form.elements.agent, catalog.agents, agent => agent.name, agent => agent.name, '没有可用 Agent', 'only', true);
        fillSelect(form.elements.model, catalog.models, model => model.id, model => model.name, '没有可用模型', 'only', true);
        form.elements.model.disabled = catalog.models.length === 0;
        fillSelect(form.elements.sessionId, catalog.sessions, session => session.session_id, session => session.title || session.session_id, catalog.sessions.length ? '选择已有会话' : '没有可用会话', 'first', catalog.sessions.length === 0);
        if (editing) {
          selectSavedValue(form.elements.agent, editing.execution.agent, editing.execution.agent);
          if (editing.execution.type === 'new_session_prompt') selectSavedValue(form.elements.model, editing.execution.model || '', editing.execution.model || '模型');
          else selectSavedValue(form.elements.sessionId, editing.execution.session_id, editing.execution.session_id);
        } else applyDefaultDirectory(message.defaultDirectory);
        toggleFields();
        resetCommandCatalog();
        updateCommandHint();
      } else if (message.type === 'catalogError') {
        document.querySelector('#catalogStatus').textContent = message.message;
        applyDefaultDirectory(message.defaultDirectory);
      } else if (message.type === 'commands' || message.type === 'commandsError') {
        if (message.requestId !== commandRequestId) return;
        commandRequestPending = false;
        commandsReady = message.type === 'commands';
        commandsFailed = message.type === 'commandsError';
        commands = commandsReady && Array.isArray(message.value)
          ? message.value.filter(command => command && typeof command.name === 'string')
          : [];
        updateCommandHint();
      } else if (message.type === 'formError') {
        setSubmitting(false);
        showFieldError(message.field, message.message);
      } else if (message.type === 'formSaved') {
        setSubmitting(false);
        modal.close();
      } else if (message.type === 'history') {
        const details = document.querySelector('[data-history="' + CSS.escape(message.jobId) + '"]');
        if (details) {
          details.dataset.page = String(message.page);
          details.querySelector('.history-list').innerHTML = message.runs.length
            ? message.runs.map(run => '<div class="history-row"><span class="history-source">' + (run.source === 'manual' ? '手动' : '计划') + '</span><span>' + esc(run.time) + '</span><span>' + esc(run.status) + '</span></div>').join('')
            : '<p class="muted">暂无历史记录</p>';
          details.querySelector('.history-warning').textContent = message.warnings.length ? message.warnings.join('；') : '显示最近的运行记录。';
          const pagination = details.querySelector('.history-pagination');
          pagination.hidden = message.pageCount <= 1;
          pagination.querySelector('[data-direction="previous"]').disabled = !message.hasPrevious;
          pagination.querySelector('[data-direction="next"]').disabled = !message.hasNext;
          details.querySelector('.history-page-label').textContent = message.total ? '第 ' + message.page + ' / ' + message.pageCount + ' 页，共 ' + message.total + ' 条' : '共 0 条';
        }
      } else if (message.type === 'historyError') {
        const details = document.querySelector('[data-history="' + CSS.escape(message.jobId) + '"]');
        if (details) details.querySelector('.history-list').innerHTML = '<p class="field-error">' + esc(message.message) + '</p>';
      } else if (message.type === 'notice') {
        if (submitting) setSubmitting(false);
        feedback.textContent = message.message;
        feedback.hidden = false;
      }
    });
    send('ready');
  </script>
</body>
</html>`;
}

function extractJobs(value: unknown): Job[] { if (Array.isArray(value)) return value.filter(isJob); if (isRecord(value) && Array.isArray(value.jobs)) return value.jobs.filter(isJob); throw new Error("无法读取任务列表，请稍后重试。"); }
function isJob(value: unknown): value is Job { return isRecord(value) && typeof value.id === "string" && typeof value.name === "string" && typeof value.enabled === "boolean" && Array.isArray(value.triggers) && Array.isArray(value.executions); }
function safeJob(job: Job) {
  const exec = job.executions[0];
  const occurrences = job.triggers.flatMap((trigger) => getUpcomingOccurrences(trigger, job.created_at, Date.now()).map((item) => item.expected_at)).sort();
  const units: Record<string, string> = { minutes: "分钟", hours: "小时", days: "天", weeks: "周", months: "月", years: "年" };
  return { id: job.id, name: job.name, enabled: job.enabled, hasTriggers: job.triggers.length > 0, executionSummary: exec.type === "new_session_prompt" ? `新建会话 · ${exec.agent}${exec.model ? ` · ${exec.model}` : ""}` : `已有会话 · ${exec.agent}`,
    triggers: job.triggers.map((trigger) => ({ id: trigger.id, ...(trigger.start_at ? { start_at: trigger.start_at } : {}), ...(trigger.end_at ? { end_at: trigger.end_at } : {}), ...(trigger.type === "one_shot" ? { type: "once", runAt: trigger.run_at.slice(0, 16) } : trigger.type === "interval" ? { type: "interval", unit: Object.keys(trigger.every)[0], amount: Object.values(trigger.every)[0] } : { type: "cron", expression: trigger.expression }) })),
    plan: job.triggers.length ? job.triggers.map((trigger) => trigger.type === "one_shot" ? `预定时间 ${trigger.run_at.replace("+08:00", "（UTC+08:00）")}` : trigger.type === "interval" ? `每 ${Object.entries(trigger.every).map(([unit, amount]) => `${amount}${units[unit]}`).join("")}` : `Cron ${trigger.expression}`).join("；") : "仅手动运行",
     next: !job.triggers.length ? "仅手动运行" : !job.enabled ? "已停用" : occurrences.length ? `下次运行 ${occurrences[0].replace("+08:00", "（UTC+08:00）")}` : "暂无后续运行计划" };
}
function editableJob(job: Job) { return { ...safeJob(job), description: job.description ?? "", execution: { ...job.executions[0] } }; }
function safeCatalog(catalog: TaskUiCatalog) { return { agents: catalog.agents.filter((a) => !a.hidden && a.mode === "primary").map(({ name, mode }) => ({ name, mode })), models: catalog.models.filter((m) => m.available).map(({ id, name }) => ({ id, name })), sessions: catalog.sessions.map(({ session_id, title, directory }) => ({ session_id, title, directory })) }; }
function extractHistory(value: unknown): HistoryPage {
  if (!isRecord(value)) return { runs: [], page: 1, pageCount: 0, total: 0, hasPrevious: false, hasNext: false, warnings: [] };
  const pagination = isRecord(value.pagination) ? value.pagination : {};
  const runs: HistoryRun[] = Array.isArray(value.runs) ? value.runs.filter(isRecord).map((run) => {
    const source = run.source === "manual" ? "manual" : "cron";
    const failed = run.outcome === "failure";
    return {
      time: source === "manual" && typeof run.requested_at === "string" ? run.requested_at : typeof run.started_at === "string" ? run.started_at : typeof run.expected_at === "string" ? run.expected_at : "",
      status: source === "manual" ? failed ? "提交失败" : "已提交" : failed ? "触发失败" : "已触发",
      source,
    };
  }) : [];
  return {
    runs,
    page: typeof pagination.page === "number" ? pagination.page : 1,
    pageCount: typeof pagination.page_count === "number" ? pagination.page_count : 0,
    total: typeof pagination.total === "number" ? pagination.total : runs.length,
    hasPrevious: pagination.has_previous === true,
    hasNext: pagination.has_next === true,
    warnings: Array.isArray(value.warnings) ? value.warnings.filter((warning): warning is string => typeof warning === "string") : [],
  };
}
function safeError(error: unknown): string {
  if (!(error instanceof Error)) return "操作未能完成，请重试。";
  return error.message
    .replace(/\/etc\/cron\.d\b/gi, "cron 配置目录")
    .replace(/\/var\/log\/syslog\b/gi, "系统日志文件")
    .replace(/\/dev\/log\b/gi, "系统日志")
    .replace(/\/run\/tscode-schedule\/scheduler\.sock\b/gi, "调度器服务连接")
    .replace(/\/root\/\.local\/share\/testagent\/scheduler\.yaml\b/gi, "任务配置文件")
    .replace(/\b(?:UDS|socket)\b/gi, "本地服务连接")
    .replace(/\bsyslog\b/gi, "系统日志");
}
function validDateTime(value: unknown): value is string { return typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(value) && !Number.isNaN(Date.parse(`${value}:00+08:00`)); }
function isRecord(value: unknown): value is Record<string, unknown> { return typeof value === "object" && value !== null && !Array.isArray(value); }
function hasOnly(value: Record<string, unknown>, keys: string[]): boolean { return Object.keys(value).every((key) => keys.includes(key)); }
function createNonce(): string { return randomBytes(16).toString("hex"); }

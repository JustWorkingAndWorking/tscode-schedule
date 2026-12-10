type Branded<T, Name extends string> = T & { readonly __brand: Name };

export type JobId = Branded<string, "JobId">;
export type TriggerId = Branded<string, "TriggerId">;
export type ExecutionId = Branded<string, "ExecutionId">;
export type Utc8DateTime = Branded<string, "Utc8DateTime">;

export type IntervalUnit = "minutes" | "hours" | "days" | "weeks" | "months" | "years";
export type IntervalEvery = Partial<Record<IntervalUnit, number>>;
export type HealthStatus = "starting" | "ready" | "degraded";

export interface TriggerWindow {
  start_at?: Utc8DateTime;
  end_at?: Utc8DateTime;
}

export interface OneShotTriggerInput extends TriggerWindow {
  type: "one_shot";
  run_at: Utc8DateTime;
}

export interface CronTriggerInput extends TriggerWindow {
  type: "cron";
  expression: string;
}

export interface IntervalTriggerInput extends TriggerWindow {
  type: "interval";
  every: IntervalEvery;
}

export type TriggerInput = OneShotTriggerInput | CronTriggerInput | IntervalTriggerInput;

export interface TriggerState {
  last_handled_at: Utc8DateTime | null;
}

export type Trigger = TriggerInput & {
  id: TriggerId;
  state: TriggerState;
};

export interface NewSessionPromptInput {
  type: "new_session_prompt";
  directory: string;
  title?: string;
  agent: string;
  model?: string;
  prompt: string;
}

export interface ExistingSessionPromptInput {
  type: "existing_session_prompt";
  session_id: string;
  agent: string;
  prompt: string;
}

export type ExecutionInput = NewSessionPromptInput | ExistingSessionPromptInput;

export type Execution = ExecutionInput & {
  id: ExecutionId;
};

export interface Job {
  id: JobId;
  name: string;
  description?: string;
  enabled: boolean;
  created_at: Utc8DateTime;
  triggers: Trigger[];
  executions: [Execution];
}

export interface SchedulerDocument {
  jobs: Job[];
}

export interface CreateJobInput {
  name: string;
  description?: string;
  enabled: boolean;
  triggers: TriggerInput[];
  execution: ExecutionInput;
}

export interface SaveJobInput {
  name: string;
  description: string;
  enabled: boolean;
  triggers: Array<TriggerInput & { id?: TriggerId }>;
  execution: ExecutionInput;
}

export type UpdateJobInput = Pick<CreateJobInput, "enabled"> & Partial<Pick<CreateJobInput, "name" | "description">> & {
  execution?: ExecutionInput;
};

export interface HealthResponse {
  status: HealthStatus;
  service_version: string;
  yaml_last_reconciled_at: Utc8DateTime | null;
  cron_last_reconciled_at: Utc8DateTime | null;
}

export interface DispatchRequest {
  action: "dispatch";
  job_id: JobId;
  trigger_id: TriggerId;
  expected_at: Utc8DateTime;
}

export type SchedulerRequest =
  | { action: "health" }
  | { action: "list_jobs" }
  | { action: "get_catalog" }
  | { action: "get_commands"; directory?: string }
  | { action: "get_history"; job_id: JobId; page?: number }
  | { action: "create_job"; job: CreateJobInput }
  | { action: "save_job"; job_id: JobId; job: SaveJobInput }
  | { action: "update_job"; job_id: JobId; changes: UpdateJobInput }
  | { action: "delete_job"; job_id: JobId }
  | { action: "add_trigger"; job_id: JobId; trigger: TriggerInput }
  | { action: "update_trigger"; job_id: JobId; trigger_id: TriggerId; trigger: TriggerInput }
  | { action: "delete_trigger"; job_id: JobId; trigger_id: TriggerId }
  | { action: "set_job_enabled"; job_id: JobId; enabled: boolean }
  | { action: "run_job"; job_id: JobId }
  | DispatchRequest;

export interface AgentCatalogEntry {
  name: string;
  mode: string;
  hidden: boolean;
}

export interface ModelCatalogEntry {
  id: string;
  name: string;
  status?: string;
  is_default?: boolean;
}

export interface ProviderCatalogEntry {
  id: string;
  name: string;
  connected: boolean;
  models: ModelCatalogEntry[];
}

export interface SessionCatalogEntry {
  session_id: string;
  title?: string;
  directory?: string;
  status?: string;
}

export interface TestAgentCommandEntry {
  name: string;
  description?: string;
}

export interface TestAgentCatalog {
  agents: AgentCatalogEntry[];
  providers: ProviderCatalogEntry[];
  sessions: SessionCatalogEntry[];
}

export type SchedulerErrorCode =
  | "validation_error"
  | "not_found"
  | "conflict"
  | "busy"
  | "session_busy"
  | "trigger_already_handled"
  | "stale_occurrence"
  | "not_due"
  | "invalid_schedule"
  | "service_unavailable"
  | "degraded"
  | "internal_error";

export interface SchedulerError {
  code: SchedulerErrorCode;
  message: string;
}

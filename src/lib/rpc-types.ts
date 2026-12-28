/**
 * RPC protocol TypeScript types — mirrors src-tauri/src/rpc_types.rs
 * and nova's AgentSessionEvent / AssistantMessageEvent.
 */

// ─── Commands (frontend → agent via Rust backend) ───

/** Image content for prompts — mirrors nova's ImageContent (packages/ai/src/types.ts) */
export interface ImageContent {
  type: "image";
  /** base64 encoded image data */
  data: string;
  mimeType: string;
}

export interface FileReference {
  path: string;
}

export type RpcCommand =
  | {
      type: "prompt";
      id?: string;
      message: string;
      images?: ImageContent[];
      fileReferences?: FileReference[];
    }
  | { type: "abort"; id?: string }
  | { type: "set_model"; id?: string; provider: string; modelId: string }
  | { type: "get_state"; id?: string }
  | { type: "get_context_snapshot"; id?: string; refresh?: boolean }
  | { type: "get_messages"; id?: string }
  | { type: "get_session_stats"; id?: string }
  | { type: "get_execution_traces"; id?: string }
  | { type: "new_session"; id?: string }
  | { type: "set_thinking_level"; id?: string; level: string }
  | { type: "compact"; id?: string; customInstructions?: string }
  | { type: "get_tool_permission_mode"; id?: string }
  | { type: "set_tool_permission_mode"; id?: string; mode: ToolPermissionMode }
  | { type: "respond_tool_permission"; id?: string; toolCallId: string; allowed: boolean };

export type ToolPermissionMode = "ask" | "edits" | "allow";

export interface ToolPermissionRequest {
  toolCallId: string;
  toolName: string;
  args: unknown;
  /** Deadline enforced by nova; the dialog closes when it elapses without an answer. */
  timeoutMs?: number;
}

// ─── Spawn / Prompt requests (Tauri command args) ───

export interface SpawnRequest {
  cwd: string;
  model?: string;
  provider?: string;
}

export interface PromptRequest {
  agent_id: string;
  message: string;
  images?: string[];
}

// ─── Streaming events from LLM (AssistantMessageEvent subset) ───

export type StreamEventType =
  | "text_start"
  | "text_delta"
  | "text_end"
  | "thinking_start"
  | "thinking_delta"
  | "thinking_end"
  | "toolcall_start"
  | "toolcall_delta"
  | "toolcall_end"
  | "start"
  | "done"
  | "error";

export interface StreamEvent {
  type: StreamEventType;
  delta?: string;
  contentIndex?: number;
  toolCall?: ToolCallInfo;
  [key: string]: unknown;
}

export interface ToolCallInfo {
  id: string;
  name: string;
  arguments: string;
}

// ─── Messages from agent process (stdout JSONL) ───

export type AgentMessage =
  | { type: "agent_created"; info: AgentInfo }
  | { type: "agent_removed" }
  | {
      type: "response";
      id?: string;
      command?: string;
      success: boolean;
      data?: Record<string, unknown>;
    }
  | { type: "message_start"; message?: Record<string, unknown> }
  | {
      type: "message_update";
      message?: Record<string, unknown>;
      assistantMessageEvent?: StreamEvent;
    }
  | { type: "message_end"; message?: Record<string, unknown> }
  | {
      type: "tool_execution_start";
      toolCallId: string;
      toolName: string;
      args: unknown;
    }
  | {
      type: "tool_execution_update";
      toolCallId: string;
      toolName: string;
      args: unknown;
      partialResult: unknown;
    }
  | {
      type: "tool_execution_end";
      toolCallId: string;
      toolName: string;
      result: unknown;
      isError: boolean;
    }
  | {
      type: "tool_permission_requested";
      toolCallId: string;
      toolName: string;
      args: unknown;
      /** Deadline enforced by nova; once it passes the request is denied server-side. */
      timeoutMs?: number;
    }
  | {
      type: "tool_permission_resolved";
      toolCallId: string;
      toolName: string;
      allowed: boolean;
      reason?: string;
    }
  | {
      type: "tool_permission_mode_changed";
      mode: ToolPermissionMode;
      previousMode: ToolPermissionMode;
    }
  | { type: "agent_settled" }
  | { type: "personal_attention"; content: string }
  | { type: "personal_reflection_task" }
  | { type: "agent_name_update"; name: string }
  | { type: "agent_delegated_task"; sourceAgentId: string; task: string }
  | { type: "agent_task_result"; result: Record<string, unknown> }
  | {
      type: "extension_ui_request";
      id: string;
      method: string;
      title?: string;
      message?: string;
      options?: string[];
      placeholder?: string;
      timeout?: number;
      /** "danger" marks a confirm whose affirmative action destroys data. */
      variant?: "default" | "danger";
      [key: string]: unknown;
    }
  | { type: "extension_ui_cancel"; id: string }
  | { type: "turn_start" }
  | { type: "turn_end"; message?: Record<string, unknown>; toolResults?: unknown[] }
  | { type: "agent_start" }
  | { type: "agent_end"; messages?: unknown[]; willRetry?: boolean }
  | { type: "queue_update"; steering?: string[]; followUp?: string[] }
  | { type: "compaction_start"; reason?: string }
  | { type: "compaction_end"; reason?: string; aborted?: boolean }
  | { type: "auto_retry_start"; attempt?: number; maxAttempts?: number; errorMessage?: string }
  | { type: "auto_retry_end"; success?: boolean; attempt?: number }
  | { type: "bash_execution_update"; id?: string; delta?: string }
  | { type: "unknown"; [key: string]: unknown };

// ─── Extension UI dialogs (agent asks the user for input) ───

export interface ExtensionUIRequest {
  id: string;
  method:
    | "select"
    | "confirm"
    | "input"
    | "notify"
    | "setStatus"
    | "setWidget"
    | "setTitle"
    | string;
  title?: string;
  message?: string;
  options?: string[];
  placeholder?: string;
  timeout?: number;
  /** "danger" marks a confirm whose affirmative action destroys data. */
  variant?: "default" | "danger";
}

/** One of value / confirmed / cancelled — mirrors nova's RpcExtensionUIResponse */
export interface ExtensionUIResponse {
  id: string;
  value?: string;
  confirmed?: boolean;
  cancelled?: boolean;
}

// ─── Model metadata (from get_state response) ───

export interface ModelMeta {
  id: string;
  /** Provider the model belongs to. Model ids are only unique per provider. */
  provider?: string;
  name: string;
  contextWindow: number;
  maxTokens: number;
  reasoning: boolean;
  images: boolean;
}

export interface ContextUsage {
  tokens: number | null;
  contextWindow: number;
  percent: number | null;
  /** Tokens used by tool call results (calculated from messages) */
  toolResultTokens: number;
  /** Tokens used by system prompt + skills (estimated: total input - visible messages) */
  systemPromptTokens: number;
}

/** Cumulative token/cost totals across the whole session (from get_session_stats). */
export interface SessionUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
  cost: number;
  /** Local session metadata; retained for future UI and memory decisions. */
  statistics?: SessionStatistics;
}

export interface SessionStatistics {
  sessionId: string;
  startedAt: string;
  endedAt?: string;
  durationMs: number;
  turns: number;
  lastActivityAt: string;
  toolCallDistribution: Record<string, number>;
  memoryWrites: number;
}

export interface ExecutionTraceUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
}

export interface ExecutionTrace {
  traceId: string;
  category: "turn" | "model" | "thinking" | "tool";
  turnId?: string;
  parentTraceId?: string;
  messageEntryId?: string;
  toolCallId?: string;
  provider?: string;
  model?: string;
  toolName?: string;
  status: "running" | "success" | "error" | "cancelled" | "interrupted";
  startedAt?: number;
  endedAt?: number;
  durationMs?: number;
  stopReason?: string;
  errorMessage?: string;
  permissionDecision?: "allowed" | "denied";
  permissionReason?: string;
  usage?: ExecutionTraceUsage;
}

export interface ContextSnapshotTool {
  name: string;
  description: string;
  parameters: unknown;
  sourceInfo: Record<string, unknown>;
}

export interface ContextSnapshotSkill {
  name: string;
  description: string;
  filePath: string;
  disableModelInvocation: boolean;
  sourceInfo: Record<string, unknown>;
}

export interface ContextSnapshot {
  dailyUpdatedAt?: string;
  personalContext?: Array<{ kind: string; content: string }>;
  systemPrompt: string;
  tools: ContextSnapshotTool[];
  skills: ContextSnapshotSkill[];
  contextFiles: Array<{ path: string; content: string }>;
}

// ─── Agent status ───

export type AgentStatus = "starting" | "idle" | "streaming" | "error" | "stopped";
export type AgentLifecycleStatus = "queued" | "starting" | "running" | "waiting" | "completed" | "error" | "stopped" | "orphaned";

export interface AgentLifecycleSnapshot {
  agentId: string;
  sessionStatus: AgentStatus;
  taskStatus: AgentLifecycleStatus;
  createdAt: string;
  startedAt?: string;
  completedAt?: string;
  lastActivityAt: string;
  durationMs?: number;
  tokenUsage: Record<string, number>;
  errorReason?: string;
  cancelReason?: string;
  timeoutReason?: string;
  retryCount: number;
  archived: boolean;
}

// ─── Agent info (from Rust backend) ───

export interface AgentInfo {
  id: string;
  parent_agent_id: string | null;
  created_by: string | null;
  name: string | null;
  status: AgentStatus;
  lifecycle?: AgentLifecycleSnapshot;
  cwd: string;
  /** Repository root when this agent runs in an isolated worktree. */
  project_cwd?: string | null;
  /** Present only on the agent that owns the worktree; delegated children share it. */
  worktree?: WorktreeInfo | null;
  model: string | null;
  session_id: string | null;
  /** Absolute Nova session file this agent is attached to, when known. */
  session_file?: string | null;
  created_at: string;
  /** Last chat activity time (ISO-8601). Falls back to created_at when unknown. */
  last_activity_at?: string | null;
  message_count: number;
  last_error: string | null;
}

// ─── Worktree isolation ───

export type WorktreeState = "active" | "merged" | "rejected" | "missing";

export interface WorktreeInfo {
  path: string;
  branch: string;
  projectCwd: string;
  baseCommit: string;
  baseBranch?: string | null;
  createdAt: string;
  state: WorktreeState;
}

export interface WorktreeFileChange {
  path: string;
  /** "added" | "modified" | "deleted" */
  status: string;
  additions: number;
  deletions: number;
}

export interface WorktreeStatus {
  path: string;
  branch: string;
  baseBranch?: string | null;
  /** True when the worktree has uncommitted changes. */
  dirty: boolean;
  commits: number;
  files: WorktreeFileChange[];
}

export interface WorktreeMergeOutcome {
  merged: boolean;
  conflicts: string[];
  message: string;
}

export interface PersistedRpcContentBlock {
  type?: string;
  text?: string;
  thinking?: string;
  id?: string;
  name?: string;
  arguments?: unknown;
}

export interface PersistedRpcMessage {
  model?: string;
  usage?: import("./trajectory-usage").ResponseUsage;
  stopReason?: string;
  errorMessage?: string;
  entryId?: string;
  role?: string;
  content?: string | PersistedRpcContentBlock[];
  toolCallId?: string;
  toolName?: string;
  details?: unknown;
  isError?: boolean;
  timestamp?: number | string;
  customType?: string;
}

// ─── Tauri event payload (from Rust backend via emit) ───

export interface AgentEventPayload {
  agentId: string;
  event: AgentMessage;
}

// ─── Settings ───

export interface AppSettings {
  apiKey: string;
  defaultModel: string;
  defaultProvider: string;
  defaultCwd: string;
  thinkingLevel: string;
}

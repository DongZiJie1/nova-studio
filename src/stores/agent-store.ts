import { attentionMessage } from "./attention-message";
import { create } from "zustand";
import type { ModelCatalog } from "../lib/tauri-bridge";
import type {
  AgentStatus,
  AgentLifecycleSnapshot,
  AgentEventPayload,
  AgentInfo,
  ContextUsage,
  ContextSnapshot,
  ExecutionTrace,
  ModelMeta,
  PersistedRpcMessage,
  SessionUsage,
  ToolPermissionMode,
  ToolPermissionRequest,
  WorktreeInfo,
} from "../lib/rpc-types";
import {
  parseAgentEvent,
  extractAssistantText,
  type ParsedEvent,
  type TurnUsage,
} from "../lib/event-parser";
import {
  getOrAssignAgentAvatar,
  type AgentAvatarId,
} from "../lib/agent-avatars";
import {
  listAgentTasks,
  PERSONAL_AGENT_ID,
  requestSessionStats,
  type AgentBatchInfo,
  type AgentTaskInfo,
} from "../lib/tauri-bridge";
import { recordTokenUsage, recordUserInteraction } from "../lib/activity-tracker";
import { useNotificationStore, type AgentNotificationStatus } from "./notification-store";
import { assistantFailure } from "../lib/assistant-failure";

// ─── Frontend-side types ───

export interface ToolCall {
  id: string;
  name: string;
  args: unknown;
  status: "pending" | "running" | "done" | "error";
  result?: unknown;
}

export interface MessageAttachment {
  name: string;
  mimeType: string;
  isImage: boolean;
}

export interface ChatMessage {
  responseId?: string;
  model?: string;
  usage?: PersistedRpcMessage["usage"];
  id: string;
  entryId?: string;
  feedback?: "up" | "down";
  role: "user" | "assistant" | "thinking" | "tool" | "agent_result" | "agent_batch" | "notice" | "memory";
  content: string;
  timestamp: number;
  toolCalls?: ToolCall[];
  attachments?: MessageAttachment[];
  sourceAgentId?: string;
  authorLabel?: string;
  proactive?: boolean;
}

export interface AgentState {
  currentResponseId?: string;
  id: string;
  parentAgentId: string | null;
  createdBy: string | null;
  name: string | null;
  avatarId: AgentAvatarId;
  status: AgentStatus;
  lifecycle?: AgentLifecycleSnapshot;
  cwd: string;
  /** Repository root this agent belongs to when it runs in an isolated worktree. */
  projectCwd: string | null;
  /** Set only on the agent that owns the worktree. */
  worktree: WorktreeInfo | null;
  model: string | null;
  historyBefore?: string;
  historyExpanded?: boolean;
  messages: ChatMessage[];
  createdAt: string;
  /** Last chat activity time (ISO-8601), used by the sidebar session list. */
  lastActivityAt: string;
  messageCount: number;
  /** Accumulated streaming text for the current assistant turn */
  streamingText: string;
  /** Accumulated reasoning for the current assistant turn */
  streamingThinking: string;
  /** Active tool calls in the current turn */
  activeToolCalls: Map<string, ToolCall>;
  /** Model metadata from get_state */
  modelMeta: ModelMeta | null;
  /** Context window usage from get_session_stats */
  contextUsage: ContextUsage | null;
  /** Token usage for the last completed turn */
  lastTurnUsage: TurnUsage | null;
  /** Cumulative token/cost totals across the session (from get_session_stats) */
  sessionUsage: SessionUsage | null;
  /** Persisted execution timing for turns, model calls, and tool calls. */
  executionTraces: ExecutionTrace[];
  /** Effective model context before conversation messages. */
  contextSnapshot: ContextSnapshot | null;
  /** Auto-compaction enabled (from get_state) */
  autoCompactionEnabled: boolean;
  /** Tool permission mode for the agent's session (from get_tool_permission_mode / events) */
  toolPermissionMode: ToolPermissionMode;
  /** Tool call awaiting user approval (ask mode), if any */
  pendingPermission: ToolPermissionRequest | null;
  /** Live usage of the in-flight turn, streamed from message_update events */
  liveUsage: { input: number; output: number; cacheRead: number; cacheWrite: number } | null;
  /** Accumulated output tokens since the last user message */
  outputSinceLastUserInput: number;
}

// ─── Store ───

export interface AvailableModel {
  id: string;
  name: string;
  provider: string;
  api: string;
  baseUrl: string;
  contextWindow: number;
  maxTokens: number;
  reasoning: boolean;
  images: boolean;
  /** Whether the provider has usable credentials. */
  authConfigured: boolean;
}

/** Flatten the provider/model directory into the picker's row shape. */
export function flattenModelCatalog(catalog: ModelCatalog): AvailableModel[] {
  return catalog.providers.flatMap((provider) =>
    provider.models.map((model) => ({
      id: model.id,
      name: model.name,
      provider: provider.provider,
      api: model.api,
      baseUrl: model.baseUrl,
      contextWindow: model.contextWindow,
      maxTokens: model.maxTokens,
      reasoning: model.reasoning,
      images: model.input.includes("image"),
      authConfigured: provider.auth.configured,
    })),
  );
}

interface AgentStoreState {
  agents: AgentState[];
  activeAgentId: string | null;
  availableModels: AvailableModel[];
  /** Delegated tasks from the hub registry (task panel data source). */
  delegatedTasks: AgentTaskInfo[];
  /** Delegated task batches, keyed snapshot list from the hub registry. */
  delegatedBatches: AgentBatchInfo[];

  // Agent CRUD
  addAgent: (agent: AgentState) => void;
  syncAgents: (agents: AgentInfo[]) => void;
  removeAgent: (id: string) => void;
  setActiveAgent: (id: string | null) => void;
  updateAgent: (id: string, update: Partial<AgentState>) => void;
  getAgent: (id: string) => AgentState | undefined;
  /** Replace the model directory with the payload read from models.json. */
  setModelCatalog: (catalog: ModelCatalog) => void;
  /** Pull the latest task/batch snapshot from the Rust registry. */
  refreshAgentTasks: () => Promise<void>;

  // Message management
  addUserMessage: (agentId: string, content: string, attachments?: MessageAttachment[]) => void;
  finalizeAssistantMessage: (agentId: string, content: string) => void;

  // Status
  updateStatus: (id: string, status: AgentStatus) => void;

  // Event dispatch — call this from the global event listener
  handleAgentEvent: (payload: AgentEventPayload) => void;
}

let messageCounter = 0;
function nextId(): string {
  return `msg-${Date.now()}-${++messageCounter}`;
}

function formatAgentTaskResult(details: Record<string, unknown>): { content: string; agentId: string } {
  const taskId = typeof details.taskId === "string" ? details.taskId : "Agent task";
  const agentId = typeof details.agentId === "string" ? details.agentId : "Child Agent";
  const status = typeof details.status === "string" ? details.status : "completed";
  const summary = typeof details.summary === "string" ? details.summary : `${taskId} completed`;
  const stringList = (key: string): string[] => Array.isArray(details[key])
    ? details[key].filter((item): item is string => typeof item === "string")
    : [];
  const changedFiles = stringList("changedFiles");
  const verification = stringList("verification");
  const remainingRisks = stringList("remainingRisks");
  const sections = [
    `**${summary}**`,
    `状态：${status} · 任务：${taskId}`,
    changedFiles.length > 0 ? `修改文件：\n${changedFiles.map((file) => `- ${file}`).join("\n")}` : "修改文件：无",
    verification.length > 0 ? `验证：\n${verification.map((item) => `- ${item}`).join("\n")}` : "验证：未提供",
    remainingRisks.length > 0 ? `剩余风险：\n${remainingRisks.map((risk) => `- ${risk}`).join("\n")}` : "剩余风险：无",
  ];
  return { content: sections.join("\n\n"), agentId };
}

/** Prefer the later of two ISO timestamps; invalid/missing values lose. */
function laterIso(left: string, right: string): string {
  const leftTime = Date.parse(left);
  const rightTime = Date.parse(right);
  if (!Number.isFinite(leftTime)) return right;
  if (!Number.isFinite(rightTime)) return left;
  return leftTime >= rightTime ? left : right;
}

function lastActivityFromInfo(info: AgentInfo): string {
  return info.last_activity_at || info.created_at;
}

export function agentStateFromInfo(info: AgentInfo): AgentState {
  return {
    id: info.id,
    parentAgentId: info.parent_agent_id,
    createdBy: info.created_by,
    name: info.name ?? "Nova",
    avatarId: getOrAssignAgentAvatar(info.id),
    status: info.status,
    lifecycle: info.lifecycle,
    cwd: info.cwd,
    projectCwd: info.project_cwd ?? null,
    worktree: info.worktree ?? null,
    model: info.model,
    messages: [],
    createdAt: info.created_at,
    lastActivityAt: lastActivityFromInfo(info),
    messageCount: info.message_count,
    streamingText: "",
    streamingThinking: "",
    activeToolCalls: new Map(),
    modelMeta: null,
    contextUsage: null,
    lastTurnUsage: null,
    sessionUsage: null,
    executionTraces: [],
    contextSnapshot: null,
    autoCompactionEnabled: true,
    toolPermissionMode: "allow",
    pendingPermission: null,
    liveUsage: null,
    outputSinceLastUserInput: 0,
  };
}

function mergeAgentInfo(agent: AgentState, info: AgentInfo): AgentState {
  return {
    ...agent,
    parentAgentId: info.parent_agent_id,
    createdBy: info.created_by,
    name: info.name ?? agent.name,
    status: info.status,
    lifecycle: info.lifecycle,
    cwd: info.cwd,
    projectCwd: info.project_cwd ?? null,
    worktree: info.worktree ?? null,
    model: info.model,
    createdAt: info.created_at,
    lastActivityAt: laterIso(lastActivityFromInfo(info), agent.lastActivityAt),
    messageCount: Math.max(agent.messageCount, info.message_count),
  };
}

function sortAgentsByCreatedAt(agents: AgentState[]): AgentState[] {
  return [...agents].sort((left, right) => right.createdAt.localeCompare(left.createdAt));
}

function messageText(message: PersistedRpcMessage): string {
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return "";
  return message.content
    .filter((part) => part.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("");
}

/** Guess MIME type from file extension */
function guessMimeType(name: string): string {
  const ext = name.toLowerCase().split(".").pop() || "";
  const map: Record<string, string> = {
    png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif",
    webp: "image/webp", svg: "image/svg+xml", bmp: "image/bmp", ico: "image/x-icon",
    pdf: "application/pdf",
    json: "application/json", xml: "application/xml",
    txt: "text/plain", md: "text/markdown", csv: "text/csv",
    js: "text/javascript", ts: "text/typescript", jsx: "text/javascript", tsx: "text/typescript",
    py: "text/x-python", rb: "text/x-ruby", go: "text/x-go", rs: "text/x-rust",
    html: "text/html", css: "text/css", sh: "text/x-shellscript",
  };
  return map[ext] || "application/octet-stream";
}

/** Parse attached file names from message content (sent as "--- Attached file: xxx ---") */
function parseAttachmentsFromContent(content: string): { attachments: MessageAttachment[] | undefined; cleanContent: string } {
  const attachments: MessageAttachment[] = [];
  // Attached file bodies are appended after the user's visible prompt. Extract
  // their metadata, then keep the entire appended context out of the chat UI.
  const regex = /\r?\n\r?\n--- Attached file: ([^\r\n]+?) ---\r?\n/g;
  let match;
  while ((match = regex.exec(content)) !== null) {
    const fileName = match[1].trim();
    if (fileName) {
      attachments.push({
        name: fileName,
        mimeType: guessMimeType(fileName),
        isImage: guessMimeType(fileName).startsWith("image/"),
      });
    }
  }
  const attachmentContextStart = content.search(/\r?\n\r?\n--- Attached file: [^\r\n]+? ---\r?\n/);
  const cleanContent = attachmentContextStart >= 0
    ? content.slice(0, attachmentContextStart)
    : content;
  return { attachments: attachments.length > 0 ? attachments : undefined, cleanContent };
}

export function hydrateMessages(messages: PersistedRpcMessage[], feedback: Record<string, "up" | "down"> = {}): ChatMessage[] {
  const hydrated: ChatMessage[] = [];
  const pendingToolCalls = new Map<string, ToolCall>();
  let pendingSourceAgentId: string | undefined;

  // get_messages 刷新历史时若每次 nextId()，整棵 ChatHistory 的 React key 全变，
  // 会整表 remount，滚动位置被重置到顶部。用 entryId + 在列表中的序号生成稳定 key。
  const occurrences = new Map<string, number>();
  const stableId = (entryId: string | undefined, timestamp: number): string => {
    const key = entryId ?? String(timestamp);
    const occurrence = occurrences.get(key) ?? 0;
    occurrences.set(key, occurrence + 1);
    return `h-${key}-${occurrence}`;
  };

  for (const message of messages) {
    const parsedTimestamp =
      typeof message.timestamp === "number"
        ? message.timestamp
        : Date.parse(message.timestamp ?? "");
    const timestamp = Number.isFinite(parsedTimestamp) ? parsedTimestamp : Date.now();

    if (message.role === "custom" && message.customType === "nova_studio.attention") {
      hydrated.push({
        id: stableId(message.entryId, timestamp),
        entryId: message.entryId,
        role: "notice",
        ...attentionMessage(messageText(message)),
        timestamp,
      });
      continue;
    }

    if (message.role === "custom" && message.customType === "agent_collaboration_context") {
      const details = message.details && typeof message.details === "object"
        ? message.details as Record<string, unknown>
        : {};
      pendingSourceAgentId = typeof details.sourceAgentId === "string" ? details.sourceAgentId : undefined;
      continue;
    }

    if (message.role === "custom" && message.customType === "agent_task_result") {
      const details = message.details && typeof message.details === "object"
        ? message.details as Record<string, unknown>
        : {};
      const formatted = formatAgentTaskResult(details);
      hydrated.push({
        id: stableId(message.entryId, timestamp),
        role: "agent_result",
        content: formatted.content,
        timestamp,
        authorLabel: formatted.agentId,
        sourceAgentId: formatted.agentId,
      });
      continue;
    }

    if (message.role === "custom" && message.customType === "agent_task_batch_completed") {
      hydrated.push({
        id: stableId(message.entryId, timestamp),
        role: "agent_batch",
        content: messageText(message),
        timestamp,
      });
      continue;
    }

    // Runtime remarks such as a turn stopped by the turn timeout belong in the transcript,
    // otherwise the abort looks like a crash.
    if (message.role === "custom" && message.customType === "turn_timeout") {
      hydrated.push({
        id: stableId(message.entryId, timestamp),
        role: "notice",
        content: messageText(message),
        timestamp,
      });
      continue;
    }

    // Facts retrieved for this request are part of the transcript: the memory card
    // explains which stored memories shaped the reply.
    if (message.role === "custom" && message.customType === "nova.memory_retrieval") {
      const content = messageText(message);
      if (content) {
        hydrated.push({
          id: stableId(message.entryId, timestamp),
          entryId: message.entryId,
          role: "memory",
          content,
          timestamp,
        });
      }
      continue;
    }

    if (message.role === "user") {
      const rawContent = messageText(message);
      if (!rawContent) continue;
      const { cleanContent, attachments } = parseAttachmentsFromContent(rawContent);
      hydrated.push({
        id: stableId(message.entryId, timestamp),
        entryId: message.entryId,
        role: "user",
        content: cleanContent,
        timestamp,
        attachments,
        sourceAgentId: pendingSourceAgentId,
      });
      pendingSourceAgentId = undefined;
      continue;
    }

    if (message.role === "assistant") {
      const response = { model: message.model, usage: message.usage };
      const failure = assistantFailure(message);
      if (failure) {
        hydrated.push({ id: stableId(message.entryId, timestamp), entryId: message.entryId, role: "notice", content: failure, timestamp });
      }
      if (!Array.isArray(message.content)) {
        const content = messageText(message);
        if (content) hydrated.push({ ...response, id: stableId(message.entryId, timestamp), entryId: message.entryId, feedback: message.entryId ? feedback[message.entryId] : undefined, role: "assistant", content, timestamp });
        continue;
      }

      let text = "";
      const flushText = () => {
        if (!text) return;
        hydrated.push({ ...response, id: stableId(message.entryId, timestamp), entryId: message.entryId, feedback: message.entryId ? feedback[message.entryId] : undefined, role: "assistant", content: text, timestamp });
        text = "";
      };
      for (const block of message.content) {
        if (block.type === "text" && typeof block.text === "string") {
          text += block.text;
        } else if (block.type === "thinking" && typeof block.thinking === "string") {
          flushText();
          hydrated.push({ ...response, id: stableId(message.entryId, timestamp), entryId: message.entryId, role: "thinking", content: block.thinking, timestamp });
        } else if (
          block.type === "toolCall" &&
          typeof block.id === "string" &&
          typeof block.name === "string"
        ) {
          flushText();
          pendingToolCalls.set(block.id, {
            id: block.id,
            name: block.name,
            args: block.arguments,
            status: "pending",
          });
        }
      }
      flushText();
      continue;
    }

    if (message.role === "toolResult" && message.toolCallId) {
      const pending = pendingToolCalls.get(message.toolCallId);
      const completed: ToolCall = {
        id: message.toolCallId,
        name: message.toolName ?? pending?.name ?? "tool",
        args: pending?.args,
        status: message.isError ? "error" : "done",
        result: { content: message.content, details: message.details },
      };
      pendingToolCalls.delete(message.toolCallId);
      hydrated.push({
        id: stableId(message.entryId ?? message.toolCallId, timestamp),
        role: "tool",
        content: "",
        timestamp,
        toolCalls: [completed],
      });
    }
  }

  for (const pending of pendingToolCalls.values()) {
    hydrated.push({
      id: stableId(pending.id, Date.now()),
      role: "tool",
      content: "",
      timestamp: Date.now(),
      toolCalls: [{ ...pending, status: "error" }],
    });
  }
  return hydrated;
}

export const useAgentStore = create<AgentStoreState>()((set, get) => ({
  agents: [],
  activeAgentId: null,
  availableModels: [],
  delegatedTasks: [],
  delegatedBatches: [],

  refreshAgentTasks: async () => {
    try {
      const snapshot = await listAgentTasks();
      set({
        delegatedTasks: snapshot.tasks,
        delegatedBatches: snapshot.batches,
      });
    } catch {
      // The hub registry lives in the Rust host; a transient failure just
      // leaves the previous snapshot in place.
    }
  },

  addAgent: (agent) =>
    set((s) => {
      const nextAgents = s.agents.some((existing) => existing.id === agent.id)
        ? s.agents.map((existing) =>
            existing.id === agent.id ? { ...existing, ...agent } : existing,
          )
        : [...s.agents, agent];
      return {
        agents: sortAgentsByCreatedAt(nextAgents),
        activeAgentId: agent.id === PERSONAL_AGENT_ID ? PERSONAL_AGENT_ID : s.activeAgentId,
      };
    }),

  syncAgents: (infos) =>
    set((s) => {
      const currentById = new Map(s.agents.map((agent) => [agent.id, agent]));
      const agents = sortAgentsByCreatedAt(infos.map((info) => {
        const current = currentById.get(info.id);
        return current
          ? mergeAgentInfo(current, info)
          : agentStateFromInfo(info);
      }));
      const personal = currentById.get(PERSONAL_AGENT_ID);
      if (personal && !agents.some((agent) => agent.id === PERSONAL_AGENT_ID)) agents.unshift(personal);
      return {
        agents,
        activeAgentId:
          agents.some((agent) => agent.id === PERSONAL_AGENT_ID) ? PERSONAL_AGENT_ID : null,
      };
    }),

  removeAgent: (id) =>
    set((s) => ({
      agents: s.agents.filter((a) => a.id !== id),
      activeAgentId:
        s.activeAgentId === id ? (s.agents[0]?.id ?? null) : s.activeAgentId,
    })),

  setActiveAgent: (id) => set({ activeAgentId: id }),

  setModelCatalog: (catalog) => set({ availableModels: flattenModelCatalog(catalog) }),

  updateAgent: (id, update) =>
    set((s) => ({
      agents: s.agents.map((a) => (a.id === id ? { ...a, ...update } : a)),
    })),

  getAgent: (id) => get().agents.find((a) => a.id === id),

  addUserMessage: (agentId, content, attachments) => {
    const msg: ChatMessage = {
      id: nextId(),
      role: "user",
      content,
      timestamp: Date.now(),
      attachments: attachments?.length ? attachments : undefined,
    };
    recordUserInteraction(msg.timestamp);
    const activityIso = new Date(msg.timestamp).toISOString();
    set((s) => ({
      agents: s.agents.map((a) =>
        a.id === agentId
          ? {
              ...a,
              messages: [...a.messages, msg],
              messageCount: Math.max(a.messageCount, a.messages.length + 1),
              lastActivityAt: laterIso(activityIso, a.lastActivityAt),
              outputSinceLastUserInput: 0,
            }
          : a,
      ),
    }));
  },

  finalizeAssistantMessage: (agentId, content) => {
    if (!content) return;
    const msg: ChatMessage = {
      id: nextId(),
      role: "assistant",
      content,
      timestamp: Date.now(),
    };
    const activityIso = new Date(msg.timestamp).toISOString();
    set((s) => ({
      agents: s.agents.map((a) =>
        a.id === agentId
          ? {
              ...a,
              messages: [...a.messages, msg],
              messageCount: Math.max(a.messageCount, a.messages.length + 1),
              lastActivityAt: laterIso(activityIso, a.lastActivityAt),
              streamingText: "",
              activeToolCalls: new Map(),
            }
          : a,
      ),
    }));
  },

  updateStatus: (id, status) =>
    set((s) => ({
      agents: s.agents.map((a) => (a.id === id ? { ...a, status } : a)),
    })),

  handleAgentEvent: (payload) => {
    const { agentId, event } = payload;

    if (event.type === "agent_created") {
      set((s) => {
        const existing = s.agents.find((agent) => agent.id === agentId);
        const nextAgent = existing
          ? mergeAgentInfo(existing, event.info)
          : agentStateFromInfo(event.info);
        return {
          agents: sortAgentsByCreatedAt(
            existing
              ? s.agents.map((agent) =>
                  agent.id === agentId ? nextAgent : agent,
                )
              : [...s.agents, nextAgent],
          ),
          activeAgentId: agentId === PERSONAL_AGENT_ID ? PERSONAL_AGENT_ID : s.activeAgentId,
        };
      });
      return;
    }

    if (event.type === "agent_removed") {
      set((s) => {
        const agents = s.agents.filter((agent) => agent.id !== agentId);
        return {
          agents,
          activeAgentId:
            s.activeAgentId === agentId
              ? (agents[0]?.id ?? null)
              : s.activeAgentId,
        };
      });
      return;
    }

    if (event.type === "agent_name_update") {
      set((s) => ({
        agents: s.agents.map((agent) =>
          agent.id === agentId ? { ...agent, name: event.name } : agent,
        ),
      }));
      return;
    }

    if (event.type === "tool_permission_requested") {
      set((s) => ({
        agents: s.agents.map((agent) =>
          agent.id === agentId
            ? {
                ...agent,
                pendingPermission: {
                  toolCallId: event.toolCallId,
                  toolName: event.toolName,
                  args: event.args,
                  timeoutMs: event.timeoutMs,
                },
              }
            : agent,
        ),
      }));
      return;
    }

    if (event.type === "tool_permission_resolved") {
      set((s) => ({
        agents: s.agents.map((agent) =>
          agent.id === agentId && agent.pendingPermission?.toolCallId === event.toolCallId
            ? { ...agent, pendingPermission: null }
            : agent,
        ),
      }));
      return;
    }

    if (event.type === "tool_permission_mode_changed") {
      set((s) => ({
        agents: s.agents.map((agent) =>
          agent.id === agentId ? { ...agent, toolPermissionMode: event.mode } : agent,
        ),
      }));
      return;
    }

    if (event.type === "agent_delegated_task") {
      void get().refreshAgentTasks();
      set((s) => ({
        agents: s.agents.map((agent) => agent.id === agentId
          ? {
              ...agent,
              messages: [...agent.messages, {
                id: nextId(),
                role: "user",
                content: event.task,
                timestamp: Date.now(),
                sourceAgentId: event.sourceAgentId,
              }],
              messageCount: Math.max(agent.messageCount, agent.messages.length + 1),
            }
          : agent),
      }));
      return;
    }

    if (event.type === "agent_task_result") {
      void get().refreshAgentTasks();
      const details = event.result;
      const formatted = formatAgentTaskResult(details);
      // Non-intrusive toast for background results; skip when the user is
      // already looking at this agent's conversation.
      if (get().activeAgentId !== agentId) {
        const agent = get().agents.find((candidate) => candidate.id === agentId);
        const status = typeof details.status === "string" ? details.status : "completed";
        useNotificationStore.getState().push({
          agentId,
          agentName: agent?.name ?? "子 Agent",
          status: status === "completed" || status === "error" || status === "stopped" || status === "orphaned"
            ? (status as AgentNotificationStatus)
            : "completed",
          detail: typeof details.summary === "string" && details.summary
            ? details.summary
            : typeof details.error === "string" && details.error
              ? details.error
              : typeof details.delegatedTask === "string"
                ? details.delegatedTask
                : "",
        });
      }
      set((s) => ({
        agents: s.agents.map((agent) => {
          if (agent.id !== agentId) return agent;
          const duplicate = agent.messages.some(
            (message) => message.role === "agent_result" && message.content === formatted.content && message.authorLabel === formatted.agentId,
          );
          if (duplicate) return agent;
          return {
            ...agent,
            messages: [...agent.messages, {
              id: nextId(),
              role: "agent_result",
              content: formatted.content,
              timestamp: Date.now(),
              authorLabel: formatted.agentId,
              sourceAgentId: formatted.agentId,
            }],
            messageCount: Math.max(agent.messageCount, agent.messages.length + 1),
          };
        }),
      }));
      return;
    }

    if (
      event.type === "response" &&
      event.command === "get_execution_traces" &&
      event.success &&
      Array.isArray(event.data?.traces)
    ) {
      const executionTraces = event.data.traces as ExecutionTrace[];
      set((s) => ({
        agents: s.agents.map((agent) => agent.id === agentId ? { ...agent, executionTraces } : agent),
      }));
      return;
    }

    if (
      event.type === "response" &&
      event.command === "get_context_snapshot" &&
      event.success &&
      event.data &&
      typeof event.data.systemPrompt === "string"
    ) {
      const contextSnapshot = event.data as unknown as ContextSnapshot;
      set((s) => ({
        agents: s.agents.map((agent) => agent.id === agentId ? { ...agent, contextSnapshot } : agent),
      }));
      return;
    }

    if (
      event.type === "response" &&
      event.command === "get_messages" &&
      event.success
    ) {
      const messages = Array.isArray(event.data?.messages)
        ? (event.data.messages as PersistedRpcMessage[])
        : [];
      const feedback = event.data?.feedback && typeof event.data.feedback === "object"
        ? event.data.feedback as Record<string, "up" | "down">
        : {};
      set((s) => ({
        agents: s.agents.map((agent) => {
          if (agent.id !== agentId) return agent;
          // A newly spawned agent asks for history before its first prompt.
          // That empty response can arrive after the optimistic user message,
          // so never replace messages already rendered.
          if (messages.length === 0 && agent.messages.length > 0 && !agentId.startsWith("agent-bot-")) return agent;
          const hydrated = hydrateMessages(messages, feedback);
          const before = typeof event.data?.before === "string" ? event.data.before : undefined;
          const overlap = agent.historyExpanded && before && hydrated.length
            ? agent.messages.findIndex((item) => item.id === hydrated[0].id) : -1;
          if (overlap > 0) hydrated.unshift(...agent.messages.slice(0, overlap));
          const persistedResultKeys = new Set(
            hydrated
              .filter((message) => message.role === "agent_result" || message.role === "agent_batch")
              .map((message) => `${message.authorLabel ?? ""}\u001f${message.content}`),
          );
          const liveResultsMissingFromSnapshot = agent.messages.filter(
            (message) => (message.role === "agent_result" || message.role === "agent_batch")
              && (!before || !message.id.startsWith("h-"))
              && !persistedResultKeys.has(`${message.authorLabel ?? ""}\u001f${message.content}`),
          );
          const reconciled = liveResultsMissingFromSnapshot.length > 0
            ? [...hydrated, ...liveResultsMissingFromSnapshot].sort((left, right) => left.timestamp - right.timestamp)
            : hydrated;
          const lastMessageAt = reconciled.length > 0
            ? new Date(reconciled[reconciled.length - 1].timestamp).toISOString()
            : agent.lastActivityAt;
          return {
            ...agent,
            historyBefore: overlap >= 0 ? agent.historyBefore : before,
            historyExpanded: overlap >= 0,
            messages: reconciled,
            messageCount: Math.max(agent.messageCount, reconciled.length),
            lastActivityAt: laterIso(lastMessageAt, agent.lastActivityAt),
          };
        }),
      }));
      return;
    }

    if (
      event.type === "response" &&
      event.command === "get_state" &&
      event.success &&
      event.data?.model
    ) {
      const m = event.data.model as Record<string, unknown>;
      const meta: ModelMeta = {
        id: String(m.id ?? ""),
        provider: m.provider === undefined ? undefined : String(m.provider),
        name: String(m.name ?? ""),
        contextWindow: Number(m.contextWindow ?? 0),
        maxTokens: Number(m.maxTokens ?? 0),
        reasoning: Boolean(m.reasoning),
        images: Array.isArray(m.input) ? (m.input as string[]).includes("image") : Boolean(m.images),
      };
      const autoCompactionEnabled = Boolean(event.data.autoCompactionEnabled ?? true);
      const toolPermissionMode = event.data.toolPermissionMode;
      set((s) => ({
        agents: s.agents.map((agent) =>
          agent.id === agentId
            ? {
                ...agent,
                modelMeta: meta,
                autoCompactionEnabled,
                ...(toolPermissionMode === "ask" || toolPermissionMode === "edits" || toolPermissionMode === "allow"
                  ? { toolPermissionMode }
                  : {}),
              }
            : agent,
        ),
      }));
      return;
    }

    if (
      event.type === "response" &&
      event.command === "get_tool_permission_mode" &&
      event.success &&
      event.data
    ) {
      const mode = event.data.mode;
      if (mode !== "ask" && mode !== "edits" && mode !== "allow") return;
      set((s) => ({
        agents: s.agents.map((agent) =>
          agent.id === agentId ? { ...agent, toolPermissionMode: mode } : agent,
        ),
      }));
      return;
    }

    if (
      event.type === "response" &&
      event.command === "get_session_stats" &&
      event.success &&
      event.data
    ) {
      const d = event.data as Record<string, unknown>;
      const cu = d.contextUsage as Record<string, unknown> | undefined;
      const tokens = (d.tokens ?? {}) as Record<string, unknown>;
      const sessionUsage: SessionUsage | null =
        typeof tokens.input === "number" ||
        typeof tokens.output === "number" ||
        typeof tokens.cacheRead === "number" ||
        typeof tokens.cacheWrite === "number"
          ? {
              input: Number(tokens.input ?? 0),
              output: Number(tokens.output ?? 0),
              cacheRead: Number(tokens.cacheRead ?? 0),
              cacheWrite: Number(tokens.cacheWrite ?? 0),
              total: Number(tokens.total ?? 0),
              cost: Number(d.cost ?? 0),
              statistics: typeof d.startedAt === "string" ? {
                sessionId: String(d.sessionId ?? ""),
                startedAt: d.startedAt,
                endedAt: typeof d.endedAt === "string" ? d.endedAt : undefined,
                durationMs: Number(d.durationMs ?? 0),
                turns: Number(d.turns ?? 0),
                lastActivityAt: String(d.lastActivityAt ?? d.startedAt),
                toolCallDistribution: (d.toolCallDistribution ?? {}) as Record<string, number>,
                memoryWrites: Number(d.memoryWrites ?? 0),
              } : undefined,
            }
          : null;
      set((s) => ({
        agents: s.agents.map((agent) => {
          if (agent.id !== agentId) return agent;
          if (!cu) return { ...agent, contextUsage: null, sessionUsage, liveUsage: null };
          const totalTokens = cu.tokens != null ? Number(cu.tokens) : null;
          const contextWindow = Number(cu.contextWindow ?? 0);
          const percent = cu.percent != null ? Number(cu.percent) : null;
          // Calculate tool result tokens from messages
          let toolResultTokens = 0;
          let visibleMessageTokens = 0;
          for (const msg of agent.messages) {
            const est = Math.ceil(msg.content.length / 4);
            visibleMessageTokens += est;
            if (msg.role === "tool") toolResultTokens += est;
          }
          // System prompt + skills = total input - visible messages
          const systemPromptTokens = totalTokens != null
            ? Math.max(0, totalTokens - visibleMessageTokens)
            : 0;
          return {
            ...agent,
            contextUsage: { tokens: totalTokens, contextWindow, percent, toolResultTokens, systemPromptTokens },
            sessionUsage,
            liveUsage: null,
          };
        }),
      }));
      return;
    }

    // `get_available_models` responses are intentionally ignored: that RPC
    // reports the agent's full resolvable set (including built-in catalog
    // entries), while the app's model directory is defined solely by the
    // providers/models the user configured. The catalog is refreshed instead.

    const parsed = parseAgentEvent(event);
    if (parsed.kind === "turn_lifecycle" && parsed.phase === "end" && parsed.usage) {
      recordTokenUsage(parsed.usage);
    }
    set((s) => {
      let changed = false;
      const agents = s.agents.map((agent) => {
        if (agent.id !== agentId) return agent;
        let next = applyEvent(agent, parsed);
        // Live token usage streamed during the current turn
        if (event.type === "message_update") {
          const msg = event.message as Record<string, unknown> | undefined;
          const usage = (msg?.usage ?? {}) as Record<string, unknown>;
          if (typeof usage.input === "number" || typeof usage.output === "number") {
            next = {
              ...next,
              liveUsage: {
                input: Number(usage.input ?? 0),
                output: Number(usage.output ?? 0),
                cacheRead: Number(usage.cacheRead ?? 0),
                cacheWrite: Number(usage.cacheWrite ?? 0),
              },
            };
          }
        }
        if (next !== agent) changed = true;
        return next;
      });
      // 事件没有真正改变状态时不要替换 agents 数组。订阅它的组件虽然仍会被通知，
      // 但选择器会拿到同一个引用，于是跳过重渲染。流式过程中这类空转事件不少
      // （例如 toolcall_delta，一秒能来几十次），每次都会白白重渲染整个 Shell。
      return changed ? { agents } : {};
    });

    // Refresh context usage after each turn completes
    if (event.type === "message_end" || event.type === "turn_end" || event.type === "agent_settled") {
      const activityIso = new Date().toISOString();
      set((s) => ({
        agents: s.agents.map((agent) =>
          agent.id === agentId
            ? { ...agent, lastActivityAt: laterIso(activityIso, agent.lastActivityAt) }
            : agent,
        ),
      }));
    }
    if (event.type === "turn_end" || event.type === "agent_settled") {
      void requestSessionStats(agentId);
    }
  },
}));

// ─── Pure reducer for applying a parsed event to an agent ───

function applyEvent(agent: AgentState, event: ParsedEvent): AgentState {
  switch (event.kind) {
    case "stream_delta": {
      if (event.streamType === "text" && event.delta) {
        return { ...agent, streamingText: agent.streamingText + event.delta };
      }
      if (event.streamType === "thinking") {
        if (event.phase === "start") return { ...agent, streamingThinking: "" };
        if (event.delta) {
          return { ...agent, streamingThinking: agent.streamingThinking + event.delta };
        }
        if (event.phase === "end" && agent.streamingThinking) {
          return {
            ...agent,
            messages: [...agent.messages, {
              id: nextId(),
              role: "thinking",
              responseId: agent.currentResponseId,
              content: agent.streamingThinking,
              timestamp: Date.now(),
            }],
            streamingThinking: "",
          };
        }
      }
      return agent;
    }

    case "message_lifecycle": {
      if (event.phase === "start") {
        if (event.message?.role === "custom") return agent;
        if (event.message?.role === "assistant") {
          return { ...agent, currentResponseId: nextId(), status: "streaming" };
        }
        return { ...agent, status: "streaming" as const };
      }
      if (event.phase === "end") {
        const lifecycleMessage = event.message;
        if (
          lifecycleMessage?.role === "custom" &&
          lifecycleMessage.customType === "agent_task_result"
        ) {
          const details = lifecycleMessage.details && typeof lifecycleMessage.details === "object"
            ? lifecycleMessage.details as Record<string, unknown>
            : {};
          const formatted = formatAgentTaskResult(details);
          const duplicate = agent.messages.some(
            (message) => message.role === "agent_result" && message.content === formatted.content && message.authorLabel === formatted.agentId,
          );
          if (duplicate) return agent;
          return {
            ...agent,
            messages: [...agent.messages, {
              id: nextId(),
              role: "agent_result",
              content: formatted.content,
              timestamp: Date.now(),
              authorLabel: formatted.agentId,
            }],
            messageCount: Math.max(agent.messageCount, agent.messages.length + 1),
          };
        }
        if (
          lifecycleMessage?.role === "custom" &&
          lifecycleMessage.customType === "agent_task_batch_completed"
        ) {
          const content = messageText(lifecycleMessage as PersistedRpcMessage);
          const duplicate = agent.messages.some(
            (message) => message.role === "agent_batch" && message.content === content,
          );
          if (duplicate) return agent;
          return {
            ...agent,
            messages: [...agent.messages, {
              id: nextId(),
              role: "agent_batch",
              content,
              timestamp: Date.now(),
            }],
            messageCount: Math.max(agent.messageCount, agent.messages.length + 1),
          };
        }
        if (lifecycleMessage?.role === "custom" && lifecycleMessage.customType === "turn_timeout") {
          const content = messageText(lifecycleMessage as PersistedRpcMessage);
          if (agent.messages.some((message) => message.role === "notice" && message.content === content)) {
            return agent;
          }
          return {
            ...agent,
            messages: [...agent.messages, {
              id: nextId(),
              role: "notice" as const,
              content,
              timestamp: Date.now(),
            }],
            messageCount: Math.max(agent.messageCount, agent.messages.length + 1),
          };
        }
        if (lifecycleMessage?.role === "custom" && lifecycleMessage.customType === "nova.memory_retrieval") {
          const content = messageText(lifecycleMessage as PersistedRpcMessage);
          if (!content) return agent;
          if (agent.messages.some((message) => message.role === "memory" && message.content === content)) {
            return agent;
          }
          return {
            ...agent,
            messages: [...agent.messages, {
              id: nextId(),
              role: "memory" as const,
              content,
              timestamp: Date.now(),
            }],
            messageCount: Math.max(agent.messageCount, agent.messages.length + 1),
          };
        }
        const responseId = agent.currentResponseId;
        const response = lifecycleMessage as PersistedRpcMessage | undefined;
        const metadata = { model: response?.model, usage: response?.usage, entryId: response?.entryId, responseId };
        if (responseId && response?.role === "assistant") {
          agent = {
            ...agent,
            currentResponseId: undefined,
            messages: agent.messages.map(m => m.responseId === responseId ? { ...m, ...metadata } : m),
          };
        }
        const text = extractAssistantText(event.message);

        // Check for provider error (e.g. 400 from model API)
        const msg = event.message;
        const stopReason = msg ? (msg as Record<string, unknown>).stopReason : undefined;
        const errorMessage = msg ? (msg as Record<string, unknown>).errorMessage : undefined;
        const isError = stopReason === "error" && errorMessage;

        const displayText = text || (msg ? assistantFailure(msg) : null);

        if (displayText) {
          // Deduplicate: agent may send message_end twice with the same content.
          // If the last message already has identical content, skip adding.
          const lastMsg = agent.messages[agent.messages.length - 1];
          const isDuplicate =
            lastMsg?.role === "assistant" && lastMsg.content === displayText && !responseId;
          if (isDuplicate) {
            return { ...agent, streamingText: "" };
          }
          return {
            ...agent,
            messages: [
              ...agent.messages,
              {
                id: nextId(),
                role: "assistant",
                ...metadata,
                content: displayText,
                timestamp: Date.now(),
              },
            ],
            messageCount: Math.max(agent.messageCount, agent.messages.length + 1),
            streamingText: "",
            status: isError ? ("error" as const) : agent.status,
          };
        }
        return { ...agent, streamingText: "" };
      }
      return agent;
    }

    case "tool_execution": {
      const calls = new Map(agent.activeToolCalls);
      if (event.phase === "start") {
        calls.set(event.toolCallId, {
          id: event.toolCallId,
          name: event.toolName,
          args: event.args,
          status: "running",
        });
        return { ...agent, activeToolCalls: calls };
      }
      if (event.phase === "end") {
        const existing = calls.get(event.toolCallId);
        if (existing) {
          const completed: ToolCall = {
            ...existing,
            status: event.isError ? "error" : "done",
            result: event.result,
          };
          calls.delete(event.toolCallId);
          return {
            ...agent,
            activeToolCalls: calls,
            messages: [...agent.messages, {
              id: nextId(),
              role: "tool",
              content: "",
              timestamp: Date.now(),
              toolCalls: [completed],
            }],
          };
        }
        return { ...agent, activeToolCalls: calls };
      }
      return agent;
    }

    case "agent_status": {
      if (event.status === "settled") {
        // Scheduled run outcomes are persisted by the backend subscriber.
        // Flush any remaining streaming text
        if (agent.streamingText) {
          return {
            ...agent,
            status: "idle" as const,
            messages: [
              ...agent.messages,
              {
                id: nextId(),
                role: "assistant",
                content: agent.streamingText,
                timestamp: Date.now(),
              },
            ],
            messageCount: Math.max(agent.messageCount, agent.messages.length + 1),
            streamingText: "",
            activeToolCalls: new Map(),
          };
        }
        return {
          ...agent,
          status: "idle" as const,
          streamingText: "",
          activeToolCalls: new Map(),
        };
      }
      return agent;
    }

    case "turn_lifecycle": {
      if (event.phase === "end") {
        const turnOutput = event.usage?.output ?? 0;
        return {
          ...agent,
          activeToolCalls: new Map(),
          lastTurnUsage: event.usage ?? null,
          outputSinceLastUserInput: agent.outputSinceLastUserInput + turnOutput,
        };
      }
      return agent;
    }

    case "response": {
      if (!event.success) {
        return { ...agent, status: "error" as const };
      }
      if (event.command === "abort") {
        return { ...agent, status: "idle", streamingText: "", streamingThinking: "", activeToolCalls: new Map(), pendingPermission: null };
      }
      return agent;
    }

    default:
      return agent;
  }
}

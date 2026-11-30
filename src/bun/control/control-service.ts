import {
  ActivityState,
  isMcpEnabled,
  type AgentInboxState,
  type AgentPendingMessageView,
  type AppConfig,
  type PaneNodeState,
  type PaneTabKind,
  type SourceRepo,
  type TempestWorkspace,
} from "../../shared/ipc-types";
import type { SessionActivitySnapshot, SessionActivityTracker } from "../hooks/session-activity-tracker";
import type { PtyManager } from "../pty-manager";
import type { SessionManager } from "../session-manager";
import type { SessionStateManager } from "../session-state-manager";
import { stripAnsi, tailLines } from "./ansi-strip";
import { DEFAULT_USER_TYPING_GRACE_MS, UserInputTracker } from "./user-input-tracker";
import {
  agentKindToPaneTabKind,
  ControlError,
  ControlExitCode,
  defaultAgentLabel,
  isAgentKind,
  type ActivityCapabilities,
  type AgentActivityLabel,
  type AgentInboxMessage,
  type AgentKind,
  type ControlAgentInfo,
  type ControlRepoInfo,
  type ControlWorkspaceInfo,
  type CreateWorkspaceParams,
  type CreateWorkspaceResult,
  type GetAgentMessagesParams,
  type GetAgentMessagesResult,
  type IncomingAgentMessage,
  type LaunchAgentParams,
  type LaunchAgentResult,
  type ReadAgentOutputParams,
  type ReadAgentOutputResult,
  type SendAgentMessageParams,
  type SendAgentMessageResult,
  type WaitAgentParams,
  type WaitAgentResult,
  type WaitTarget,
  type WhoamiResult,
} from "./types";

const DEFAULT_PTY_COLS = 120;
const DEFAULT_PTY_ROWS = 36;
// Kept below Bun.serve's 10s default idleTimeout for Unix sockets.
const DEFAULT_WAIT_SLICE_MS = 8_000;
const MAX_WAIT_SLICE_MS = 8_000;
const RECENT_WAITER_GRACE_MS = 2_500;
const DEFAULT_SUBMIT_DELAY_MS = 50;
const MIN_BRACKETED_PASTE_SUBMIT_DELAY_MS = 120;
const MAX_SUBMIT_DELAY_MS = 600;
const MAX_INBOX_MESSAGES = 50;
const MAX_PENDING_QUEUE_MESSAGES = 100;

export interface ControlWorkspaceManagerLike {
  getRepos(): SourceRepo[];
  getWorkspaces(repoId: string): TempestWorkspace[];
  getAllWorkspaces(): TempestWorkspace[];
  getConfig(): AppConfig;
  createWorkspace(
    repoId: string,
    name: string,
    branch?: string,
    useExistingBranch?: boolean,
  ): Promise<{ success: boolean; error?: string; workspace?: TempestWorkspace }>;
}

export interface OpenTerminalTabPayload {
  workspacePath: string;
  tab: {
    id: string;
    kind: PaneTabKind;
    label: string;
    terminalId: string;
    prestarted: boolean;
  };
  focus?: boolean;
}

export interface ControlServiceDeps {
  workspaceManager: ControlWorkspaceManagerLike;
  sessionManager: SessionManager;
  ptyManager: PtyManager;
  sessionStateManager: SessionStateManager;
  activityTracker: SessionActivityTracker;
  scrollbackCache: Map<string, { scrollback: string; cwd?: string }>;
  getMcpConnection: () => { port: number; token: string } | null;
  openTerminalTab: (payload: OpenTerminalTabPayload) => void;
  /** Called whenever an agent tab's pending deferred-message inbox changes. */
  onAgentInboxChanged?: (state: AgentInboxState) => void;
  readWebviewTerminalOutput?: (params: {
    terminalId: string;
    lines: number;
    raw?: boolean;
  }) => Promise<{ ok: boolean; lines?: string[]; text?: string; error?: string } | null>;
  getControlInfoPath?: () => string | null;
  /**
   * Called whenever a terminal's durable agent-control state changes
   * (registration, parent/sender links, inbox, queued messages).
   */
  persistTerminalRecord?: (terminalId: string, record: PersistedTerminalRecord) => void;
  /** Delay between writing text and sending `\r` to submit in TUI agents. */
  submitDelayMs?: number;
  /** Quiet window (ms) after the user's last keystroke before auto-delivering queued replies. */
  userTypingGraceMs?: number;
}

interface QueuedMessage {
  formattedText: string;
  rawText: string;
  fromAgentId?: string;
  queuedAt: number;
  inboxMessageId?: string;
  enter: boolean;
}

interface AgentRecord {
  id: string;
  kind: AgentKind;
  label: string;
  workspacePath: string;
  parentAgentId?: string;
  lastSenderAgentId?: string;
  createdAt: string;
  hooksActive?: boolean;
  hooksDisabledReason?: string;
  /** Set after launch-with-prompt or send-with-enter so wait doesn't race on session_start / stale idle. */
  pendingTurnAfterSeq?: number;
  /** Set when human input was buffered & replayed right after an agent submit so the agent's own `user_prompt` hook doesn't clear the user's draft. */
  preserveDraftOnNextUserPrompt?: boolean;
  exited: boolean;
  exitCode?: number;
  queuedMessages: QueuedMessage[];
  /** Bounded ring buffer of recent non-raw incoming messages so lost PTY pastes remain retrievable. */
  inbox: AgentInboxMessage[];
}

/**
 * What is kept about a terminal outside the app process (in tempest-ptyd) so
 * agent control still works for sessions that outlive an app restart.
 */
export type PersistedTerminalRecord =
  | { agent: false; kind: string; workspacePath?: string; cwd?: string }
  | {
      agent: true;
      kind: AgentKind;
      label: string;
      workspacePath: string;
      parentAgentId?: string;
      lastSenderAgentId?: string;
      createdAt: string;
      hooksActive?: boolean;
      hooksDisabledReason?: string;
      queuedMessages: QueuedMessage[];
      inbox: AgentInboxMessage[];
    };

interface ActiveWaiter {
  targetId: string;
  callerAgentId?: string;
  waitFor: WaitTarget;
  signal?: AbortSignal;
  resolve: (result: WaitAgentResult) => void;
  cleanup: () => void;
}

interface PendingWaiterMessage {
  targetCallerId: string;
  senderId: string;
  incoming: IncomingAgentMessage;
  formattedText: string;
  inboxMessageId?: string;
  timer: ReturnType<typeof setTimeout>;
}

interface PendingHookStatus {
  hooksActive: boolean;
  hooksDisabledReason?: string;
  recordedAt: number;
}

function activityStateToLabel(state: ActivityState | undefined): AgentActivityLabel {
  if (state === ActivityState.Working) return "working";
  if (state === ActivityState.NeedsInput) return "needs_input";
  if (state === ActivityState.Idle) return "idle";
  return "unknown";
}

export function computeActivityCapabilities(
  kind: AgentKind,
  hooksActive?: boolean,
  hooksDisabledReason?: string,
): ActivityCapabilities {
  switch (kind) {
    case "claude":
      if (hooksActive === false) {
        return {
          working: false,
          idle: false,
          needsInput: false,
          reason: hooksDisabledReason ?? "Claude hooks were not enabled for this session",
        };
      }
      return { working: true, idle: true, needsInput: true };

    case "codex":
      if (hooksActive === false) {
        return {
          working: false,
          idle: false,
          needsInput: false,
          reason:
            hooksDisabledReason ??
            "Codex launched without Tempest hooks (older Codex CLI, hook probe failed, or codexArgs overrides hooks)",
        };
      }
      return { working: true, idle: true, needsInput: true };

    case "antigravity":
      if (hooksActive === false) {
        return {
          working: false,
          idle: false,
          needsInput: false,
          reason:
            hooksDisabledReason ??
            "Antigravity launched without Tempest hooks (injected directory did not sort after workspace path)",
        };
      }
      return {
        working: true,
        idle: true,
        needsInput: false,
        limitations: [
          "Antigravity (agy) has no permission-prompt hook; pending approvals appear as working",
        ],
      };

    case "pi":
      return {
        working: false,
        idle: false,
        needsInput: false,
        reason:
          "Pi does not emit turn-completion or permission hooks (Tempest only receives session_start for resume)",
      };
  }
}

interface SenderHeaderInfo {
  id: string;
  kind: AgentKind;
  workspaceName?: string;
}

export function formatLaunchPromptWithHeader(
  prompt: string,
  sender: SenderHeaderInfo,
  includeMcpReplyHint = true,
): string {
  const wsPart = sender.workspaceName ? ` (workspace: ${sender.workspaceName})` : "";
  const replyInstr = includeMcpReplyHint
    ? `call the reply_to_agent MCP tool (works inside sandboxes) or run: tempest agent reply "<message>" / tempest agent send ${sender.id} "<message>"`
    : `run: tempest agent reply "<message>" or tempest agent send ${sender.id} "<message>"`;
  return [
    `[Tempest message from ${sender.kind} agent ${sender.id}${wsPart}]`,
    `[To reply back to this agent, ${replyInstr}]`,
    "",
    prompt,
  ].join("\n");
}

export function formatSendMessageWithHeader(
  message: string,
  sender: SenderHeaderInfo,
  includeMcpReplyHint = true,
): string {
  const wsPart = sender.workspaceName ? `, workspace: ${sender.workspaceName}` : "";
  const replyInstr = includeMcpReplyHint
    ? `reply with reply_to_agent MCP tool or: tempest agent reply "<message>" / tempest agent send ${sender.id} "<message>"`
    : `reply with: tempest agent reply "<message>" or tempest agent send ${sender.id} "<message>"`;
  const header = `[Tempest message from ${sender.kind} agent ${sender.id}${wsPart} — ${replyInstr}]`;
  if (message.includes("\n") || message.includes("\r")) {
    return `${header}\n${message}`;
  }
  return `${header}: ${message}`;
}

/**
 * Strip ANSI/CSI/OSC escape sequences (including bracketed-paste end `ESC[201~`)
 * and C0/DEL control bytes from non-raw messages while preserving tabs and newlines.
 */
export function sanitizeNonRawMessage(text: string): string {
  const withoutAnsi = stripAnsi(text);
  const normalized = withoutAnsi.replace(/\r\n?/g, "\n");
  // Keep \t (0x09) and \n (0x0A); strip all other C0 controls, ESC (0x1B), and DEL (0x7F).
  return normalized.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");
}

export class ControlService {
  private readonly deps: ControlServiceDeps;
  private readonly submitDelayMs: number;
  private readonly agentRecords = new Map<string, AgentRecord>();
  private readonly nonAgentTerminalIds = new Set<string>();
  private readonly pendingHookStatuses = new Map<string, PendingHookStatus[]>();
  private readonly activeWaiters = new Map<string, Set<ActiveWaiter>>();
  /** Tracks recent wait calls so replies arriving in the brief gap between wait slices still wake the waiter. */
  private readonly recentWaiterByPair = new Map<string, number>();
  private readonly pendingWaiterMessages = new Map<string, PendingWaiterMessage[]>();
  /** Per-terminal write serialization so concurrent sends cannot interleave text and `\r`. */
  private readonly ptyWriteChains = new Map<string, Promise<unknown>>();
  /** Tracks live human keyboard input per terminal so replies never cut off mid-sentence typing. */
  private readonly userInputTracker: UserInputTracker;
  private readonly deferredFlushTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly flushingTerminals = new Set<string>();
  /** Buffers human keystrokes arriving during an active agent paste→Enter delay so they land cleanly after `\r`. */
  private readonly activePasteBuffers = new Map<string, { chunks: string[]; interrupted: boolean }>();
  /** Tracks sends waiting in `ptyWriteChains` so total pending capacity (queued + held + in-flight) is bounded. */
  private readonly inFlightSendCount = new Map<string, number>();
  /** Monotonic per-terminal inbox state versions so hydration never overwrites newer pushes. */
  private readonly inboxVersions = new Map<string, number>();
  private readonly unsubscribeActivity: () => void;

  constructor(deps: ControlServiceDeps) {
    this.deps = deps;
    this.submitDelayMs = deps.submitDelayMs ?? DEFAULT_SUBMIT_DELAY_MS;
    this.userInputTracker = new UserInputTracker({
      graceMs: deps.userTypingGraceMs ?? DEFAULT_USER_TYPING_GRACE_MS,
    });
    this.unsubscribeActivity = this.deps.activityTracker.onEvent((event, snapshot) => {
      this.handleActivityEvent(event.pid, event.eventType, snapshot);
    });
  }

  dispose(): void {
    this.unsubscribeActivity();
    for (const set of this.activeWaiters.values()) {
      for (const waiter of set) {
        waiter.cleanup();
      }
    }
    this.activeWaiters.clear();
    for (const list of this.pendingWaiterMessages.values()) {
      for (const item of list) clearTimeout(item.timer);
    }
    this.pendingWaiterMessages.clear();
    for (const timer of this.deferredFlushTimers.values()) {
      clearTimeout(timer);
    }
    this.deferredFlushTimers.clear();
    this.flushingTerminals.clear();
    this.activePasteBuffers.clear();
    this.inFlightSendCount.clear();
    this.inboxVersions.clear();
    this.userInputTracker.clear();
    this.recentWaiterByPair.clear();
    this.ptyWriteChains.clear();
  }

  /**
   * Coordinated entry point for all human terminal input (webview keyboard/paste
   * and Tempest Remote). Updates `UserInputTracker` immediately and, if an agent
   * paste→Enter delay is currently in flight on this terminal, briefly holds the
   * user's keystrokes until `\r` finishes so they land cleanly at the next prompt
   * instead of mixing into the agent's paste.
   */
  handleHumanTerminalInput(terminalId: string, data: string): void {
    this.recordUserTerminalInput(terminalId, data);
    const activeBuffer = this.activePasteBuffers.get(terminalId);
    if (activeBuffer) {
      // Ctrl-C interrupts immediately: abort the pending paste Enter and flush
      // any already-buffered keystrokes + this chunk in exact keystroke order.
      if (data.includes("\x03")) {
        activeBuffer.interrupted = true;
        this.activePasteBuffers.delete(terminalId);
        const flushed = activeBuffer.chunks.join("") + data;
        activeBuffer.chunks.length = 0;
        this.deps.ptyManager.write(terminalId, flushed);
        return;
      }
      activeBuffer.chunks.push(data);
      return;
    }
    this.deps.ptyManager.write(terminalId, data);
  }

  /**
   * Called whenever a human sends raw terminal input (webview keyboard / paste
   * or Tempest Remote). Used to defer incoming agent replies while the user is
   * actively typing or has an unsent draft in the prompt box.
   */
  recordUserTerminalInput(terminalId: string, data: string): void {
    if (!terminalId || typeof data !== "string" || data.length === 0) return;
    const wasTyping = this.userInputTracker.isActivelyTyping(terminalId);
    const { clearedDraft, state } = this.userInputTracker.recordInput(terminalId, data);
    const nowTyping = this.userInputTracker.isActivelyTyping(terminalId);
    const record = this.agentRecords.get(terminalId);
    if (state.draftDirty) {
      this.cancelDeferredFlush(terminalId);
      if (record && record.queuedMessages.length > 0 && !wasTyping && nowTyping) {
        this.emitAgentInboxChanged(terminalId);
      }
      return;
    }
    if (record && record.queuedMessages.length > 0 && (clearedDraft || !state.draftDirty)) {
      this.scheduleDeferredFlush(terminalId);
      if (wasTyping !== nowTyping || clearedDraft) {
        this.emitAgentInboxChanged(terminalId);
      }
    }
  }

  /** Record whether hooks were injected during a UI-side command build. */
  recordPendingHookStatus(
    workspacePath: string,
    kind: AgentKind,
    hooksActive: boolean,
    hooksDisabledReason?: string,
  ): void {
    const now = Date.now();
    this.pruneExpiredPendingHookStatuses(now);
    const key = `${kind}\0${workspacePath}`;
    const queue = this.pendingHookStatuses.get(key) ?? [];
    queue.push({
      hooksActive,
      hooksDisabledReason,
      recordedAt: now,
    });
    this.pendingHookStatuses.set(key, queue);
  }

  private pruneExpiredPendingHookStatuses(now: number): void {
    for (const [key, queue] of this.pendingHookStatuses) {
      const fresh = queue.filter((entry) => now - entry.recordedAt <= 30_000);
      if (fresh.length === 0) this.pendingHookStatuses.delete(key);
      else if (fresh.length !== queue.length) this.pendingHookStatuses.set(key, fresh);
    }
  }

  private consumePendingHookStatus(
    workspacePath: string,
    kind: AgentKind,
  ): { hooksActive?: boolean; hooksDisabledReason?: string } {
    const now = Date.now();
    const key = `${kind}\0${workspacePath}`;
    const queue = this.pendingHookStatuses.get(key);
    if (!queue || queue.length === 0) return {};
    while (queue.length > 0) {
      const entry = queue.shift()!;
      if (queue.length === 0) this.pendingHookStatuses.delete(key);
      if (now - entry.recordedAt <= 30_000) {
        return { hooksActive: entry.hooksActive, hooksDisabledReason: entry.hooksDisabledReason };
      }
    }
    return {};
  }

  /**
   * Build the `TEMPEST_*` caller-context environment variables for any PTY
   * created by Tempest (UI or CLI). Explicitly clears inherited `TEMPEST_*`
   * variables that do not apply to this terminal (e.g. when Tempest itself is
   * launched via `bun run dev` from inside another Tempest agent tab).
   */
  buildPtyContextEnv(params: {
    terminalId: string;
    cwd: string;
    workspacePath?: string;
    kind?: string;
    parentAgentId?: string;
  }): Record<string, string | undefined> {
    const env: Record<string, string | undefined> = {
      TEMPEST_TERMINAL_ID: params.terminalId,
      TEMPEST_WORKSPACE_PATH: undefined,
      TEMPEST_WORKSPACE_ID: undefined,
      TEMPEST_WORKSPACE_NAME: undefined,
      TEMPEST_REPO_ID: undefined,
      TEMPEST_AGENT_ID: undefined,
      TEMPEST_AGENT_KIND: undefined,
      TEMPEST_PARENT_AGENT_ID: undefined,
    };

    const controlInfoPath = this.deps.getControlInfoPath?.();
    if (controlInfoPath) {
      env.TEMPEST_CONTROL_INFO = controlInfoPath;
    }

    const ws = this.findWorkspaceForPath(params.workspacePath ?? params.cwd);
    const resolvedWsPath = ws?.path ?? params.workspacePath;
    if (resolvedWsPath) {
      env.TEMPEST_WORKSPACE_PATH = resolvedWsPath;
    }
    if (ws) {
      env.TEMPEST_WORKSPACE_ID = ws.id;
      env.TEMPEST_WORKSPACE_NAME = ws.name;
      const repo = this.deps.workspaceManager
        .getRepos()
        .find((r) => r.path === ws.repoPath);
      if (repo) env.TEMPEST_REPO_ID = repo.id;
    }

    if (isAgentKind(params.kind)) {
      env.TEMPEST_AGENT_ID = params.terminalId;
      env.TEMPEST_AGENT_KIND = params.kind;
      if (params.parentAgentId) {
        env.TEMPEST_PARENT_AGENT_ID = params.parentAgentId;
      }
    }

    return env;
  }

  private persistRecord(terminalId: string): void {
    const persist = this.deps.persistTerminalRecord;
    if (!persist) return;
    const record = this.agentRecords.get(terminalId);
    if (!record || record.exited) return;
    persist(terminalId, {
      agent: true,
      kind: record.kind,
      label: record.label,
      workspacePath: record.workspacePath,
      parentAgentId: record.parentAgentId,
      lastSenderAgentId: record.lastSenderAgentId,
      createdAt: record.createdAt,
      hooksActive: record.hooksActive,
      hooksDisabledReason: record.hooksDisabledReason,
      queuedMessages: record.queuedMessages,
      inbox: record.inbox,
    });
  }

  /**
   * Re-create the record of a terminal that was already running when the
   * app started (it survived the previous quit). Does nothing if the
   * terminal is already known.
   */
  restoreTerminalRecord(terminalId: string, persisted: PersistedTerminalRecord): void {
    if (!persisted || typeof persisted !== "object") return;
    if (!persisted.agent) {
      if (!this.agentRecords.has(terminalId)) this.nonAgentTerminalIds.add(terminalId);
      return;
    }
    if (this.agentRecords.has(terminalId) || !isAgentKind(persisted.kind)) return;
    this.nonAgentTerminalIds.delete(terminalId);
    const record: AgentRecord = {
      id: terminalId,
      kind: persisted.kind,
      label: persisted.label,
      workspacePath: persisted.workspacePath,
      parentAgentId: persisted.parentAgentId,
      lastSenderAgentId: persisted.lastSenderAgentId,
      createdAt: persisted.createdAt,
      hooksActive: persisted.hooksActive,
      hooksDisabledReason: persisted.hooksDisabledReason,
      exited: false,
      queuedMessages: Array.isArray(persisted.queuedMessages) ? persisted.queuedMessages : [],
      inbox: Array.isArray(persisted.inbox) ? persisted.inbox : [],
    };
    this.agentRecords.set(terminalId, record);
    // Messages that were waiting for the agent to go idle are still owed.
    if (record.queuedMessages.length > 0) this.scheduleDeferredFlush(terminalId);
  }

  /**
   * Register a terminal launched from the UI (`createTerminal` RPC) so
   * `ControlService` knows whether it is a controllable agent or a forbidden
   * shell/editor terminal.
   */
  registerUiTerminal(params: {
    id: string;
    kind?: string;
    workspacePath?: string;
    cwd: string;
    label?: string;
  }): void {
    const ws = this.findWorkspaceForPath(params.workspacePath ?? params.cwd);
    const wsPath = ws?.path ?? params.workspacePath ?? params.cwd;

    if (isAgentKind(params.kind)) {
      this.nonAgentTerminalIds.delete(params.id);
      const hookStatus = this.consumePendingHookStatus(wsPath, params.kind);
      const existing = this.agentRecords.get(params.id);
      if (existing) {
        existing.exited = false;
        existing.exitCode = undefined;
        if (hookStatus.hooksActive !== undefined) {
          existing.hooksActive = hookStatus.hooksActive;
          existing.hooksDisabledReason = hookStatus.hooksDisabledReason;
        }
        this.persistRecord(params.id);
        return;
      }
      this.agentRecords.set(params.id, {
        id: params.id,
        kind: params.kind,
        label: params.label ?? defaultAgentLabel(params.kind),
        workspacePath: wsPath,
        createdAt: new Date().toISOString(),
        hooksActive: hookStatus.hooksActive,
        hooksDisabledReason: hookStatus.hooksDisabledReason,
        exited: false,
        queuedMessages: [],
        inbox: [],
      });
      this.persistRecord(params.id);
    } else if (params.kind) {
      // Explicit non-agent terminal (shell, editor, etc.)
      this.nonAgentTerminalIds.add(params.id);
      this.deps.persistTerminalRecord?.(params.id, {
        agent: false,
        kind: params.kind,
        workspacePath: wsPath,
        cwd: params.cwd,
      });
    }
  }

  /** Called from `ptyManager.onExit`. */
  handleTerminalExit(terminalId: string, exitCode: number): void {
    const record = this.agentRecords.get(terminalId);
    const hadPending = !!record && (record.queuedMessages.length > 0 || record.inbox.some((m) => m.status === "held"));
    this.pruneTerminalTracking(terminalId);
    if (!record) return;
    record.exited = true;
    record.exitCode = exitCode;
    record.pendingTurnAfterSeq = undefined;
    record.queuedMessages = [];
    for (const msg of record.inbox) {
      if (msg.status === "queued" || msg.status === "held") {
        msg.status = "failed";
      }
    }
    if (hadPending) {
      this.emitAgentInboxChanged(terminalId);
    }
    this.notifyWaitersForTarget(terminalId);
  }

  /** Called when a terminal tab is explicitly closed (`killTerminal` RPC). */
  handleTerminalClosed(terminalId: string): void {
    const record = this.agentRecords.get(terminalId);
    const hadPending = !!record && (record.queuedMessages.length > 0 || record.inbox.some((m) => m.status === "held"));
    this.nonAgentTerminalIds.delete(terminalId);
    this.pruneTerminalTracking(terminalId);
    if (record) {
      record.exited = true;
      record.pendingTurnAfterSeq = undefined;
      record.queuedMessages = [];
      this.notifyWaitersForTarget(terminalId);
      this.agentRecords.delete(terminalId);
    }
    if (hadPending) {
      this.emitAgentInboxChanged(terminalId);
    }
    this.inboxVersions.delete(terminalId);
  }

  private pruneTerminalTracking(terminalId: string): void {
    this.ptyWriteChains.delete(terminalId);
    this.flushingTerminals.delete(terminalId);
    this.activePasteBuffers.delete(terminalId);
    this.inFlightSendCount.delete(terminalId);
    this.cancelDeferredFlush(terminalId);
    this.userInputTracker.delete(terminalId);
    this.pruneExpiredPendingHookStatuses(Date.now());
    for (const key of Array.from(this.recentWaiterByPair.keys())) {
      const [callerId, senderId] = key.split("\0");
      if (callerId === terminalId || senderId === terminalId) {
        this.recentWaiterByPair.delete(key);
      }
    }
    for (const [key, list] of Array.from(this.pendingWaiterMessages.entries())) {
      const [callerId] = key.split("\0");
      // Only drop held messages when the RECIPIENT (`callerId`) exits or closes.
      // Already-accepted replies from a sender whose tab later closes must still
      // be delivered to the waiting recipient.
      if (callerId === terminalId) {
        for (const item of list) clearTimeout(item.timer);
        this.pendingWaiterMessages.delete(key);
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Repos & Workspaces
  // ---------------------------------------------------------------------------

  listRepos(): ControlRepoInfo[] {
    return this.deps.workspaceManager.getRepos().map((r) => ({
      id: r.id,
      name: r.name,
      path: r.path,
      vcsType: r.vcsType,
    }));
  }

  listWorkspaces(repoFilter?: string): ControlWorkspaceInfo[] {
    const repos = this.deps.workspaceManager.getRepos();
    const targetRepos = repoFilter ? [this.resolveRepo(repoFilter)] : repos;
    const out: ControlWorkspaceInfo[] = [];

    for (const repo of targetRepos) {
      for (const ws of this.deps.workspaceManager.getWorkspaces(repo.id)) {
        out.push(this.toWorkspaceInfo(repo, ws));
      }
    }
    return out;
  }

  async createWorkspace(params: CreateWorkspaceParams): Promise<CreateWorkspaceResult> {
    const name = params.name?.trim();
    if (!name) {
      throw new ControlError(400, "invalid_request", "Workspace name is required");
    }

    if (!params.agent) {
      if (params.prompt || params.model || params.effort || params.planMode) {
        throw new ControlError(
          400,
          "invalid_request",
          "--prompt, --model, --effort, and --plan-mode require --agent",
        );
      }
    } else {
      if (!isAgentKind(params.agent)) {
        throw new ControlError(
          400,
          "invalid_agent",
          `Unsupported agent '${String(params.agent)}'. Expected one of: claude, codex, pi, antigravity`,
        );
      }
      if (params.planMode && params.agent !== "claude") {
        throw new ControlError(
          400,
          "unsupported_option",
          `--plan-mode is only supported for claude (not ${params.agent})`,
        );
      }
    }

    const repo = this.resolveRepo(params.repo, params.callerWorkspace, params.cwdFallback);
    const created = await this.deps.workspaceManager.createWorkspace(
      repo.id,
      name,
      params.branch,
      params.useExistingBranch,
    );

    if (!created.success || !created.workspace) {
      throw new ControlError(
        400,
        "workspace_create_failed",
        created.error ?? "Failed to create workspace",
      );
    }

    const workspaceInfo = this.toWorkspaceInfo(repo, created.workspace);
    const result: CreateWorkspaceResult = {
      workspace: workspaceInfo,
      ...(created.error ? { prepareScriptError: created.error } : {}),
    };

    if (params.agent) {
      result.agent = await this.launchAgent({
        agent: params.agent,
        workspace: created.workspace.path,
        prompt: params.prompt,
        model: params.model,
        effort: params.effort,
        planMode: params.planMode,
        label: params.label,
        focus: params.focus,
        fromAgentId: params.fromAgentId,
        noHeader: params.noHeader,
      });
    }

    return result;
  }

  // ---------------------------------------------------------------------------
  // Agents: list, whoami, launch, send, reply, read, wait
  // ---------------------------------------------------------------------------

  listAgents(params: {
    workspace?: string;
    cwdFallback?: string;
    all?: boolean;
  }): ControlAgentInfo[] {
    let filterWorkspacePath: string | undefined;
    if (!params.all) {
      if (params.workspace) {
        filterWorkspacePath = this.resolveWorkspace(params.workspace, params.cwdFallback).path;
      } else if (params.cwdFallback) {
        filterWorkspacePath = this.findWorkspaceForPath(params.cwdFallback)?.path;
      }
    }

    const discovered = this.collectAllAgents();
    const filtered = filterWorkspacePath
      ? discovered.filter((a) => a.workspacePath === filterWorkspacePath)
      : discovered;

    return filtered.map((rec) => this.toAgentInfo(rec));
  }

  whoami(params: {
    callerAgentId?: string;
    callerWorkspace?: string;
    cwdFallback?: string;
  }): WhoamiResult {
    const ws = this.findWorkspaceForPath(params.callerWorkspace ?? params.cwdFallback ?? "");
    const repo = ws
      ? this.deps.workspaceManager.getRepos().find((r) => r.path === ws.repoPath)
      : undefined;

    if (!params.callerAgentId) {
      return {
        agentId: null,
        workspacePath: ws?.path ?? params.callerWorkspace,
        workspaceId: ws?.id,
        workspaceName: ws?.name,
        repoId: repo?.id,
      };
    }

    const record = this.findAgentRecord(params.callerAgentId);
    if (!record) {
      return {
        agentId: params.callerAgentId,
        workspacePath: ws?.path ?? params.callerWorkspace,
        workspaceId: ws?.id,
        workspaceName: ws?.name,
        repoId: repo?.id,
      };
    }

    const info = this.toAgentInfo(record);
    return {
      agentId: info.id,
      kind: info.kind,
      label: info.label,
      workspacePath: info.workspacePath,
      workspaceId: info.workspaceId,
      workspaceName: info.workspaceName,
      repoId: repo?.id,
      parentAgentId: info.parentAgentId,
      lastSenderAgentId: info.lastSenderAgentId,
      activityState: info.activityState,
      activityCapabilities: info.activityCapabilities,
    };
  }

  async launchAgent(params: LaunchAgentParams): Promise<LaunchAgentResult> {
    if (!isAgentKind(params.agent)) {
      throw new ControlError(
        400,
        "invalid_agent",
        `Unsupported agent '${String(params.agent)}'. Expected one of: claude, codex, pi, antigravity`,
      );
    }

    if (params.planMode && params.agent !== "claude") {
      throw new ControlError(
        400,
        "unsupported_option",
        `--plan-mode is only supported for claude (not ${params.agent})`,
      );
    }

    const ws = this.resolveWorkspace(params.workspace, params.cwdFallback);
    const workspacePath = ws.path;
    const workspaceName = ws.name;

    const config = this.deps.workspaceManager.getConfig();
    const mcpTools = config.mcpTools;
    const mcpEnabled = isMcpEnabled(mcpTools);
    const mcpConn = mcpEnabled ? this.deps.getMcpConnection() : null;
    const targetHasMcpAgentControl =
      params.agent !== "pi" && mcpTools?.agentControl !== false && !!mcpConn;

    // Resolve optional sender info for two-way conversation header + lineage.
    const senderInfo = this.resolveOptionalSender(params.fromAgentId);
    const rawPrompt = params.prompt?.trim() ? params.prompt : undefined;
    const headerAttached = !!(rawPrompt && senderInfo && !params.noHeader);
    const effectivePrompt =
      rawPrompt && headerAttached && senderInfo
        ? formatLaunchPromptWithHeader(rawPrompt, senderInfo, targetHasMcpAgentControl)
        : rawPrompt;

    const terminalId = crypto.randomUUID();
    const tabId = crypto.randomUUID();
    let command: string[];
    let hooksActive: boolean | undefined;
    let hooksDisabledReason: string | undefined;

    try {
      if (params.agent === "claude") {
        const res = await this.deps.sessionManager.buildClaudeCommand({
          workspacePath,
          resume: false,
          withHooks: true,
          withMcp: !!mcpConn,
          mcpPort: mcpConn?.port,
          mcpToken: mcpConn?.token,
          terminalId,
          workspaceName,
          planMode: params.planMode,
          prompt: effectivePrompt,
          model: params.model,
          effort: params.effort,
        });
        command = res.command;
        hooksActive = res.hooksActive ?? true;
      } else if (params.agent === "codex") {
        const res = await this.deps.sessionManager.buildCodexCommand({
          workspacePath,
          resume: false,
          withHooks: true,
          withMcp: !!mcpConn,
          mcpPort: mcpConn?.port,
          mcpToken: mcpConn?.token,
          terminalId,
          prompt: effectivePrompt,
          model: params.model,
          effort: params.effort,
        });
        command = res.command;
        hooksActive = res.hooksActive;
        hooksDisabledReason = res.hooksDisabledReason;
      } else if (params.agent === "antigravity") {
        const res = await this.deps.sessionManager.buildAntigravityCommand({
          workspacePath,
          resume: false,
          withHooks: true,
          withMcp: !!mcpConn,
          mcpPort: mcpConn?.port,
          mcpToken: mcpConn?.token,
          terminalId,
          prompt: effectivePrompt,
          model: params.model,
          effort: params.effort,
        });
        command = res.command;
        hooksActive = res.hooksActive;
        hooksDisabledReason = res.hooksDisabledReason;
      } else {
        const res = await this.deps.sessionManager.buildPiCommand({
          workspacePath,
          resume: false,
          prompt: effectivePrompt,
          model: params.model,
          effort: params.effort,
        });
        command = res.command;
        hooksActive = false;
      }
    } catch (err: any) {
      throw new ControlError(
        500,
        "command_build_failed",
        `Failed to prepare ${params.agent} command: ${err?.message ?? String(err)}`,
      );
    }

    const label = params.label?.trim() || defaultAgentLabel(params.agent);
    const parentAgentId = senderInfo?.id;

    const env = this.buildPtyContextEnv({
      terminalId,
      cwd: workspacePath,
      workspacePath,
      kind: params.agent,
      parentAgentId,
    });

    const created = await this.deps.ptyManager.create({
      id: terminalId,
      command,
      cwd: workspacePath,
      env,
      cols: DEFAULT_PTY_COLS,
      rows: DEFAULT_PTY_ROWS,
    });

    if (!created.success) {
      throw new ControlError(
        500,
        "pty_create_failed",
        created.error ?? `Failed to spawn ${params.agent} PTY`,
      );
    }

    const record: AgentRecord = {
      id: terminalId,
      kind: params.agent,
      label,
      workspacePath,
      parentAgentId,
      createdAt: new Date().toISOString(),
      hooksActive,
      hooksDisabledReason,
      // If launched with an initial prompt, wait must not resolve early on
      // session_start (Idle) before the initial turn actually completes.
      pendingTurnAfterSeq: effectivePrompt ? this.deps.activityTracker.getCurrentSeq() : undefined,
      exited: false,
      queuedMessages: [],
      inbox: [],
    };
    this.agentRecords.set(terminalId, record);
    this.persistRecord(terminalId);

    // Push tab creation to the webview (which updates PaneNode immutably and
    // mounts TerminalPane in prestarted attach mode).
    this.deps.openTerminalTab({
      workspacePath,
      tab: {
        id: tabId,
        kind: agentKindToPaneTabKind(params.agent),
        label,
        terminalId,
        prestarted: true,
      },
      focus: params.focus,
    });

    const capabilities = computeActivityCapabilities(
      params.agent,
      hooksActive,
      hooksDisabledReason,
    );

    return {
      id: terminalId,
      kind: params.agent,
      label,
      workspacePath,
      workspaceId: ws.id,
      workspaceName,
      pid: this.deps.ptyManager.getPid(terminalId),
      parentAgentId,
      activityCapabilities: capabilities,
      headerAttached,
    };
  }

  async sendAgentMessage(params: SendAgentMessageParams): Promise<SendAgentMessageResult> {
    const target = this.assertControllableAgent(params.targetId);
    if (!this.deps.ptyManager.isRunning(target.id)) {
      throw new ControlError(
        409,
        "agent_not_running",
        `Agent session ${target.id} is not running`,
      );
    }

    const raw = !!params.raw;
    const enter = params.enter !== false;
    if (!raw && params.message.length === 0) {
      throw new ControlError(
        400,
        "invalid_request",
        "Message cannot be empty (pass --raw to send a bare Enter keypress)",
      );
    }
    if (raw && !enter && params.message.length === 0) {
      throw new ControlError(
        400,
        "invalid_request",
        "Message cannot be empty when --no-enter is set",
      );
    }

    const senderInfo = this.resolveOptionalSender(params.fromAgentId);
    if (senderInfo && senderInfo.id !== target.id) {
      target.lastSenderAgentId = senderInfo.id;
      this.persistRecord(target.id);
    }

    const bodyForFormat = raw ? params.message : sanitizeNonRawMessage(params.message);
    if (!raw && bodyForFormat.length === 0) {
      throw new ControlError(
        400,
        "invalid_request",
        "Message contains no printable characters after stripping control sequences (use --raw for control bytes)",
      );
    }

    const targetHasMcpAgentControl =
      target.kind !== "pi"
      && this.deps.workspaceManager.getConfig().mcpTools?.agentControl !== false
      && !!this.deps.getMcpConnection();
    const headerAttached = !!(senderInfo && !params.noHeader && !raw);
    const formattedText =
      headerAttached && senderInfo
        ? formatSendMessageWithHeader(bodyForFormat, senderInfo, targetHasMcpAgentControl)
        : bodyForFormat;

    const nowIso = new Date().toISOString();
    let inboxEntry: AgentInboxMessage | undefined;
    if (!raw) {
      inboxEntry = this.appendInboxMessage(target, {
        id: crypto.randomUUID(),
        fromAgentId: senderInfo?.id,
        fromKind: senderInfo?.kind,
        fromWorkspaceName: senderInfo?.workspaceName,
        text: bodyForFormat,
        receivedAt: nowIso,
        status: "queued",
        deliveryMethod: "immediate",
      });
    }

    // 1. If the target agent is actively waiting on this sender via `agent wait`,
    // wake the waiter directly instead of stuffing bytes into a PTY whose
    // foreground process is `tempest agent wait`.
    if (senderInfo && !raw && !params.now) {
      const incoming: IncomingAgentMessage = {
        fromAgentId: senderInfo.id,
        fromKind: senderInfo.kind,
        fromWorkspaceName: senderInfo.workspaceName,
        text: bodyForFormat,
        receivedAt: nowIso,
      };

      const woke = this.tryWakeWaitingCaller(target.id, senderInfo.id, incoming);
      if (woke) {
        if (inboxEntry) {
          inboxEntry.status = "delivered";
          inboxEntry.deliveryMethod = "woke_waiter";
          inboxEntry.deliveredAt = new Date().toISOString();
        }
        return {
          targetId: target.id,
          delivered: "woke_waiter",
          headerAttached: false,
        };
      }

      // Close the narrow gap between bounded wait slices: if target recently
      // finished a wait slice for this sender, hold briefly for the next slice
      // before falling back to normal queued/PTY delivery.
      const pairKey = `${target.id}\0${senderInfo.id}`;
      const lastSliceAt = this.recentWaiterByPair.get(pairKey);
      if (lastSliceAt !== undefined && Date.now() - lastSliceAt <= RECENT_WAITER_GRACE_MS) {
        if (this.countPendingForTarget(target.id) >= MAX_PENDING_QUEUE_MESSAGES) {
          if (inboxEntry) {
            inboxEntry.status = "failed";
          }
          this.emitAgentInboxChanged(target.id);
          throw new ControlError(
            429,
            "queue_full",
            `Agent ${target.id} already has ${MAX_PENDING_QUEUE_MESSAGES} pending messages`,
          );
        }
        if (inboxEntry) {
          inboxEntry.status = "held";
          inboxEntry.deliveryMethod = "held";
        }
        this.enqueuePendingWaiterMessage(
          target.id,
          senderInfo.id,
          incoming,
          formattedText,
          inboxEntry?.id,
        );
        this.emitAgentInboxChanged(target.id);
        return {
          targetId: target.id,
          delivered: "held",
          headerAttached: false,
          reason:
            "Target agent recently ended a wait slice; holding briefly for its next wait call before falling back to queued/PTY delivery",
        };
      }
    }

    // Reserve pending capacity before entering the serialized chain so bursts
    // of concurrent sends cannot exceed MAX_PENDING_QUEUE_MESSAGES across
    // queued + held + in-flight entries.
    let reservedInFlight = false;
    if (!params.now && !raw) {
      if (this.countPendingForTarget(target.id) >= MAX_PENDING_QUEUE_MESSAGES) {
        if (inboxEntry) {
          inboxEntry.status = "failed";
        }
        this.emitAgentInboxChanged(target.id);
        throw new ControlError(
          429,
          "queue_full",
          `Agent ${target.id} already has ${MAX_PENDING_QUEUE_MESSAGES} pending messages`,
        );
      }
      this.inFlightSendCount.set(target.id, (this.inFlightSendCount.get(target.id) ?? 0) + 1);
      reservedInFlight = true;
    }

    const releaseInFlightReservation = () => {
      if (!reservedInFlight) return;
      reservedInFlight = false;
      const cur = this.inFlightSendCount.get(target.id) ?? 0;
      if (cur <= 1) this.inFlightSendCount.delete(target.id);
      else this.inFlightSendCount.set(target.id, cur - 1);
    };

    // 2 & 3. Check deferral and deliver inside the per-terminal serialized PTY
    // action chain so concurrent sends and active user typing cannot race across
    // pre-Enter paste delays.
    return this.enqueueSerializedPtyAction(target.id, async () => {
      try {
        if (!this.deps.ptyManager.isRunning(target.id)) {
          if (inboxEntry) {
            inboxEntry.status = "failed";
          }
          this.emitAgentInboxChanged(target.id);
          throw new ControlError(
            409,
            "agent_exited",
            `Agent session ${target.id} exited before message could be delivered`,
          );
        }

        const pid = this.deps.ptyManager.getPid(target.id);
        const currentState = pid !== undefined ? this.deps.activityTracker.activityState(pid) : undefined;
        const caps = computeActivityCapabilities(
          target.kind,
          target.hooksActive,
          target.hooksDisabledReason,
        );
        const isBusyOrPrompting =
          currentState === ActivityState.Working || currentState === ActivityState.NeedsInput;
        const turnInFlight = target.pendingTurnAfterSeq !== undefined && caps.idle;
        const userTyping = this.userInputTracker.isActivelyTyping(target.id);
        const queueNonEmpty = target.queuedMessages.length > 0;

        if (
          !params.now &&
          !raw &&
          ((isBusyOrPrompting && caps.idle) || turnInFlight || userTyping || queueNonEmpty)
        ) {
          if (inboxEntry) {
            inboxEntry.status = "queued";
            inboxEntry.deliveryMethod = "queued";
          }
          target.queuedMessages.push({
            formattedText,
            rawText: bodyForFormat,
            fromAgentId: senderInfo?.id,
            queuedAt: Date.now(),
            inboxMessageId: inboxEntry?.id,
            enter,
          });
          releaseInFlightReservation();
          if (userTyping && !isBusyOrPrompting && !turnInFlight) {
            this.scheduleDeferredFlush(target.id);
          }
          this.emitAgentInboxChanged(target.id);
          return {
            targetId: target.id,
            delivered: "queued" as const,
            queueLength: target.queuedMessages.length,
            headerAttached,
            reason: userTyping
              ? "User is currently typing in target agent's terminal; message will be delivered automatically once they finish or submit"
              : currentState === ActivityState.NeedsInput
                ? "Target agent is waiting for user approval/input; message will be delivered automatically when it becomes idle (use --raw --now to answer the prompt)"
                : "Target agent is currently working; message will be delivered automatically when it becomes idle",
          };
        }

        // Release in-flight pending reservation as we begin immediate PTY write.
        releaseInFlightReservation();

        // Deliver immediately to the target's PTY.
        // Arm pendingTurnAfterSeq BEFORE awaiting the PTY write / Enter delay so
        // neither a concurrent `wait` sees a stale Idle nor a fast stop/permission
        // hook event finishes before the watermark is recorded.
        const shouldArmPendingTurn = enter && !raw && currentState !== ActivityState.Working;
        const seqBeforeWrite = shouldArmPendingTurn
          ? this.deps.activityTracker.getCurrentSeq()
          : undefined;
        if (seqBeforeWrite !== undefined) {
          target.pendingTurnAfterSeq = seqBeforeWrite;
        }

        const writeRes = await this.writePayloadToPtyUnchained(target.id, formattedText, {
          raw,
          enter,
        });
        if (!writeRes.ok) {
          if (seqBeforeWrite !== undefined && target.pendingTurnAfterSeq === seqBeforeWrite) {
            target.pendingTurnAfterSeq = undefined;
          }
          if (inboxEntry) {
            inboxEntry.status = "failed";
          }
          this.emitAgentInboxChanged(target.id);
          throw new ControlError(
            409,
            "delivery_failed",
            `Failed to deliver message to agent ${target.id}: ${writeRes.reason ?? "terminal exited during write"}`,
          );
        }

        if (inboxEntry) {
          inboxEntry.status = "delivered";
          inboxEntry.deliveryMethod = "immediate";
          inboxEntry.deliveredAt = new Date().toISOString();
        }

        return {
          targetId: target.id,
          delivered: "immediate" as const,
          headerAttached,
        };
      } finally {
        releaseInFlightReservation();
      }
    });
  }

  getAgentMessages(params: GetAgentMessagesParams): GetAgentMessagesResult {
    const target = this.assertControllableAgent(params.targetId);
    const limit = Math.max(1, Math.min(Math.floor(params.limit ?? MAX_INBOX_MESSAGES), 100));
    const filtered = params.pendingOnly
      ? target.inbox.filter((m) => m.status === "queued" || m.status === "held")
      : target.inbox;
    const messages =
      filtered.length <= limit ? [...filtered] : filtered.slice(filtered.length - limit);

    return {
      id: target.id,
      kind: target.kind,
      running: this.deps.ptyManager.isRunning(target.id),
      queuedMessageCount: target.queuedMessages.length,
      userTyping: this.userInputTracker.isActivelyTyping(target.id),
      messages,
    };
  }

  /**
   * Snapshot of pending (queued/held) incoming agent messages for a terminal,
   * pushed to the webview to power the in-pane pending-messages banner.
   */
  getPendingInboxState(terminalId: string, versionOverride?: number): AgentInboxState {
    const version = versionOverride ?? (this.inboxVersions.get(terminalId) ?? 0);
    const record = this.agentRecords.get(terminalId);
    if (!record || record.exited || !this.deps.ptyManager.isRunning(terminalId)) {
      return {
        terminalId,
        version,
        pendingCount: 0,
        userTyping: false,
        messages: [],
      };
    }

    const inboxById = new Map(record.inbox.map((m) => [m.id, m]));
    const messages: AgentPendingMessageView[] = [];

    for (const msg of record.inbox) {
      if (msg.status === "held") {
        messages.push({
          id: msg.id,
          fromAgentId: msg.fromAgentId,
          fromKind: msg.fromKind,
          fromWorkspaceName: msg.fromWorkspaceName,
          text: msg.text,
          receivedAt: msg.receivedAt,
          status: "held",
        });
      }
    }

    for (let i = 0; i < record.queuedMessages.length; i++) {
      const item = record.queuedMessages[i]!;
      const meta = item.inboxMessageId ? inboxById.get(item.inboxMessageId) : undefined;
      messages.push({
        id: item.inboxMessageId ?? `queued-${item.queuedAt}-${i}`,
        fromAgentId: meta?.fromAgentId ?? item.fromAgentId,
        fromKind: meta?.fromKind,
        fromWorkspaceName: meta?.fromWorkspaceName,
        text: meta?.text ?? item.rawText,
        receivedAt: meta?.receivedAt ?? new Date(item.queuedAt).toISOString(),
        status: "queued",
      });
    }

    const userTyping = this.userInputTracker.isActivelyTyping(terminalId);
    let reason: AgentInboxState["reason"];
    if (messages.length > 0) {
      const pid = this.deps.ptyManager.getPid(terminalId);
      const state = pid !== undefined ? this.deps.activityTracker.activityState(pid) : undefined;
      if (record.queuedMessages.length === 0) {
        reason = "held";
      } else if (userTyping) {
        reason = "typing";
      } else if (state === ActivityState.NeedsInput) {
        reason = "needs_input";
      } else {
        reason = "working";
      }
    }

    return {
      terminalId,
      version,
      pendingCount: messages.length,
      userTyping,
      ...(reason ? { reason } : {}),
      messages,
    };
  }

  /**
   * Immediately deliver one or all queued pending messages for a terminal to
   * its PTY, bypassing active-typing and idle deferral (invoked from the UI
   * banner's "Deliver now" button).
   */
  async deliverPendingMessagesNow(
    terminalId: string,
    messageId?: string,
  ): Promise<{ deliveredCount: number }> {
    return this.enqueueSerializedPtyAction(terminalId, async () => {
      const record = this.agentRecords.get(terminalId);
      if (!record || !this.deps.ptyManager.isRunning(record.id) || record.queuedMessages.length === 0) {
        return { deliveredCount: 0 };
      }

      let drained: QueuedMessage[];
      if (messageId) {
        const idx = record.queuedMessages.findIndex((m) => m.inboxMessageId === messageId);
        if (idx === -1) return { deliveredCount: 0 };
        drained = record.queuedMessages.splice(idx, 1);
      } else {
        drained = this.drainNextTurnBatch(record.queuedMessages);
      }

      if (record.queuedMessages.length === 0) {
        this.cancelDeferredFlush(record.id);
      }

      const seqBeforeWrite = drained.some((m) => m.enter)
        ? this.deps.activityTracker.getCurrentSeq()
        : undefined;
      if (seqBeforeWrite !== undefined) {
        record.pendingTurnAfterSeq = seqBeforeWrite;
      }

      this.emitAgentInboxChanged(record.id);

      const batchRes = await this.writeQueuedBatchToPtyUnchained(record.id, drained);
      const deliveredAt = new Date().toISOString();
      for (const item of batchRes.delivered) {
        this.updateInboxMessage(record, item.inboxMessageId, {
          status: "delivered",
          deliveryMethod: "manual",
          deliveredAt,
        });
      }
      if (batchRes.failed.length > 0) {
        if (
          batchRes.delivered.every((m) => !m.enter) &&
          seqBeforeWrite !== undefined &&
          record.pendingTurnAfterSeq === seqBeforeWrite
        ) {
          record.pendingTurnAfterSeq = undefined;
        }
        for (const item of batchRes.failed) {
          this.updateInboxMessage(record, item.inboxMessageId, {
            status: "failed",
            deliveryMethod: "manual",
          });
        }
        this.emitAgentInboxChanged(record.id);
      }
      return { deliveredCount: batchRes.delivered.length };
    });
  }

  /**
   * Dismiss one or all queued pending messages so they will NOT be typed into
   * the terminal's PTY. Their verbatim text remains archived in the inbox
   * history with status `"dismissed"`.
   */
  dismissPendingMessages(
    terminalId: string,
    messageId?: string,
  ): { dismissedCount: number } {
    const record = this.agentRecords.get(terminalId);
    if (!record || record.queuedMessages.length === 0) {
      return { dismissedCount: 0 };
    }

    let removed: QueuedMessage[];
    if (messageId) {
      const idx = record.queuedMessages.findIndex((m) => m.inboxMessageId === messageId);
      if (idx === -1) return { dismissedCount: 0 };
      removed = record.queuedMessages.splice(idx, 1);
    } else {
      removed = record.queuedMessages.splice(0, record.queuedMessages.length);
    }

    for (const item of removed) {
      this.updateInboxMessage(record, item.inboxMessageId, {
        status: "dismissed",
      });
    }

    if (record.queuedMessages.length === 0) {
      this.cancelDeferredFlush(record.id);
      this.notifyWaitersForTarget(record.id);
    }

    this.emitAgentInboxChanged(record.id);
    return { dismissedCount: removed.length };
  }

  async replyToSender(params: {
    callerAgentId?: string;
    message: string;
    noHeader?: boolean;
    now?: boolean;
  }): Promise<SendAgentMessageResult> {
    if (!params.callerAgentId) {
      throw new ControlError(
        400,
        "no_caller_context",
        "tempest agent reply must be run from an agent session (TEMPEST_AGENT_ID not set)",
      );
    }
    if (params.message.length === 0) {
      throw new ControlError(400, "invalid_request", "Reply message cannot be empty");
    }

    const caller = this.assertControllableAgent(params.callerAgentId);
    const replyTargetId = caller.lastSenderAgentId ?? caller.parentAgentId;
    if (!replyTargetId) {
      throw new ControlError(
        400,
        "no_reply_target",
        "No parent or prior sender agent to reply to; specify a target with `tempest agent send <id> <message>`",
      );
    }

    return this.sendAgentMessage({
      targetId: replyTargetId,
      message: params.message,
      fromAgentId: caller.id,
      noHeader: params.noHeader,
      now: params.now,
      enter: true,
    });
  }

  async readAgentOutput(params: ReadAgentOutputParams): Promise<ReadAgentOutputResult> {
    const target = this.assertControllableAgent(params.targetId);
    const lineCount = Math.max(1, Math.min(Math.floor(params.lines ?? 100), 10_000));
    const raw = !!params.raw;
    const running = this.deps.ptyManager.isRunning(target.id);

    // Primary: ask the webview's mounted xterm instance for rendered lines so
    // TUI redraws (Claude/Codex/Pi/Antigravity) read cleanly.
    if (this.deps.readWebviewTerminalOutput) {
      try {
        const webviewRes = await this.deps.readWebviewTerminalOutput({
          terminalId: target.id,
          lines: lineCount,
          raw,
        });
        if (webviewRes?.ok && Array.isArray(webviewRes.lines)) {
          return {
            id: target.id,
            kind: target.kind,
            running,
            source: "xterm",
            lines: webviewRes.lines,
            text: webviewRes.text ?? webviewRes.lines.join("\n"),
          };
        }
      } catch {
        // Fall through to Bun-side buffers.
      }
    }

    // Fallback 1: Bun's in-memory PTY ring buffer.
    const buffered = this.deps.ptyManager.getBufferedOutput(target.id);
    if (buffered && buffered.data.byteLength > 0) {
      const decoded = new TextDecoder().decode(buffered.data);
      const processed = raw ? decoded : stripAnsi(decoded);
      const lines = tailLines(processed, lineCount);
      return {
        id: target.id,
        kind: target.kind,
        running,
        source: "ring_buffer",
        lines,
        text: lines.join("\n"),
      };
    }

    // Fallback 2: persisted/cached scrollback.
    const cached = this.deps.scrollbackCache.get(target.id);
    if (cached?.scrollback) {
      const processed = raw ? cached.scrollback : stripAnsi(cached.scrollback);
      const lines = tailLines(processed, lineCount);
      return {
        id: target.id,
        kind: target.kind,
        running,
        source: "scrollback_cache",
        lines,
        text: lines.join("\n"),
      };
    }

    return {
      id: target.id,
      kind: target.kind,
      running,
      source: "ring_buffer",
      lines: [],
      text: "",
    };
  }

  async waitAgent(params: WaitAgentParams): Promise<WaitAgentResult> {
    const waitFor: WaitTarget = params.waitFor ?? "any";
    let target: AgentRecord;
    try {
      target = this.assertControllableAgent(params.targetId);
    } catch (err) {
      // If the sender tab was already closed after its held reply was accepted,
      // deliver that held reply to the resuming waiter instead of throwing 404.
      if (
        err instanceof ControlError &&
        err.code === "agent_not_found" &&
        params.callerAgentId &&
        waitFor !== "exit" &&
        !params.signal?.aborted
      ) {
        const pending = this.consumePendingWaiterMessage(
          params.callerAgentId,
          params.targetId.trim(),
        );
        if (pending) {
          return {
            id: pending.senderId,
            kind: pending.incoming.fromKind,
            status: "message",
            exitCode: ControlExitCode.Message,
            activityState: "unknown",
            activityCapabilities: { working: false, idle: false, needsInput: false },
            message: pending.incoming,
          };
        }
      }
      throw err;
    }
    if (params.callerAgentId && params.callerAgentId === target.id) {
      throw new ControlError(
        400,
        "invalid_request",
        "An agent cannot wait on itself",
      );
    }

    const sliceMs = Math.max(
      100,
      Math.min(params.sliceMs ?? DEFAULT_WAIT_SLICE_MS, MAX_WAIT_SLICE_MS),
    );
    const caps = computeActivityCapabilities(
      target.kind,
      target.hooksActive,
      target.hooksDisabledReason,
    );

    // If the caller already disconnected before we started waiting, bail out
    // without consuming pending messages or setting a grace window.
    if (params.signal?.aborted) {
      return {
        id: target.id,
        kind: target.kind,
        status: "pending",
        exitCode: ControlExitCode.Timeout,
        activityState: this.currentActivityLabel(target.id),
        activityCapabilities: caps,
        ...(caps.limitations ? { limitations: caps.limitations } : {}),
      };
    }

    // 1. Check whether the target sent a message while we were between slices.
    if (params.callerAgentId) {
      const bufferedMsg = this.consumePendingWaiterMessage(params.callerAgentId, target.id);
      if (bufferedMsg) {
        return {
          id: target.id,
          kind: target.kind,
          status: "message",
          exitCode: ControlExitCode.Message,
          activityState: this.currentActivityLabel(target.id),
          activityCapabilities: caps,
          message: bufferedMsg.incoming,
          ...(caps.limitations ? { limitations: caps.limitations } : {}),
        };
      }
    }

    // 1.5. Process exit is always observable regardless of hook capabilities,
    // so report exited before checking activity-hook support (e.g. exited Pi
    // or hookless Codex/Antigravity tabs).
    if (!this.deps.ptyManager.isRunning(target.id) || target.exited) {
      return {
        id: target.id,
        kind: target.kind,
        status: "exited",
        exitCode: waitFor === "exit" ? ControlExitCode.Idle : ControlExitCode.Exited,
        activityState: "unknown",
        activityCapabilities: caps,
        processExitCode: target.exitCode,
        ...(caps.limitations ? { limitations: caps.limitations } : {}),
      };
    }

    // 2. Honest capability enforcement: never pretend to wait for a state an
    // agent cannot report. `exit` and `message` are always observable for every
    // agent kind (including Pi and hookless sessions).
    if (waitFor !== "exit" && waitFor !== "message") {
      if (waitFor === "needs_input" && !caps.needsInput) {
        return {
          id: target.id,
          kind: target.kind,
          status: "unsupported",
          exitCode: ControlExitCode.Unsupported,
          activityState: this.currentActivityLabel(target.id),
          activityCapabilities: caps,
          reason:
            caps.limitations?.[0] ??
            caps.reason ??
            `${target.kind} does not report needs_input state`,
          ...(caps.limitations ? { limitations: caps.limitations } : {}),
        };
      }
      if ((waitFor === "any" || waitFor === "idle") && !caps.idle) {
        return {
          id: target.id,
          kind: target.kind,
          status: "unsupported",
          exitCode: ControlExitCode.Unsupported,
          activityState: this.currentActivityLabel(target.id),
          activityCapabilities: caps,
          reason: caps.reason ?? `${target.kind} does not report idle/working activity hooks`,
          ...(caps.limitations ? { limitations: caps.limitations } : {}),
        };
      }
    }

    // 3. Immediate evaluation (already exited or already in target state with
    // no pending turn or queued messages in flight).
    const immediate = this.evaluateWaitCondition(target, waitFor, caps);
    if (immediate) return immediate;

    // 4. Register waiter and block up to `sliceMs` (or until client disconnects).
    return new Promise<WaitAgentResult>((resolve) => {
      let settled = false;
      const onAbort = () => {
        // Disconnected caller: unregister immediately and do NOT record
        // recentWaiterByPair so subsequent replies fall back to queue/PTY.
        finish(
          {
            id: target.id,
            kind: target.kind,
            status: "pending",
            exitCode: ControlExitCode.Timeout,
            activityState: this.currentActivityLabel(target.id),
            activityCapabilities: caps,
            ...(caps.limitations ? { limitations: caps.limitations } : {}),
          },
          true,
        );
      };

      const finish = (res: WaitAgentResult, aborted = false) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        params.signal?.removeEventListener("abort", onAbort);
        const set = this.activeWaiters.get(target.id);
        if (set) {
          set.delete(waiter);
          if (set.size === 0) this.activeWaiters.delete(target.id);
        }
        if (
          !aborted
          && params.recordGraceWindow !== false
          && params.callerAgentId
          && res.status === "pending"
        ) {
          this.recentWaiterByPair.set(`${params.callerAgentId}\0${target.id}`, Date.now());
        }
        resolve(res);
      };

      const waiter: ActiveWaiter = {
        targetId: target.id,
        callerAgentId: params.callerAgentId,
        waitFor,
        signal: params.signal,
        resolve: (res) => finish(res, false),
        cleanup: () => {
          clearTimeout(timer);
          params.signal?.removeEventListener("abort", onAbort);
        },
      };

      const timer = setTimeout(() => {
        finish(
          {
            id: target.id,
            kind: target.kind,
            status: "pending",
            exitCode: ControlExitCode.Timeout,
            activityState: this.currentActivityLabel(target.id),
            activityCapabilities: caps,
            ...(caps.limitations ? { limitations: caps.limitations } : {}),
          },
          false,
        );
      }, sliceMs);

      let set = this.activeWaiters.get(target.id);
      if (!set) {
        set = new Set();
        this.activeWaiters.set(target.id, set);
      }
      set.add(waiter);

      if (params.signal) {
        if (params.signal.aborted) {
          onAbort();
        } else {
          params.signal.addEventListener("abort", onAbort, { once: true });
        }
      }
    });
  }

  // ---------------------------------------------------------------------------
  // Internal helpers: events, delivery, resolution
  // ---------------------------------------------------------------------------

  private evaluateWaitCondition(
    target: AgentRecord,
    waitFor: WaitTarget,
    caps: ActivityCapabilities,
  ): WaitAgentResult | null {
    const running = this.deps.ptyManager.isRunning(target.id);
    if (!running || target.exited) {
      return {
        id: target.id,
        kind: target.kind,
        status: "exited",
        exitCode: waitFor === "exit" ? ControlExitCode.Idle : ControlExitCode.Exited,
        activityState: "unknown",
        activityCapabilities: caps,
        processExitCode: target.exitCode,
        ...(caps.limitations ? { limitations: caps.limitations } : {}),
      };
    }

    if (waitFor === "exit" || waitFor === "message") return null;

    // Do not satisfy early while a freshly launched prompt or sent message has
    // not yet produced a turn-completion / permission hook event.
    if (target.pendingTurnAfterSeq !== undefined) return null;

    const pid = this.deps.ptyManager.getPid(target.id);
    const state = pid !== undefined ? this.deps.activityTracker.activityState(pid) : undefined;
    const label = activityStateToLabel(state);

    if (state === ActivityState.NeedsInput && (waitFor === "any" || waitFor === "needs_input")) {
      return {
        id: target.id,
        kind: target.kind,
        status: "needs_input",
        exitCode: ControlExitCode.NeedsInput,
        activityState: label,
        activityCapabilities: caps,
        ...(caps.limitations ? { limitations: caps.limitations } : {}),
      };
    }

    // Do not report idle while queued messages are still waiting to be injected
    // and processed by the target agent.
    if (
      state === ActivityState.Idle &&
      target.queuedMessages.length === 0 &&
      (waitFor === "any" || waitFor === "idle")
    ) {
      return {
        id: target.id,
        kind: target.kind,
        status: "idle",
        exitCode: ControlExitCode.Idle,
        activityState: label,
        activityCapabilities: caps,
        ...(caps.limitations ? { limitations: caps.limitations } : {}),
      };
    }

    return null;
  }

  private handleActivityEvent(
    pid: number,
    eventType: string,
    snapshot: SessionActivitySnapshot,
  ): void {
    const terminalId = this.deps.ptyManager.findTerminalByPid(pid);
    if (!terminalId) return;

    const record = this.findAgentRecord(terminalId);
    if (!record) return;

    if (eventType === "user_prompt") {
      if (record.preserveDraftOnNextUserPrompt) {
        record.preserveDraftOnNextUserPrompt = false;
      } else {
        this.userInputTracker.markPromptSubmitted(record.id);
      }
    }

    // Clear pendingTurnAfterSeq only on a real turn boundary (stop / idle_prompt /
    // permission prompt) — never on session_start, which fires before an initial
    // CLI prompt starts executing.
    if (
      record.pendingTurnAfterSeq !== undefined &&
      snapshot.seq > record.pendingTurnAfterSeq &&
      (eventType === "stop" ||
        eventType === "idle_prompt" ||
        eventType === "permission_request" ||
        eventType === "permission_prompt")
    ) {
      record.pendingTurnAfterSeq = undefined;
    }

    // If this agent just finished a turn and has queued messages waiting,
    // drain them (unless the user is actively typing) and arm pendingTurnAfterSeq
    // BEFORE waking waiters so callers waiting for idle do not resolve early.
    let flushed = false;
    if (
      (eventType === "stop" || eventType === "idle_prompt") &&
      snapshot.state === ActivityState.Idle &&
      record.queuedMessages.length > 0 &&
      this.deps.ptyManager.isRunning(record.id)
    ) {
      flushed = this.tryFlushQueuedMessages(record.id, snapshot.seq);
    }

    if (!flushed && record.queuedMessages.length > 0) {
      this.emitAgentInboxChanged(record.id);
    }

    // Wake any waiters observing this agent.
    this.notifyWaitersForTarget(record.id);
  }

  private appendInboxMessage(target: AgentRecord, msg: AgentInboxMessage): AgentInboxMessage {
    target.inbox.push(msg);
    // Bound historical entries without evicting still-pending (queued/held) items
    // so pending messages never vanish from `get_agent_messages(pendingOnly)` or the banner.
    while (target.inbox.length > MAX_INBOX_MESSAGES) {
      const evictIdx = target.inbox.findIndex(
        (entry) => entry.status !== "queued" && entry.status !== "held",
      );
      if (evictIdx === -1) break;
      target.inbox.splice(evictIdx, 1);
    }
    return msg;
  }

  private updateInboxMessage(
    target: AgentRecord | null,
    inboxMessageId: string | undefined,
    patch: Partial<Pick<AgentInboxMessage, "status" | "deliveryMethod" | "deliveredAt">>,
  ): void {
    if (!target || !inboxMessageId) return;
    const entry = target.inbox.find((m) => m.id === inboxMessageId);
    if (!entry) return;
    Object.assign(entry, patch);
  }

  private cancelDeferredFlush(terminalId: string): void {
    const timer = this.deferredFlushTimers.get(terminalId);
    if (timer) {
      clearTimeout(timer);
      this.deferredFlushTimers.delete(terminalId);
    }
  }

  private scheduleDeferredFlush(terminalId: string): void {
    this.cancelDeferredFlush(terminalId);
    const record = this.agentRecords.get(terminalId);
    if (!record || record.queuedMessages.length === 0) return;

    const remaining = this.userInputTracker.remainingGraceMs(terminalId);
    if (remaining === null) return; // Stale-draft expiry disabled; wait for submit/clear.

    const timer = setTimeout(() => {
      this.deferredFlushTimers.delete(terminalId);
      this.tryFlushQueuedMessages(terminalId);
    }, Math.max(0, remaining));
    this.deferredFlushTimers.set(terminalId, timer);
  }

  private tryFlushQueuedMessages(terminalId: string, activitySeq?: number): boolean {
    const record = this.findAgentRecord(terminalId);
    if (!record || record.queuedMessages.length === 0) return false;
    if (this.flushingTerminals.has(record.id)) return false;
    if (!this.deps.ptyManager.isRunning(record.id)) return false;

    const pid = this.deps.ptyManager.getPid(record.id);
    const state = pid !== undefined ? this.deps.activityTracker.activityState(pid) : undefined;
    if (state === ActivityState.Working || state === ActivityState.NeedsInput) {
      return false;
    }

    const remaining = this.userInputTracker.remainingGraceMs(record.id);
    if (remaining === null) return false;
    if (remaining > 0) {
      this.scheduleDeferredFlush(record.id);
      return false;
    }

    this.cancelDeferredFlush(record.id);
    this.flushingTerminals.add(record.id);
    // Only arm the turn-completion watermark when the next drained batch will actually submit (`enter: true`).
    const seqBeforeFlush = record.queuedMessages[0]?.enter
      ? (activitySeq ?? this.deps.activityTracker.getCurrentSeq())
      : undefined;
    if (seqBeforeFlush !== undefined) {
      record.pendingTurnAfterSeq = seqBeforeFlush;
    }

    void this.enqueueSerializedPtyAction(record.id, async () => {
      try {
        if (!this.deps.ptyManager.isRunning(record.id) || record.queuedMessages.length === 0) {
          if (seqBeforeFlush !== undefined && record.pendingTurnAfterSeq === seqBeforeFlush) {
            record.pendingTurnAfterSeq = undefined;
          }
          return;
        }

        // Re-check activity and typing state at the head of the serialized chain
        // so a user who started typing or a newly busy agent is never interrupted.
        const livePid = this.deps.ptyManager.getPid(record.id);
        const liveState =
          livePid !== undefined ? this.deps.activityTracker.activityState(livePid) : undefined;
        const liveRemaining = this.userInputTracker.remainingGraceMs(record.id);
        if (
          liveState === ActivityState.Working ||
          liveState === ActivityState.NeedsInput ||
          liveRemaining === null ||
          liveRemaining > 0
        ) {
          if (seqBeforeFlush !== undefined && record.pendingTurnAfterSeq === seqBeforeFlush) {
            record.pendingTurnAfterSeq = undefined;
          }
          if (liveRemaining !== null && liveRemaining > 0) {
            this.scheduleDeferredFlush(record.id);
          }
          this.emitAgentInboxChanged(record.id);
          return;
        }

        const drained = this.drainNextTurnBatch(record.queuedMessages);
        this.emitAgentInboxChanged(record.id);

        const batchRes = await this.writeQueuedBatchToPtyUnchained(record.id, drained);
        const deliveredAt = new Date().toISOString();
        for (const item of batchRes.delivered) {
          this.updateInboxMessage(record, item.inboxMessageId, {
            status: "delivered",
            deliveredAt,
          });
        }
        if (batchRes.failed.length > 0) {
          if (
            batchRes.delivered.every((m) => !m.enter) &&
            seqBeforeFlush !== undefined &&
            record.pendingTurnAfterSeq === seqBeforeFlush
          ) {
            record.pendingTurnAfterSeq = undefined;
          }
          for (const item of batchRes.failed) {
            this.updateInboxMessage(record, item.inboxMessageId, {
              status: "failed",
            });
          }
          this.emitAgentInboxChanged(record.id);
        }
      } finally {
        this.flushingTerminals.delete(record.id);
        // If a fast stop/idle arrived while this flush was finishing and new
        // messages queued in the meantime, retry flushing immediately so they
        // are never stranded waiting for an unrelated future event.
        if (
          record.queuedMessages.length > 0 &&
          record.pendingTurnAfterSeq === undefined &&
          !record.exited &&
          this.deps.ptyManager.isRunning(record.id)
        ) {
          this.tryFlushQueuedMessages(record.id);
        }
      }
    }).catch((err) => {
      this.flushingTerminals.delete(record.id);
      console.error(`[control] Failed to flush queued messages for ${record.id}:`, err);
    });

    return true;
  }

  private emitAgentInboxChanged(terminalId: string): void {
    this.persistRecord(terminalId);
    const nextVersion = (this.inboxVersions.get(terminalId) ?? 0) + 1;
    this.inboxVersions.set(terminalId, nextVersion);
    if (!this.deps.onAgentInboxChanged) return;
    this.deps.onAgentInboxChanged(this.getPendingInboxState(terminalId, nextVersion));
  }

  private notifyWaitersForTarget(targetId: string): void {
    const set = this.activeWaiters.get(targetId);
    if (!set || set.size === 0) return;
    const target = this.findAgentRecord(targetId);
    if (!target) return;
    const caps = computeActivityCapabilities(
      target.kind,
      target.hooksActive,
      target.hooksDisabledReason,
    );

    for (const waiter of [...set]) {
      if (waiter.signal?.aborted) {
        waiter.cleanup();
        set.delete(waiter);
        continue;
      }
      const result = this.evaluateWaitCondition(target, waiter.waitFor, caps);
      if (result) waiter.resolve(result);
    }
    if (set.size === 0) this.activeWaiters.delete(targetId);
  }

  private tryWakeWaitingCaller(
    waitingCallerId: string,
    senderId: string,
    incoming: IncomingAgentMessage,
  ): boolean {
    const set = this.activeWaiters.get(senderId);
    if (!set || set.size === 0) return false;

    const sender = this.findAgentRecord(senderId);
    const caps = sender
      ? computeActivityCapabilities(sender.kind, sender.hooksActive, sender.hooksDisabledReason)
      : { working: false, idle: false, needsInput: false };

    for (const waiter of [...set]) {
      if (waiter.signal?.aborted) {
        waiter.cleanup();
        set.delete(waiter);
        continue;
      }
      if (waiter.callerAgentId !== waitingCallerId) continue;
      if (waiter.waitFor === "exit") continue;
      waiter.resolve({
        id: senderId,
        kind: incoming.fromKind,
        status: "message",
        exitCode: ControlExitCode.Message,
        activityState: this.currentActivityLabel(senderId),
        activityCapabilities: caps,
        message: incoming,
        ...(caps.limitations ? { limitations: caps.limitations } : {}),
      });
      return true;
    }
    if (set.size === 0) this.activeWaiters.delete(senderId);
    return false;
  }

  private enqueuePendingWaiterMessage(
    targetCallerId: string,
    senderId: string,
    incoming: IncomingAgentMessage,
    formattedText: string,
    inboxMessageId?: string,
  ): void {
    const key = `${targetCallerId}\0${senderId}`;
    const list = this.pendingWaiterMessages.get(key) ?? [];
    const entry: PendingWaiterMessage = {
      targetCallerId,
      senderId,
      incoming,
      formattedText,
      inboxMessageId,
      timer: setTimeout(() => {
        // Waiter did not resume — fall back to normal queued/PTY delivery so
        // the message is never lost. Transfer its pending capacity reservation
        // atomically from `pendingWaiterMessages` to `inFlightSendCount` so
        // concurrent bursts cannot steal its slot while it waits in the chain.
        const current = this.pendingWaiterMessages.get(key);
        if (!current) return;
        const idx = current.indexOf(entry);
        if (idx === -1) return;
        this.inFlightSendCount.set(
          targetCallerId,
          (this.inFlightSendCount.get(targetCallerId) ?? 0) + 1,
        );
        current.splice(idx, 1);
        if (current.length === 0) this.pendingWaiterMessages.delete(key);

        let reservationHeld = true;
        const releaseReservation = () => {
          if (!reservationHeld) return;
          reservationHeld = false;
          const cur = this.inFlightSendCount.get(targetCallerId) ?? 0;
          if (cur <= 1) this.inFlightSendCount.delete(targetCallerId);
          else this.inFlightSendCount.set(targetCallerId, cur - 1);
        };

        void this.enqueueSerializedPtyAction(targetCallerId, async () => {
          try {
            const target = this.findAgentRecord(targetCallerId);
            if (!target || !this.deps.ptyManager.isRunning(target.id)) {
              this.updateInboxMessage(target, inboxMessageId, { status: "failed" });
              this.emitAgentInboxChanged(targetCallerId);
              return;
            }
            const pid = this.deps.ptyManager.getPid(target.id);
            const state = pid !== undefined ? this.deps.activityTracker.activityState(pid) : undefined;
            const caps = computeActivityCapabilities(
              target.kind,
              target.hooksActive,
              target.hooksDisabledReason,
            );
            const isBusy =
              (state === ActivityState.Working || state === ActivityState.NeedsInput) && caps.idle;
            const turnInFlight = target.pendingTurnAfterSeq !== undefined && caps.idle;
            const userTyping = this.userInputTracker.isActivelyTyping(target.id);
            const queueNonEmpty = target.queuedMessages.length > 0;
            if (isBusy || turnInFlight || userTyping || queueNonEmpty) {
              this.updateInboxMessage(target, inboxMessageId, {
                status: "queued",
                deliveryMethod: "queued",
              });
              target.queuedMessages.push({
                formattedText,
                rawText: incoming.text,
                fromAgentId: senderId,
                queuedAt: Date.now(),
                inboxMessageId,
                enter: true,
              });
              releaseReservation();
              if (userTyping && !isBusy && !turnInFlight) {
                this.scheduleDeferredFlush(target.id);
              }
              this.emitAgentInboxChanged(target.id);
            } else {
              releaseReservation();
              const seqBefore = this.deps.activityTracker.getCurrentSeq();
              target.pendingTurnAfterSeq = seqBefore;
              const writeRes = await this.writePayloadToPtyUnchained(target.id, formattedText, {
                raw: false,
                enter: true,
              });
              if (!writeRes.ok) {
                if (target.pendingTurnAfterSeq === seqBefore) {
                  target.pendingTurnAfterSeq = undefined;
                }
                this.updateInboxMessage(target, inboxMessageId, { status: "failed" });
                this.emitAgentInboxChanged(target.id);
                return;
              }
              this.updateInboxMessage(target, inboxMessageId, {
                status: "delivered",
                deliveryMethod: "immediate",
                deliveredAt: new Date().toISOString(),
              });
              this.emitAgentInboxChanged(target.id);
            }
          } finally {
            releaseReservation();
          }
        }).catch((err) => {
          releaseReservation();
          console.error(`[control] Failed held-message fallback for ${targetCallerId}:`, err);
        });
      }, RECENT_WAITER_GRACE_MS),
    };
    list.push(entry);
    this.pendingWaiterMessages.set(key, list);
  }

  private consumePendingWaiterMessage(
    callerId: string,
    senderId: string,
  ): PendingWaiterMessage | null {
    const key = `${callerId}\0${senderId}`;
    const list = this.pendingWaiterMessages.get(key);
    if (!list || list.length === 0) return null;
    const item = list.shift()!;
    clearTimeout(item.timer);
    if (list.length === 0) this.pendingWaiterMessages.delete(key);
    this.updateInboxMessage(this.findAgentRecord(callerId), item.inboxMessageId, {
      status: "delivered",
      deliveryMethod: "woke_waiter",
      deliveredAt: new Date().toISOString(),
    });
    this.emitAgentInboxChanged(callerId);
    return item;
  }

  private countPendingForTarget(terminalId: string): number {
    const record = this.agentRecords.get(terminalId);
    let count = (record?.queuedMessages.length ?? 0) + (this.inFlightSendCount.get(terminalId) ?? 0);
    for (const [key, list] of this.pendingWaiterMessages) {
      const [callerId] = key.split("\0");
      if (callerId === terminalId) {
        count += list.length;
      }
    }
    return count;
  }

  /**
   * Drain a single turn-safe batch from the front of `queue`:
   * - If the head item submits (`enter: true`), combine all consecutive
   *   `enter: true` items into one turn and stop before any `enter: false` item.
   * - If the head item does not submit (`enter: false`), drain consecutive
   *   `enter: false` items and stop before any `enter: true` item.
   */
  private drainNextTurnBatch(queue: QueuedMessage[]): QueuedMessage[] {
    if (queue.length === 0) return [];
    const headEnter = queue[0]!.enter;
    let end = 1;
    while (end < queue.length && queue[end]!.enter === headEnter) {
      end++;
    }
    return queue.splice(0, end);
  }

  private async enqueueSerializedPtyAction<T>(
    terminalId: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const prev = this.ptyWriteChains.get(terminalId);
    // Execute synchronously up to the first `await` when uncontended so callers
    // arm watermarks (e.g. pendingTurnAfterSeq) before returning to the event loop.
    const next = prev ? prev.catch(() => {}).then(fn) : (async () => fn())();
    this.ptyWriteChains.set(terminalId, next);
    try {
      return await next;
    } finally {
      if (this.ptyWriteChains.get(terminalId) === next) {
        this.ptyWriteChains.delete(terminalId);
      }
    }
  }

  private async writeQueuedBatchToPtyUnchained(
    terminalId: string,
    drained: QueuedMessage[],
  ): Promise<{ delivered: QueuedMessage[]; failed: QueuedMessage[]; reason?: string }> {
    if (drained.length === 0) return { delivered: [], failed: [] };
    if (drained.every((m) => m.enter)) {
      const combined = drained.map((m) => m.formattedText).join("\n\n");
      const res = await this.writePayloadToPtyUnchained(terminalId, combined, {
        raw: false,
        enter: true,
      });
      return res.ok
        ? { delivered: drained, failed: [] }
        : { delivered: [], failed: drained, reason: res.reason };
    }
    const delivered: QueuedMessage[] = [];
    for (let i = 0; i < drained.length; i++) {
      const item = drained[i]!;
      const res = await this.writePayloadToPtyUnchained(terminalId, item.formattedText, {
        raw: false,
        enter: item.enter,
      });
      if (!res.ok) {
        return { delivered, failed: drained.slice(i), reason: res.reason };
      }
      delivered.push(item);
    }
    return { delivered, failed: [] };
  }

  private async writePayloadToPtyUnchained(
    terminalId: string,
    text: string,
    options: { raw: boolean; enter: boolean },
  ): Promise<{ ok: boolean; reason?: string }> {
    if (!this.deps.ptyManager.isRunning(terminalId)) {
      return { ok: false, reason: "pty_not_running" };
    }
    const safeText = options.raw ? text : sanitizeNonRawMessage(text);
    const hasNewlines = safeText.includes("\n") || safeText.includes("\r");
    // Use bracketed paste for non-raw multi-line input so TUI prompt editors
    // keep the entire message as one turn instead of submitting on each \n.
    const payload =
      !options.raw && hasNewlines ? `\x1b[200~${safeText}\x1b[201~` : safeText;

    // During a non-raw paste→Enter delay, briefly buffer concurrent human
    // keystrokes so they land cleanly at the next prompt AFTER `\r` rather than
    // being interleaved into the agent's paste and submitted prematurely.
    const shouldBufferHumanInput = options.enter && !options.raw && this.submitDelayMs > 0;
    const humanBuffer = shouldBufferHumanInput ? { chunks: [] as string[], interrupted: false } : null;
    if (humanBuffer) {
      this.activePasteBuffers.set(terminalId, humanBuffer);
    }

    let submitted = false;
    try {
      try {
        this.deps.ptyManager.write(terminalId, payload);
      } catch (err) {
        return { ok: false, reason: err instanceof Error ? err.message : String(err) };
      }

      if (options.enter) {
        if (this.submitDelayMs > 0) {
          // Scale pre-Enter delay for non-raw bracketed pastes so large
          // multi-KB messages finish ingesting in TUI editors before `\r`.
          const baseDelay =
            !options.raw && hasNewlines
              ? Math.max(this.submitDelayMs, MIN_BRACKETED_PASTE_SUBMIT_DELAY_MS)
              : this.submitDelayMs;
          const sizeBonus = !options.raw
            ? Math.ceil(Buffer.byteLength(payload, "utf-8") / 64)
            : 0;
          const delayMs = Math.min(MAX_SUBMIT_DELAY_MS, baseDelay + sizeBonus);
          await new Promise((r) => setTimeout(r, delayMs));
        }
        if (humanBuffer?.interrupted) {
          return { ok: false, reason: "interrupted_by_user" };
        }
        if (!this.deps.ptyManager.isRunning(terminalId)) {
          return { ok: false, reason: "pty_exited_before_enter" };
        }
        // Set preserveDraftOnNextUserPrompt BEFORE writing `\r` (and only when an
        // actual dirty draft was buffered, not mere grace) so a fast `user_prompt`
        // hook fired by this injected `\r` never clears the user's buffered draft.
        const rec = this.agentRecords.get(terminalId);
        const armedPreserve =
          !!rec &&
          !!humanBuffer &&
          humanBuffer.chunks.length > 0 &&
          this.userInputTracker.hasDirtyDraft(terminalId);
        if (armedPreserve && rec) {
          rec.preserveDraftOnNextUserPrompt = true;
        }
        try {
          this.deps.ptyManager.write(terminalId, "\r");
          submitted = true;
        } catch (err) {
          if (armedPreserve && rec) {
            rec.preserveDraftOnNextUserPrompt = false;
          }
          return { ok: false, reason: err instanceof Error ? err.message : String(err) };
        }
      }
      return { ok: true };
    } finally {
      if (humanBuffer && this.activePasteBuffers.get(terminalId) === humanBuffer) {
        this.activePasteBuffers.delete(terminalId);
        if (humanBuffer.chunks.length > 0 && this.deps.ptyManager.isRunning(terminalId)) {
          if (!submitted) {
            const rec = this.agentRecords.get(terminalId);
            if (rec) rec.preserveDraftOnNextUserPrompt = false;
          }
          try {
            this.deps.ptyManager.write(terminalId, humanBuffer.chunks.join(""));
          } catch {
            // Terminal exited while flushing buffered human keystrokes.
          }
        }
      }
    }
  }

  private currentActivityLabel(terminalId: string): AgentActivityLabel {
    const pid = this.deps.ptyManager.getPid(terminalId);
    if (pid === undefined) return "unknown";
    return activityStateToLabel(this.deps.activityTracker.activityState(pid));
  }

  private resolveOptionalSender(fromAgentId?: string): SenderHeaderInfo | null {
    if (!fromAgentId?.trim()) return null;
    const id = fromAgentId.trim();
    if (this.nonAgentTerminalIds.has(id)) return null;
    const record = this.findAgentRecord(id);
    if (!record) return null;
    const ws = this.findWorkspaceForPath(record.workspacePath);
    return {
      id: record.id,
      kind: record.kind,
      workspaceName: ws?.name ?? record.workspacePath.split("/").pop(),
    };
  }

  /**
   * Look up an agent by ID, strictly refusing non-agent terminals (shell/editor)
   * with HTTP 403 so agents cannot use the control API to escape into shells.
   */
  private assertControllableAgent(id: string): AgentRecord {
    const trimmed = id?.trim();
    if (!trimmed) {
      throw new ControlError(400, "invalid_request", "Agent ID is required");
    }

    if (this.nonAgentTerminalIds.has(trimmed)) {
      throw new ControlError(
        403,
        "forbidden_non_agent",
        `Terminal ${trimmed} is not an agent session. Only agent tabs (claude, codex, pi, antigravity) can be controlled.`,
      );
    }

    const existing = this.agentRecords.get(trimmed);
    if (existing) return existing;

    // Scan persisted/live pane trees in case the tab was restored or created
    // before ControlService recorded it.
    const paneEntry = this.findTabInPaneTrees(trimmed);
    if (paneEntry) {
      if (!isAgentKind(paneEntry.kind)) {
        this.nonAgentTerminalIds.add(trimmed);
        throw new ControlError(
          403,
          "forbidden_non_agent",
          `Terminal ${trimmed} (${paneEntry.kind}) is not an agent session. Only agent tabs (claude, codex, pi, antigravity) can be controlled.`,
        );
      }
      const hookStatus = this.consumePendingHookStatus(paneEntry.workspacePath, paneEntry.kind);
      const materialized: AgentRecord = {
        id: trimmed,
        kind: paneEntry.kind,
        label: paneEntry.label,
        workspacePath: paneEntry.workspacePath,
        createdAt: new Date().toISOString(),
        hooksActive: hookStatus.hooksActive,
        hooksDisabledReason: hookStatus.hooksDisabledReason,
        exited: !this.deps.ptyManager.isRunning(trimmed),
        queuedMessages: [],
        inbox: [],
      };
      this.agentRecords.set(trimmed, materialized);
      return materialized;
    }

    throw new ControlError(404, "agent_not_found", `Agent session not found: ${trimmed}`);
  }

  private findAgentRecord(id: string): AgentRecord | null {
    const existing = this.agentRecords.get(id);
    if (existing) return existing;
    const paneEntry = this.findTabInPaneTrees(id);
    if (paneEntry && isAgentKind(paneEntry.kind)) {
      const hookStatus = this.consumePendingHookStatus(paneEntry.workspacePath, paneEntry.kind);
      const materialized: AgentRecord = {
        id,
        kind: paneEntry.kind,
        label: paneEntry.label,
        workspacePath: paneEntry.workspacePath,
        createdAt: new Date().toISOString(),
        hooksActive: hookStatus.hooksActive,
        hooksDisabledReason: hookStatus.hooksDisabledReason,
        exited: !this.deps.ptyManager.isRunning(id),
        queuedMessages: [],
        inbox: [],
      };
      this.agentRecords.set(id, materialized);
      return materialized;
    }
    return null;
  }

  private findTabInPaneTrees(terminalId: string): {
    workspacePath: string;
    kind: string;
    label: string;
    sessionId?: string;
  } | null {
    const trees = this.deps.sessionStateManager.getAllPaneStates();
    for (const [workspacePath, tree] of Object.entries(trees)) {
      const hit = walkFindTerminal(tree, terminalId);
      if (hit) {
        return {
          workspacePath,
          kind: hit.kind,
          label: hit.label ?? hit.kind,
          sessionId: hit.sessionID ?? hit.sessionId,
        };
      }
    }
    return null;
  }

  private collectAllAgents(): AgentRecord[] {
    const byId = new Map<string, AgentRecord>();

    // First include everything in sessionStateManager pane trees (agents only).
    const trees = this.deps.sessionStateManager.getAllPaneStates();
    for (const [workspacePath, tree] of Object.entries(trees)) {
      for (const tab of walkAllTerminalTabs(tree)) {
        if (!tab.terminalId || !isAgentKind(tab.kind)) continue;
        const existing = this.agentRecords.get(tab.terminalId);
        if (existing) {
          existing.label = tab.label ?? existing.label;
          byId.set(tab.terminalId, existing);
        } else {
          const hookStatus = this.consumePendingHookStatus(workspacePath, tab.kind);
          const rec: AgentRecord = {
            id: tab.terminalId,
            kind: tab.kind,
            label: tab.label ?? defaultAgentLabel(tab.kind),
            workspacePath,
            createdAt: new Date().toISOString(),
            hooksActive: hookStatus.hooksActive,
            hooksDisabledReason: hookStatus.hooksDisabledReason,
            exited: !this.deps.ptyManager.isRunning(tab.terminalId),
            queuedMessages: [],
            inbox: [],
          };
          this.agentRecords.set(tab.terminalId, rec);
          byId.set(tab.terminalId, rec);
        }
      }
    }

    // Also include freshly launched agents whose webview paneTreeChanged hasn't
    // arrived yet (so launch -> list is immediately consistent).
    for (const [id, rec] of this.agentRecords) {
      if (!byId.has(id) && (this.deps.ptyManager.isRunning(id) || !rec.exited)) {
        byId.set(id, rec);
      }
    }

    return Array.from(byId.values());
  }

  private toAgentInfo(record: AgentRecord): ControlAgentInfo {
    const running = this.deps.ptyManager.isRunning(record.id);
    const pid = running ? this.deps.ptyManager.getPid(record.id) : undefined;
    const ws = this.findWorkspaceForPath(record.workspacePath);
    const paneTab = this.findTabInPaneTrees(record.id);
    const caps = computeActivityCapabilities(
      record.kind,
      record.hooksActive,
      record.hooksDisabledReason,
    );

    return {
      id: record.id,
      kind: record.kind,
      label: paneTab?.label ?? record.label,
      workspacePath: record.workspacePath,
      workspaceId: ws?.id,
      workspaceName: ws?.name,
      running,
      pid,
      sessionId: paneTab?.sessionId,
      activityState: pid !== undefined ? activityStateToLabel(this.deps.activityTracker.activityState(pid)) : "unknown",
      activityCapabilities: caps,
      parentAgentId: record.parentAgentId,
      lastSenderAgentId: record.lastSenderAgentId,
      queuedMessageCount: record.queuedMessages.length,
      userTyping: this.userInputTracker.isActivelyTyping(record.id),
      createdAt: record.createdAt,
    };
  }

  private toWorkspaceInfo(repo: SourceRepo, ws: TempestWorkspace): ControlWorkspaceInfo {
    const pids = this.deps.activityTracker.pidsForCWD(ws.path);
    const state = this.deps.activityTracker.aggregateState(pids);
    const activityState: AgentActivityLabel | "none" =
      state === undefined ? "none" : activityStateToLabel(state);
    return {
      id: ws.id,
      name: ws.name,
      path: ws.path,
      repoId: repo.id,
      repoName: repo.name,
      repoPath: repo.path,
      activityState,
      status: ws.status,
    };
  }

  private findWorkspaceForPath(targetPath: string): TempestWorkspace | undefined {
    if (!targetPath) return undefined;
    const normalized = targetPath.replace(/\/+$/, "");
    const all = this.deps.workspaceManager.getAllWorkspaces();
    const exact = all.find((w) => w.path.replace(/\/+$/, "") === normalized);
    if (exact) return exact;

    // Longest prefix match (e.g. a shell or agent whose cwd is a subdirectory).
    let best: TempestWorkspace | undefined;
    for (const w of all) {
      const wsNorm = w.path.replace(/\/+$/, "");
      if (normalized.startsWith(`${wsNorm}/`)) {
        if (!best || wsNorm.length > best.path.length) best = w;
      }
    }
    return best;
  }

  private resolveRepo(
    spec?: string,
    callerWorkspace?: string,
    cwdFallback?: string,
  ): SourceRepo {
    const repos = this.deps.workspaceManager.getRepos();
    if (spec?.trim()) {
      const q = spec.trim();
      const exact = repos.find((r) => r.id === q || r.path === q || r.name === q);
      if (exact) return exact;
      const lower = q.toLowerCase();
      const ciMatches = repos.filter((r) => r.name.toLowerCase() === lower);
      if (ciMatches.length === 1) return ciMatches[0]!;
      if (ciMatches.length > 1) {
        throw new ControlError(
          400,
          "ambiguous_repo",
          `Repository '${q}' is ambiguous. Specify one of: ${ciMatches.map((r) => r.id).join(", ")}`,
        );
      }
      throw new ControlError(404, "repo_not_found", `Repository not found: ${q}`);
    }

    const contextPath = callerWorkspace ?? cwdFallback;
    if (contextPath) {
      const ws = this.findWorkspaceForPath(contextPath);
      if (ws) {
        const repo = repos.find((r) => r.path === ws.repoPath);
        if (repo) return repo;
      }
    }

    if (repos.length === 1) return repos[0]!;
    throw new ControlError(
      400,
      "repo_required",
      "Specify --repo <id|name> (no workspace context and multiple repositories are configured)",
    );
  }

  private resolveWorkspace(spec?: string, cwdFallback?: string): TempestWorkspace {
    const all = this.deps.workspaceManager.getAllWorkspaces();
    if (!spec?.trim()) {
      if (cwdFallback) {
        const ws = this.findWorkspaceForPath(cwdFallback);
        if (ws) return ws;
      }
      throw new ControlError(
        400,
        "workspace_required",
        "Specify --workspace <id|name|path> (caller is not inside a known Tempest workspace)",
      );
    }

    const q = spec.trim().replace(/\/+$/, "");
    // 1. Exact ID or path match
    const byIdOrPath = all.find((w) => w.id === q || w.path.replace(/\/+$/, "") === q);
    if (byIdOrPath) return byIdOrPath;

    // 2. Prefix match if q looks like a filesystem path inside a workspace
    if (q.startsWith("/")) {
      const byPrefix = this.findWorkspaceForPath(q);
      if (byPrefix) return byPrefix;
    }

    // 3. `repoName/workspaceName` form
    if (q.includes("/")) {
      const repos = this.deps.workspaceManager.getRepos();
      const [repoName, wsName] = q.split("/", 2);
      const repo = repos.find((r) => r.name === repoName || r.id === repoName);
      if (repo && wsName) {
        const match = this.deps.workspaceManager
          .getWorkspaces(repo.id)
          .find((w) => w.name === wsName);
        if (match) return match;
      }
    }

    // 4. Exact workspace name
    const byName = all.filter((w) => w.name === q);
    if (byName.length === 1) return byName[0]!;
    if (byName.length > 1) {
      // Disambiguate by preferring the caller's repo if available.
      if (cwdFallback) {
        const callerWs = this.findWorkspaceForPath(cwdFallback);
        if (callerWs) {
          const sameRepo = byName.find((w) => w.repoPath === callerWs.repoPath);
          if (sameRepo) return sameRepo;
        }
      }
      throw new ControlError(
        400,
        "ambiguous_workspace",
        `Workspace name '${q}' matches multiple repos. Specify --workspace with a path, id, or <repo>/<workspace>: ${byName.map((w) => w.path).join(", ")}`,
      );
    }

    throw new ControlError(404, "workspace_not_found", `Workspace not found: ${spec}`);
  }
}

function walkFindTerminal(node: PaneNodeState | null | undefined, terminalId: string): any | null {
  if (!node) return null;
  if (node.type === "leaf") {
    for (const tab of node.pane.tabs) {
      if (tab.terminalId === terminalId) return tab;
    }
    return null;
  }
  for (const child of node.children) {
    const hit = walkFindTerminal(child, terminalId);
    if (hit) return hit;
  }
  return null;
}

function walkAllTerminalTabs(node: PaneNodeState | null | undefined): any[] {
  if (!node) return [];
  if (node.type === "leaf") {
    return node.pane.tabs.filter((t) => !!t.terminalId);
  }
  const out: any[] = [];
  for (const child of node.children) {
    out.push(...walkAllTerminalTabs(child));
  }
  return out;
}

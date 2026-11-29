import { PaneTabKind, type SourceRepo, type TempestWorkspace } from "../../shared/ipc-types";

export const AGENT_KINDS = ["claude", "codex", "pi", "antigravity"] as const;
export type AgentKind = (typeof AGENT_KINDS)[number];

export function isAgentKind(value: unknown): value is AgentKind {
  return typeof value === "string" && (AGENT_KINDS as readonly string[]).includes(value);
}

export function agentKindToPaneTabKind(kind: AgentKind): PaneTabKind {
  switch (kind) {
    case "claude":
      return PaneTabKind.Claude;
    case "codex":
      return PaneTabKind.Codex;
    case "pi":
      return PaneTabKind.Pi;
    case "antigravity":
      return PaneTabKind.Antigravity;
  }
}

export function defaultAgentLabel(kind: AgentKind): string {
  switch (kind) {
    case "claude":
      return "Claude";
    case "codex":
      return "Codex";
    case "pi":
      return "Pi";
    case "antigravity":
      return "Antigravity";
  }
}

export type AgentActivityLabel = "working" | "needs_input" | "idle" | "unknown";

export interface ActivityCapabilities {
  working: boolean;
  idle: boolean;
  needsInput: boolean;
  /** Set when activity hooks are unavailable for this agent/session. */
  reason?: string;
  /** Partial-coverage caveats (e.g. Antigravity lacks a permission hook). */
  limitations?: string[];
}

export const ControlExitCode = {
  Idle: 0,
  Error: 1,
  NeedsInput: 2,
  Exited: 3,
  Unsupported: 4,
  Message: 5,
  Timeout: 124,
} as const;

export type ControlExitCodeValue = (typeof ControlExitCode)[keyof typeof ControlExitCode];

export interface ControlRepoInfo {
  id: string;
  name: string;
  path: string;
  vcsType: SourceRepo["vcsType"];
}

export interface ControlWorkspaceInfo {
  id: string;
  name: string;
  path: string;
  repoId: string;
  repoName: string;
  repoPath: string;
  activityState: AgentActivityLabel | "none";
  status: TempestWorkspace["status"];
}

export interface ControlAgentInfo {
  id: string;
  kind: AgentKind;
  label: string;
  workspacePath: string;
  workspaceId?: string;
  workspaceName?: string;
  running: boolean;
  pid?: number;
  sessionId?: string;
  activityState: AgentActivityLabel;
  activityCapabilities: ActivityCapabilities;
  parentAgentId?: string;
  lastSenderAgentId?: string;
  queuedMessageCount: number;
  userTyping?: boolean;
  createdAt?: string;
}

export interface LaunchAgentParams {
  agent: AgentKind;
  prompt?: string;
  workspace?: string;
  cwdFallback?: string;
  model?: string;
  effort?: string;
  planMode?: boolean;
  label?: string;
  focus?: boolean;
  /** Explicit sender agent ID (overrides caller header if given). */
  fromAgentId?: string;
  /** Suppress the `[Tempest message from ...]` header on the initial prompt. */
  noHeader?: boolean;
}

export interface LaunchAgentResult {
  id: string;
  kind: AgentKind;
  label: string;
  workspacePath: string;
  workspaceId?: string;
  workspaceName?: string;
  pid?: number;
  parentAgentId?: string;
  activityCapabilities: ActivityCapabilities;
  headerAttached: boolean;
}

export interface CreateWorkspaceParams {
  name: string;
  repo?: string;
  callerWorkspace?: string;
  cwdFallback?: string;
  branch?: string;
  useExistingBranch?: boolean;
  agent?: AgentKind;
  prompt?: string;
  model?: string;
  effort?: string;
  planMode?: boolean;
  label?: string;
  focus?: boolean;
  fromAgentId?: string;
  noHeader?: boolean;
}

export interface CreateWorkspaceResult {
  workspace: ControlWorkspaceInfo;
  prepareScriptError?: string;
  agent?: LaunchAgentResult;
}

export interface SendAgentMessageParams {
  targetId: string;
  message: string;
  fromAgentId?: string;
  noHeader?: boolean;
  raw?: boolean;
  now?: boolean;
  enter?: boolean;
}

export interface SendAgentMessageResult {
  targetId: string;
  delivered: "immediate" | "queued" | "woke_waiter" | "held";
  queueLength?: number;
  headerAttached: boolean;
  reason?: string;
}

export interface ReadAgentOutputParams {
  targetId: string;
  lines?: number;
  raw?: boolean;
}

export interface ReadAgentOutputResult {
  id: string;
  kind: AgentKind;
  running: boolean;
  source: "xterm" | "ring_buffer" | "scrollback_cache";
  lines: string[];
  text: string;
}

export type WaitTarget = "any" | "idle" | "needs_input" | "exit" | "message";

export interface IncomingAgentMessage {
  fromAgentId: string;
  fromKind: AgentKind;
  fromWorkspaceName?: string;
  text: string;
  receivedAt: string;
}

export interface AgentInboxMessage {
  id: string;
  fromAgentId?: string;
  fromKind?: AgentKind;
  fromWorkspaceName?: string;
  text: string;
  receivedAt: string;
  status: "queued" | "held" | "delivered" | "dismissed" | "failed";
  deliveryMethod: "immediate" | "queued" | "woke_waiter" | "held" | "manual";
  deliveredAt?: string;
}

export interface GetAgentMessagesParams {
  targetId: string;
  limit?: number;
  pendingOnly?: boolean;
}

export interface GetAgentMessagesResult {
  id: string;
  kind: AgentKind;
  running: boolean;
  queuedMessageCount: number;
  userTyping: boolean;
  messages: AgentInboxMessage[];
}

export interface WaitAgentParams {
  targetId: string;
  callerAgentId?: string;
  waitFor?: WaitTarget;
  /** Maximum duration for this single wait call (ms). Used for bounded slices. */
  sliceMs?: number;
  /** Optional AbortSignal so disconnected wait requests clean up immediately. */
  signal?: AbortSignal;
  /**
   * Whether a slice timeout should arm the brief grace window for a following
   * slice. Defaults to true; callers on their final slice can set false.
   */
  recordGraceWindow?: boolean;
}

export type WaitAgentStatus =
  | "idle"
  | "needs_input"
  | "exited"
  | "unsupported"
  | "message"
  | "pending"
  | "timeout";

export interface WaitAgentResult {
  id: string;
  kind: AgentKind;
  status: WaitAgentStatus;
  exitCode: ControlExitCodeValue;
  activityState: AgentActivityLabel;
  activityCapabilities: ActivityCapabilities;
  processExitCode?: number;
  message?: IncomingAgentMessage;
  reason?: string;
  limitations?: string[];
}

export interface WhoamiResult {
  agentId: string | null;
  kind?: AgentKind;
  label?: string;
  workspacePath?: string;
  workspaceId?: string;
  workspaceName?: string;
  repoId?: string;
  parentAgentId?: string;
  lastSenderAgentId?: string;
  activityState?: AgentActivityLabel;
  activityCapabilities?: ActivityCapabilities;
}

export interface ControlDiscoveryInfo {
  socketPath: string;
  token: string;
  pid: number;
  startedAt: string;
}

export class ControlError extends Error {
  readonly status: number;
  readonly code: string;
  readonly exitCode: ControlExitCodeValue;

  constructor(
    status: number,
    code: string,
    message: string,
    exitCode: ControlExitCodeValue = ControlExitCode.Error,
  ) {
    super(message);
    this.name = "ControlError";
    this.status = status;
    this.code = code;
    this.exitCode = exitCode;
  }
}

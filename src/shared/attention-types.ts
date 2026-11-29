import { ActivityState, PaneTabKind } from "./ipc-types";

/**
 * Per-agent attention state.
 * Priority order (most urgent first): needs_input > done_unseen > working > idle.
 */
export type AgentAttentionState =
  | "needs_input"
  | "done_unseen"
  | "working"
  | "idle";

export const ATTENTION_PRIORITY: Record<AgentAttentionState, number> = {
  needs_input: 0,
  done_unseen: 1,
  working: 2,
  idle: 3,
};

export function isWaitingAttentionState(
  state: AgentAttentionState | undefined,
): boolean {
  return state === "needs_input" || state === "done_unseen";
}

/** Return the higher-priority attention state between `a` and `b`. */
export function higherAttentionState(
  a: AgentAttentionState | undefined,
  b: AgentAttentionState | undefined,
): AgentAttentionState | undefined {
  if (!a) return b;
  if (!b) return a;
  return ATTENTION_PRIORITY[a] <= ATTENTION_PRIORITY[b] ? a : b;
}

/** Roll up a collection of per-tab attention states using priority needs_input > done_unseen > working > idle. */
export function rollupAttentionStates(
  states: Iterable<AgentAttentionState | undefined>,
): AgentAttentionState | undefined {
  let best: AgentAttentionState | undefined;
  for (const state of states) {
    best = higherAttentionState(best, state);
    if (best === "needs_input") break;
  }
  return best;
}

export function activityStateToAttention(
  state: ActivityState | undefined,
): AgentAttentionState | undefined {
  if (state === ActivityState.NeedsInput) return "needs_input";
  if (state === ActivityState.Working) return "working";
  if (state === ActivityState.Idle) return "idle";
  return undefined;
}

export function isAgentTabKind(kind: PaneTabKind | string | undefined): boolean {
  return (
    kind === PaneTabKind.Claude ||
    kind === PaneTabKind.Codex ||
    kind === PaneTabKind.Pi ||
    kind === PaneTabKind.Antigravity
  );
}

export interface AgentAttentionRecord {
  terminalId: string;
  workspacePath: string;
  workspaceName?: string;
  tabKind?: PaneTabKind;
  tabLabel?: string;
  state: AgentAttentionState;
  /** Epoch ms when the current state began. */
  since: number;
  /** Epoch ms when the active turn started. */
  turnStartedAt?: number;
  /** True once hook events have been observed for this terminal (used for OSC 9/99 dedup). */
  hooksActive?: boolean;
}

export interface AttentionSnapshot {
  byTerminalId: Record<string, AgentAttentionRecord>;
  byWorkspacePath: Record<string, AgentAttentionState>;
  /** Count of non-muted agents waiting on the user (needs_input + done_unseen). */
  badgeCount: number;
}

export const MACOS_SYSTEM_SOUNDS = [
  "Glass",
  "Pop",
  "Tink",
  "Ping",
  "Purr",
  "Submarine",
  "Hero",
  "Funk",
  "Bottle",
  "Frog",
  "Morse",
  "Basso",
  "Sosumi",
] as const;

export const DEFAULT_NOTIFICATION_SOUND = "Glass";

export interface NotificationsConfig {
  /** Quick master silence toggle (top toolbar). Preserves all individual settings below. Default: false. */
  silenced?: boolean;
  /** Notify when an agent needs input (permission prompt / question). Default: true. */
  notifyOnNeedsInput?: boolean;
  /** Notify when an agent finishes a turn while the user is not looking at its tab. Default: true. */
  notifyOnTurnFinished?: boolean;
  /** Play a sound alongside notifications. Default: false. */
  playSound?: boolean;
  /** macOS system sound name (e.g. "Glass", "Pop", "Tink"). Default: "Glass". */
  soundName?: string;
  /** Show waiting agent count on the macOS Dock icon. Default: true. */
  showDockBadge?: boolean;
  /** Workspace paths muted from notifications, sounds, and Dock badge count. */
  mutedWorkspacePaths?: string[];
}

export interface ResolvedNotificationsConfig {
  silenced: boolean;
  notifyOnNeedsInput: boolean;
  notifyOnTurnFinished: boolean;
  playSound: boolean;
  soundName: string;
  showDockBadge: boolean;
  mutedWorkspacePaths: string[];
}

export function resolveNotificationsConfig(
  cfg?: NotificationsConfig,
): ResolvedNotificationsConfig {
  return {
    silenced: cfg?.silenced === true,
    notifyOnNeedsInput: cfg?.notifyOnNeedsInput !== false,
    notifyOnTurnFinished: cfg?.notifyOnTurnFinished !== false,
    playSound: cfg?.playSound === true,
    soundName:
      typeof cfg?.soundName === "string" && cfg.soundName.trim().length > 0
        ? cfg.soundName
        : DEFAULT_NOTIFICATION_SOUND,
    showDockBadge: cfg?.showDockBadge !== false,
    mutedWorkspacePaths: Array.isArray(cfg?.mutedWorkspacePaths)
      ? cfg.mutedWorkspacePaths
      : [],
  };
}

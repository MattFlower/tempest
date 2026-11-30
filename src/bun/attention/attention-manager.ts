import {
  activityStateToAttention,
  higherAttentionState,
  isWaitingAttentionState,
  resolveNotificationsConfig,
  type AgentAttentionRecord,
  type AgentAttentionState,
  type AttentionSnapshot,
} from "../../shared/attention-types";
import {
  ActivityState,
  PaneTabKind,
  type AppConfig,
  type HookEvent,
} from "../../shared/ipc-types";
import type { SessionActivitySnapshot } from "../hooks/session-activity-tracker";
import type { NativeNotificationRequest } from "../native/macos-attention";

export interface AttentionTerminalMetadata {
  terminalId: string;
  workspacePath: string;
  workspaceName?: string;
  tabKind?: PaneTabKind;
  tabLabel?: string;
  hooksActive?: boolean;
}

export interface AttentionManagerDeps {
  getConfig: () => AppConfig;
  findTerminalByPid: (pid: number) => string | undefined;
  getWorkspaceName?: (workspacePath: string) => string | undefined;
  getFallbackCwdStates?: () => Record<string, ActivityState>;
  onRemoveTrackedPid?: (pid: number) => void;
  isHooksActiveForTerminal?: (terminalId: string) => boolean;
  postNotification: (req: NativeNotificationRequest) => void;
  removeNotification?: (identifier: string) => void;
  setDockBadge: (label: string) => void;
  playSound: (soundName: string) => void;
  onSnapshotChanged?: (snapshot: AttentionSnapshot) => void;
  now?: () => number;
  setTimeoutFn?: typeof setTimeout;
  clearTimeoutFn?: typeof clearTimeout;
  /** Debounce before firing a needs_input OS notification (default 500ms). */
  needsInputDebounceMs?: number;
  /** Debounce before firing a turn-finished OS notification (default 1500ms). */
  turnFinishedDebounceMs?: number;
  /** Turns shorter than this suppress OS notification + sound (default 3000ms). */
  minTurnDurationForNotificationMs?: number;
  /** Minimum interval between played notification sounds (default 2000ms). */
  soundCooldownMs?: number;
}

interface InternalRecord extends AgentAttentionRecord {
  /** Which waiting state we have already fired an OS notification for during this cycle. */
  notifiedState?: "needs_input" | "done_unseen";
  /** Identifier of the last delivered OS notification for this terminal. */
  deliveredNotificationId?: string;
}

const DEFAULT_NEEDS_INPUT_DEBOUNCE_MS = 500;
const DEFAULT_TURN_FINISHED_DEBOUNCE_MS = 1500;
const DEFAULT_MIN_TURN_DURATION_MS = 3000;
const DEFAULT_SOUND_COOLDOWN_MS = 2000;

function formatAgentDisplayName(kind?: PaneTabKind, label?: string): string {
  const trimmed = label?.trim();
  if (trimmed) return trimmed;
  switch (kind) {
    case PaneTabKind.Claude:
      return "Claude";
    case PaneTabKind.Codex:
      return "Codex";
    case PaneTabKind.Antigravity:
      return "Antigravity";
    case PaneTabKind.Pi:
      return "Pi";
    default:
      return "Agent";
  }
}

function defaultWorkspaceName(workspacePath: string): string {
  const parts = workspacePath.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? workspacePath;
}

/**
 * Returns true when raw terminal input represents a user submitting or
 * choosing an answer to an interactive permission prompt (Enter, Ctrl+C,
 * Esc, or single-key choice 1/2/3/y/n), ignoring terminal protocol sequences
 * (focus reports, mouse events, arrows, DA/CPR/OSC responses).
 */
function isNeedsInputResponseInput(data: string): boolean {
  if (!data) return false;
  if (data.includes("\r") || data.includes("\n") || data.includes("\x03")) {
    return true;
  }
  if (data.length === 1) {
    return (
      data === "\x1b" ||
      data === "1" ||
      data === "2" ||
      data === "3" ||
      data === "y" ||
      data === "Y" ||
      data === "n" ||
      data === "N"
    );
  }
  return false;
}

function snapshotFingerprint(snapshot: AttentionSnapshot): string {
  const termKeys = Object.keys(snapshot.byTerminalId).sort();
  const wsKeys = Object.keys(snapshot.byWorkspacePath).sort();
  const parts: string[] = [String(snapshot.badgeCount), "|"];
  for (const ws of wsKeys) {
    parts.push(ws, "=", snapshot.byWorkspacePath[ws]!, ";");
  }
  parts.push("|");
  for (const id of termKeys) {
    const r = snapshot.byTerminalId[id]!;
    parts.push(
      id,
      ":",
      r.state,
      ":",
      String(r.since),
      ":",
      r.workspacePath,
      ":",
      r.workspaceName ?? "",
      ":",
      r.tabKind ?? "",
      ":",
      r.tabLabel ?? "",
      ":",
      r.hooksActive ? "1" : "0",
      ";",
    );
  }
  return parts.join("");
}

export class AttentionManager {
  private readonly records = new Map<string, InternalRecord>();
  private readonly metadata = new Map<string, AttentionTerminalMetadata>();
  private readonly pidsByTerminal = new Map<string, Set<number>>();
  private readonly pendingTimers = new Map<
    string,
    { kind: "needs_input" | "done_unseen"; timer: ReturnType<typeof setTimeout> }
  >();

  private windowFocused = true;
  private visibleTerminalIds = new Set<string>();
  private lastSoundPlayedAt = 0;
  private lastDockBadge = "";
  private lastSnapshotKey = "";
  private oscSeq = 0;

  private readonly now: () => number;
  private readonly setTimer: typeof setTimeout;
  private readonly clearTimer: typeof clearTimeout;
  private readonly needsInputDebounceMs: number;
  private readonly turnFinishedDebounceMs: number;
  private readonly minTurnDurationMs: number;
  private readonly soundCooldownMs: number;

  constructor(private readonly deps: AttentionManagerDeps) {
    this.now = deps.now ?? (() => Date.now());
    this.setTimer = deps.setTimeoutFn ?? setTimeout;
    this.clearTimer = deps.clearTimeoutFn ?? clearTimeout;
    this.needsInputDebounceMs =
      deps.needsInputDebounceMs ?? DEFAULT_NEEDS_INPUT_DEBOUNCE_MS;
    this.turnFinishedDebounceMs =
      deps.turnFinishedDebounceMs ?? DEFAULT_TURN_FINISHED_DEBOUNCE_MS;
    this.minTurnDurationMs =
      deps.minTurnDurationForNotificationMs ?? DEFAULT_MIN_TURN_DURATION_MS;
    this.soundCooldownMs = deps.soundCooldownMs ?? DEFAULT_SOUND_COOLDOWN_MS;
  }

  /** Register or refresh metadata for a terminal tab (works for UI & CLI/MCP-launched tabs). */
  registerTerminal(meta: AttentionTerminalMetadata): void {
    const existingMeta = this.metadata.get(meta.terminalId);
    const merged: AttentionTerminalMetadata = {
      terminalId: meta.terminalId,
      workspacePath: meta.workspacePath || existingMeta?.workspacePath || "",
      workspaceName:
        meta.workspaceName ??
        existingMeta?.workspaceName ??
        (meta.workspacePath ? this.resolveWorkspaceName(meta.workspacePath) : undefined),
      tabKind: meta.tabKind ?? existingMeta?.tabKind,
      tabLabel: meta.tabLabel ?? existingMeta?.tabLabel,
      hooksActive: meta.hooksActive ?? existingMeta?.hooksActive,
    };
    this.metadata.set(meta.terminalId, merged);

    const rec = this.records.get(meta.terminalId);
    if (rec) {
      let changed = false;
      if (merged.workspacePath && rec.workspacePath !== merged.workspacePath) {
        rec.workspacePath = merged.workspacePath;
        changed = true;
      }
      if (merged.workspaceName && rec.workspaceName !== merged.workspaceName) {
        rec.workspaceName = merged.workspaceName;
        changed = true;
      }
      if (merged.tabKind && rec.tabKind !== merged.tabKind) {
        rec.tabKind = merged.tabKind;
        changed = true;
      }
      if (merged.tabLabel && rec.tabLabel !== merged.tabLabel) {
        rec.tabLabel = merged.tabLabel;
        changed = true;
      }
      if (merged.hooksActive !== undefined && rec.hooksActive !== merged.hooksActive) {
        rec.hooksActive = merged.hooksActive;
        changed = true;
      }
      if (changed) this.emitChange();
    }
  }

  /** Sync metadata for a batch of terminals from the webview pane trees. */
  syncTerminalMetadata(entries: AttentionTerminalMetadata[]): void {
    let anyChanged = false;
    for (const entry of entries) {
      const prevMeta = this.metadata.get(entry.terminalId);
      const workspaceName =
        entry.workspaceName ??
        prevMeta?.workspaceName ??
        this.resolveWorkspaceName(entry.workspacePath);
      const merged: AttentionTerminalMetadata = {
        terminalId: entry.terminalId,
        workspacePath: entry.workspacePath || prevMeta?.workspacePath || "",
        workspaceName,
        tabKind: entry.tabKind ?? prevMeta?.tabKind,
        tabLabel: entry.tabLabel ?? prevMeta?.tabLabel,
        hooksActive: entry.hooksActive ?? prevMeta?.hooksActive,
      };
      this.metadata.set(entry.terminalId, merged);

      const rec = this.records.get(entry.terminalId);
      if (rec) {
        if (
          rec.workspacePath !== merged.workspacePath ||
          rec.workspaceName !== merged.workspaceName ||
          rec.tabKind !== merged.tabKind ||
          rec.tabLabel !== merged.tabLabel
        ) {
          rec.workspacePath = merged.workspacePath;
          rec.workspaceName = merged.workspaceName;
          rec.tabKind = merged.tabKind;
          rec.tabLabel = merged.tabLabel;
          anyChanged = true;
        }
      }
    }
    if (anyChanged) this.emitChange();
  }

  /** Restore persisted done_unseen markers on app startup (without firing notifications). */
  restoreUnseenTerminals(entries: AttentionTerminalMetadata[]): void {
    let changed = false;
    const timestamp = this.now();
    for (const entry of entries) {
      this.registerTerminal(entry);
      if (this.isLookingAtTerminal(entry.terminalId)) continue;

      const existing = this.records.get(entry.terminalId);
      if (existing && (existing.state === "needs_input" || existing.state === "working")) {
        continue;
      }
      const meta = this.metadata.get(entry.terminalId);
      this.records.set(entry.terminalId, {
        terminalId: entry.terminalId,
        workspacePath: entry.workspacePath,
        workspaceName:
          meta?.workspaceName ?? this.resolveWorkspaceName(entry.workspacePath),
        tabKind: meta?.tabKind ?? entry.tabKind,
        tabLabel: meta?.tabLabel ?? entry.tabLabel,
        hooksActive: meta?.hooksActive,
        state: "done_unseen",
        since: timestamp,
        // Prevent re-firing a notification on restore
        notifiedState: "done_unseen",
      });
      changed = true;
    }
    if (changed) this.emitChange();
  }

  /**
   * Process a hook activity event emitted by SessionActivityTracker.
   *
   * `alreadySeen` marks history: an event replayed from tempest-ptyd's journal
   * that an earlier run of the app was connected for. It moves the state
   * machine like any other event but raises nothing new: a finished turn ends
   * idle (the saved unseenDone markers say which ones were still unseen) and
   * a permission prompt is not announced again.
   */
  handleActivityEvent(
    event: HookEvent,
    snapshot: SessionActivitySnapshot,
    explicitTerminalId?: string,
    opts?: { alreadySeen?: boolean },
  ): void {
    const alreadySeen = opts?.alreadySeen === true;
    const terminalId = explicitTerminalId ?? this.deps.findTerminalByPid(event.pid);
    if (!terminalId) {
      // Unmapped PID (e.g., external session) — still refresh workspace roll-up via fallback CWD states.
      this.emitChange();
      return;
    }

    const timestamp = this.now();
    const meta = this.metadata.get(terminalId);
    const existing = this.records.get(terminalId);
    // Prefer the authoritative workspace path registered from createTerminal /
    // paneTrees / migrateWorkspacePath over event.cwd so subdirectory cd or
    // post-rename stale hook cwds never hijack mute, roll-up, or click routing.
    const workspacePath =
      meta?.workspacePath || existing?.workspacePath || event.cwd || "";
    const inferredKind =
      meta?.tabKind ??
      (event.agent === "antigravity" ? PaneTabKind.Antigravity : undefined);

    if (event.eventType === "session_end") {
      this.cancelPendingTimer(terminalId);
      this.clearDeliveredNotification(terminalId);
      if (event.pid > 0) {
        this.pidsByTerminal.get(terminalId)?.delete(event.pid);
      }
      if (this.records.delete(terminalId)) {
        this.emitChange();
      }
      return;
    }

    if (event.pid > 0) {
      let pids = this.pidsByTerminal.get(terminalId);
      if (!pids) {
        pids = new Set<number>();
        this.pidsByTerminal.set(terminalId, pids);
      }
      pids.add(event.pid);
    }

    // Mark hooks active on this terminal for OSC 9/99 deduplication.
    if (meta) {
      meta.hooksActive = true;
      if (workspacePath && !meta.workspacePath) meta.workspacePath = workspacePath;
      if (inferredKind && !meta.tabKind) meta.tabKind = inferredKind;
    } else {
      this.metadata.set(terminalId, {
        terminalId,
        workspacePath,
        workspaceName: workspacePath ? this.resolveWorkspaceName(workspacePath) : undefined,
        tabKind: inferredKind,
        hooksActive: true,
      });
    }

    const makeRecord = (
      state: AgentAttentionState,
      overrides?: Partial<InternalRecord>,
    ): InternalRecord => ({
      terminalId,
      workspacePath: workspacePath || existing?.workspacePath || "",
      workspaceName:
        this.metadata.get(terminalId)?.workspaceName ??
        existing?.workspaceName ??
        (workspacePath ? this.resolveWorkspaceName(workspacePath) : undefined),
      tabKind: inferredKind ?? existing?.tabKind,
      tabLabel: this.metadata.get(terminalId)?.tabLabel ?? existing?.tabLabel,
      hooksActive: true,
      state,
      since: timestamp,
      turnStartedAt: existing?.turnStartedAt,
      notifiedState: existing?.notifiedState,
      deliveredNotificationId: existing?.deliveredNotificationId,
      ...overrides,
    });

    // Codex post_tool_use / model_request only ever clear NeedsInput back to Working.
    if (event.eventType === "post_tool_use" || event.eventType === "model_request") {
      if (existing?.state === "needs_input") {
        this.cancelPendingTimer(terminalId);
        this.clearDeliveredNotification(terminalId);
        this.records.set(
          terminalId,
          makeRecord("working", {
            turnStartedAt: existing.turnStartedAt ?? timestamp,
            notifiedState: undefined,
          }),
        );
        this.emitChange();
      }
      return;
    }

    // Permission prompt / NeedsInput
    if (
      event.eventType === "permission_request" ||
      event.eventType === "permission_prompt"
    ) {
      // Honest coverage guard: Antigravity has no permission hook and never claims needs_input.
      if (inferredKind === PaneTabKind.Antigravity || event.agent === "antigravity") {
        return;
      }
      const alreadyNeedsInput = existing?.state === "needs_input";
      const pending = this.pendingTimers.get(terminalId);
      // Only cancel an unrelated (e.g. done_unseen) timer — preserve an already-running
      // needs_input debounce so repeated permission_request + permission_prompt events
      // cannot indefinitely postpone the alert.
      if (pending && pending.kind !== "needs_input") {
        this.cancelPendingTimer(terminalId);
      }
      const next = makeRecord("needs_input", {
        since: alreadyNeedsInput ? existing.since : timestamp,
        turnStartedAt: existing?.turnStartedAt ?? timestamp,
        ...(alreadySeen ? { notifiedState: "needs_input" as const } : {}),
      });
      this.records.set(terminalId, next);
      if (
        !alreadySeen &&
        !this.isLookingAtTerminal(terminalId) &&
        next.notifiedState !== "needs_input" &&
        this.pendingTimers.get(terminalId)?.kind !== "needs_input"
      ) {
        this.scheduleNotification(terminalId, "needs_input", this.needsInputDebounceMs);
      }
      this.emitChange();
      return;
    }

    // Working (user_prompt / pre_tool_use)
    if (event.eventType === "user_prompt" || event.eventType === "pre_tool_use") {
      if (!snapshot.activated) {
        // Unactivated pre_tool_use during auto-resume/init stays idle (or preserves restored done_unseen).
        if (!existing) {
          this.records.set(terminalId, makeRecord("idle", { turnStartedAt: undefined }));
          this.emitChange();
        }
        return;
      }

      const hadPendingTimer = this.pendingTimers.has(terminalId);
      const hadDeliveredNotification = Boolean(existing?.deliveredNotificationId);
      this.cancelPendingTimer(terminalId);
      this.clearDeliveredNotification(terminalId);

      // Avoid snapshot churn on repeated pre_tool_use while already working.
      if (
        existing?.state === "working" &&
        !hadPendingTimer &&
        !hadDeliveredNotification &&
        existing.hooksActive === true &&
        existing.workspacePath === workspacePath &&
        existing.turnStartedAt !== undefined
      ) {
        return;
      }

      const startingFreshTurn =
        !existing || existing.state === "idle" || existing.state === "done_unseen";
      this.records.set(
        terminalId,
        makeRecord("working", {
          since: existing?.state === "working" ? existing.since : timestamp,
          turnStartedAt: startingFreshTurn
            ? timestamp
            : (existing.turnStartedAt ?? timestamp),
          notifiedState: undefined,
        }),
      );
      this.emitChange();
      return;
    }

    // Stop / idle_prompt (turn finished)
    if (event.eventType === "stop" || event.eventType === "idle_prompt") {
      const wasActiveTurn =
        snapshot.activated &&
        (existing?.state === "working" || existing?.state === "needs_input");

      if (!wasActiveTurn) {
        // Redundant stop/idle_prompt or unactivated session: preserve existing
        // done_unseen (and any pending done_unseen notification timer!), else idle.
        if (!existing) {
          this.records.set(terminalId, makeRecord("idle", { turnStartedAt: undefined }));
          this.emitChange();
        }
        return;
      }

      this.cancelPendingTimer(terminalId);

      const turnStartedAt = existing?.turnStartedAt;
      const turnDurationMs =
        turnStartedAt !== undefined ? Math.max(0, timestamp - turnStartedAt) : Infinity;

      if (alreadySeen || this.isLookingAtTerminal(terminalId)) {
        this.clearDeliveredNotification(terminalId);
        this.records.set(
          terminalId,
          makeRecord("idle", {
            turnStartedAt: undefined,
            notifiedState: undefined,
          }),
        );
        this.emitChange();
        return;
      }

      // Clear any previous needs_input banner since the turn has now finished.
      if (existing?.state === "needs_input") {
        this.clearDeliveredNotification(terminalId);
      }

      const next = makeRecord("done_unseen", {
        turnStartedAt: undefined,
        notifiedState: existing?.notifiedState === "done_unseen" ? "done_unseen" : undefined,
      });
      this.records.set(terminalId, next);

      // Short-turn filter: turns finishing within a few seconds don't spam OS notifications.
      if (
        turnDurationMs >= this.minTurnDurationMs &&
        next.notifiedState !== "done_unseen"
      ) {
        this.scheduleNotification(terminalId, "done_unseen", this.turnFinishedDebounceMs);
      }

      this.emitChange();
      return;
    }

    // session_start (or unknown idle event)
    // Preserve a restored done_unseen marker on startup when the resumed agent fires session_start.
    if (existing?.state === "done_unseen") {
      existing.hooksActive = true;
      return;
    }
    if (!existing) {
      this.records.set(terminalId, makeRecord("idle", { turnStartedAt: undefined }));
      this.emitChange();
    }
  }

  /**
   * Handle raw user keyboard input sent to a terminal.
   * Claude Code does not register a PostToolUse hook, so approving a permission
   * prompt would otherwise leave the tab in `needs_input` for the entire tool
   * run. Downgrading to `working` on an interactive response keystroke keeps
   * the dot, Dock badge, and Attention list accurate immediately.
   */
  handleTerminalInput(terminalId: string, data: string): boolean {
    if (!isNeedsInputResponseInput(data)) return false;
    return this.clearNeedsInput(terminalId);
  }

  /**
   * The prompt this terminal was waiting on has been answered. Returns true
   * if that changed anything.
   */
  clearNeedsInput(terminalId: string): boolean {
    const rec = this.records.get(terminalId);
    if (!rec || rec.state !== "needs_input") return false;

    const timestamp = this.now();
    this.cancelPendingTimer(terminalId);
    this.clearDeliveredNotification(terminalId);
    rec.state = "working";
    rec.since = timestamp;
    rec.turnStartedAt = rec.turnStartedAt ?? timestamp;
    rec.notifiedState = undefined;
    this.emitChange();
    return true;
  }

  /** Clean up state when a terminal process exits or its tab is closed. */
  handleTerminalExit(terminalId: string): void {
    this.cancelPendingTimer(terminalId);
    this.clearDeliveredNotification(terminalId);
    this.metadata.delete(terminalId);

    const trackedPids = this.pidsByTerminal.get(terminalId);
    this.pidsByTerminal.delete(terminalId);
    let removedPids = false;
    if (trackedPids) {
      for (const pid of trackedPids) {
        this.deps.onRemoveTrackedPid?.(pid);
        removedPids = true;
      }
    }

    const deletedRecord = this.records.delete(terminalId);
    if (deletedRecord || removedPids) {
      this.emitChange();
    }
  }

  /** Update which tabs are currently visible on screen without overriding native window focus. */
  updateVisibleTerminals(visibleTerminalIds: string[]): void {
    this.updateVisibility({
      windowFocused: this.windowFocused,
      visibleTerminalIds,
    });
  }

  /** Update which tabs the user is currently looking at and window focus state. */
  updateVisibility(params: {
    windowFocused: boolean;
    visibleTerminalIds: string[];
  }): void {
    this.windowFocused = params.windowFocused;
    this.visibleTerminalIds = new Set(params.visibleTerminalIds);

    if (!this.windowFocused) return;

    let changed = false;
    const timestamp = this.now();
    for (const terminalId of this.visibleTerminalIds) {
      this.cancelPendingTimer(terminalId);
      this.clearDeliveredNotification(terminalId);
      const rec = this.records.get(terminalId);
      if (rec && rec.state === "done_unseen") {
        rec.state = "idle";
        rec.since = timestamp;
        rec.notifiedState = undefined;
        changed = true;
      }
    }

    if (changed) this.emitChange();
  }

  /** Update only window focus (from BrowserWindow focus/blur events). */
  setWindowFocused(focused: boolean): void {
    this.updateVisibility({
      windowFocused: focused,
      visibleTerminalIds: Array.from(this.visibleTerminalIds),
    });
  }

  /** Explicitly mark a single terminal as seen (clears done_unseen). */
  markTerminalSeen(terminalId: string): void {
    this.cancelPendingTimer(terminalId);
    this.clearDeliveredNotification(terminalId);
    const rec = this.records.get(terminalId);
    if (rec && rec.state === "done_unseen") {
      rec.state = "idle";
      rec.since = this.now();
      rec.notifiedState = undefined;
      this.emitChange();
    }
  }

  /** Mark all done_unseen terminals across all workspaces as seen. */
  markAllSeen(): void {
    let changed = false;
    const timestamp = this.now();
    for (const [terminalId, rec] of this.records) {
      if (rec.state === "done_unseen") {
        this.cancelPendingTimer(terminalId);
        this.clearDeliveredNotification(terminalId);
        rec.state = "idle";
        rec.since = timestamp;
        rec.notifiedState = undefined;
        changed = true;
      }
    }
    if (changed) this.emitChange();
  }

  /** Re-evaluate pending timers and dock badge after AppConfig changes. */
  handleConfigChanged(): void {
    const cfg = resolveNotificationsConfig(this.deps.getConfig().notifications);
    const muted = new Set(cfg.mutedWorkspacePaths);

    if (cfg.silenced) {
      for (const terminalId of Array.from(this.pendingTimers.keys())) {
        this.cancelPendingTimer(terminalId);
      }
    } else {
      for (const terminalId of Array.from(this.pendingTimers.keys())) {
        const rec = this.records.get(terminalId);
        if (rec && muted.has(rec.workspacePath)) {
          this.cancelPendingTimer(terminalId);
        }
      }
    }

    this.emitChange();
  }

  /** Update stored workspace paths after a workspace rename. */
  migrateWorkspacePath(oldPath: string, newPath: string, newName?: string): void {
    let changed = false;
    const resolvedName = newName ?? this.resolveWorkspaceName(newPath);
    for (const meta of this.metadata.values()) {
      if (meta.workspacePath === oldPath) {
        meta.workspacePath = newPath;
        meta.workspaceName = resolvedName;
      }
    }
    for (const rec of this.records.values()) {
      if (rec.workspacePath === oldPath) {
        rec.workspacePath = newPath;
        rec.workspaceName = resolvedName;
        changed = true;
      }
    }
    if (changed) this.emitChange();
  }

  /**
   * Handle an OSC 9 or OSC 99 notification emitted by a program inside a terminal.
   *
   * Deduplication decision: Tempest's hook-driven notification system wins for
   * hook-monitored coding agents (Claude, hook-active Codex, hook-active
   * Antigravity), so raw OSC 9/99 from those tabs is suppressed to avoid
   * duplicate banners. Plain shells, editors, RunPane, Pi, and hookless agent
   * tabs pass through normally (still respecting global silence & workspace mute).
   */
  handleOscNotification(params: {
    terminalId?: string;
    workspacePath?: string;
    tabKind?: PaneTabKind;
    title: string;
    body?: string;
  }): boolean {
    const cfg = resolveNotificationsConfig(this.deps.getConfig().notifications);
    if (cfg.silenced) return false;

    const meta = params.terminalId ? this.metadata.get(params.terminalId) : undefined;
    const rec = params.terminalId ? this.records.get(params.terminalId) : undefined;
    const workspacePath = params.workspacePath ?? rec?.workspacePath ?? meta?.workspacePath;
    const tabKind = params.tabKind ?? rec?.tabKind ?? meta?.tabKind;

    if (workspacePath && cfg.mutedWorkspacePaths.includes(workspacePath)) {
      return false;
    }

    if (this.shouldSuppressOscForTerminal(params.terminalId, tabKind, rec, meta)) {
      return false;
    }

    const seq = ++this.oscSeq;
    const identifier = params.terminalId
      ? `tempest-osc-${params.terminalId}-${this.now()}-${seq}`
      : `tempest-osc-${this.now()}-${seq}`;

    this.deps.postNotification({
      identifier,
      title: params.title || "Terminal notification",
      body: params.body,
      workspacePath,
      terminalId: params.terminalId,
      playDefaultSound: false,
    });

    if (cfg.playSound) {
      this.maybePlaySound(cfg.soundName);
    }

    return true;
  }

  /** Return true when this terminal is covered by Tempest's hook-driven notifications. */
  private shouldSuppressOscForTerminal(
    terminalId: string | undefined,
    tabKind: PaneTabKind | undefined,
    rec: InternalRecord | undefined,
    meta: AttentionTerminalMetadata | undefined,
  ): boolean {
    if (!terminalId) return false;
    // Claude Code always launches with Tempest hooks.
    if (tabKind === PaneTabKind.Claude) return true;
    // Codex & Antigravity: suppress once hooks are known active on this tab;
    // hookless Codex/Antigravity tabs retain OSC 9/99 passthrough.
    if (tabKind === PaneTabKind.Codex || tabKind === PaneTabKind.Antigravity) {
      if (rec?.hooksActive || meta?.hooksActive) return true;
      if (this.deps.isHooksActiveForTerminal?.(terminalId)) return true;
    }
    return false;
  }

  /** Check whether the user is currently looking at a specific terminal tab. */
  isLookingAtTerminal(terminalId: string): boolean {
    return this.windowFocused && this.visibleTerminalIds.has(terminalId);
  }

  /** Build the current serializable attention snapshot + dock badge count. */
  getSnapshot(): AttentionSnapshot {
    const cfg = resolveNotificationsConfig(this.deps.getConfig().notifications);
    const muted = new Set(cfg.mutedWorkspacePaths);

    const byTerminalId: Record<string, AgentAttentionRecord> = {};
    const byWorkspacePath: Record<string, AgentAttentionState> = {};
    let badgeCount = 0;

    for (const [id, rec] of this.records) {
      byTerminalId[id] = {
        terminalId: rec.terminalId,
        workspacePath: rec.workspacePath,
        workspaceName: rec.workspaceName,
        tabKind: rec.tabKind,
        tabLabel: rec.tabLabel,
        state: rec.state,
        since: rec.since,
        turnStartedAt: rec.turnStartedAt,
        hooksActive: rec.hooksActive,
      };
      if (rec.workspacePath) {
        byWorkspacePath[rec.workspacePath] = higherAttentionState(
          byWorkspacePath[rec.workspacePath],
          rec.state,
        )!;
      }
      if (isWaitingAttentionState(rec.state) && !muted.has(rec.workspacePath)) {
        badgeCount++;
      }
    }

    // Merge fallback CWD states (e.g. external Claude/Codex process in a workspace CWD).
    const fallback = this.deps.getFallbackCwdStates?.();
    if (fallback) {
      for (const [cwd, actState] of Object.entries(fallback)) {
        const mapped = activityStateToAttention(actState);
        if (!mapped) continue;
        byWorkspacePath[cwd] = higherAttentionState(byWorkspacePath[cwd], mapped)!;
      }
    }

    return { byTerminalId, byWorkspacePath, badgeCount };
  }

  dispose(): void {
    for (const entry of this.pendingTimers.values()) {
      this.clearTimer(entry.timer);
    }
    this.pendingTimers.clear();
  }

  private scheduleNotification(
    terminalId: string,
    kind: "needs_input" | "done_unseen",
    delayMs: number,
  ): void {
    this.cancelPendingTimer(terminalId);
    const timer = this.setTimer(() => {
      this.pendingTimers.delete(terminalId);
      this.fireNotificationIfEligible(terminalId, kind);
    }, delayMs);
    this.pendingTimers.set(terminalId, { kind, timer });
  }

  private fireNotificationIfEligible(
    terminalId: string,
    kind: "needs_input" | "done_unseen",
  ): void {
    const rec = this.records.get(terminalId);
    if (!rec || rec.state !== kind) return;
    if (rec.notifiedState === kind) return;
    if (this.isLookingAtTerminal(terminalId)) return;

    const cfg = resolveNotificationsConfig(this.deps.getConfig().notifications);
    if (cfg.silenced) return;
    if (rec.workspacePath && cfg.mutedWorkspacePaths.includes(rec.workspacePath)) {
      return;
    }
    if (kind === "needs_input" && !cfg.notifyOnNeedsInput) return;
    if (kind === "done_unseen" && !cfg.notifyOnTurnFinished) return;

    const wsName =
      rec.workspaceName ??
      (rec.workspacePath ? this.resolveWorkspaceName(rec.workspacePath) : "Tempest");
    const agentName = formatAgentDisplayName(rec.tabKind, rec.tabLabel);
    const title = `${wsName} · ${agentName}`;
    const body =
      kind === "needs_input"
        ? "Waiting for your input"
        : "Finished its turn";
    const identifier = `tempest-attention-${terminalId}`;

    rec.notifiedState = kind;
    rec.deliveredNotificationId = identifier;

    this.deps.postNotification({
      identifier,
      title,
      body,
      workspacePath: rec.workspacePath,
      terminalId: rec.terminalId,
      playDefaultSound: false,
    });

    if (cfg.playSound) {
      this.maybePlaySound(cfg.soundName);
    }
  }

  private maybePlaySound(soundName: string): void {
    const timestamp = this.now();
    if (this.lastSoundPlayedAt > 0 && timestamp - this.lastSoundPlayedAt < this.soundCooldownMs) {
      return;
    }
    this.lastSoundPlayedAt = timestamp;
    this.deps.playSound(soundName);
  }

  private cancelPendingTimer(terminalId: string): void {
    const entry = this.pendingTimers.get(terminalId);
    if (entry !== undefined) {
      this.clearTimer(entry.timer);
      this.pendingTimers.delete(terminalId);
    }
  }

  private clearDeliveredNotification(terminalId: string): void {
    const rec = this.records.get(terminalId);
    if (rec?.deliveredNotificationId) {
      this.deps.removeNotification?.(rec.deliveredNotificationId);
      rec.deliveredNotificationId = undefined;
    }
  }

  private resolveWorkspaceName(workspacePath: string): string {
    return (
      this.deps.getWorkspaceName?.(workspacePath) ?? defaultWorkspaceName(workspacePath)
    );
  }

  private emitChange(): void {
    const snapshot = this.getSnapshot();
    const cfg = resolveNotificationsConfig(this.deps.getConfig().notifications);
    const desiredBadge =
      cfg.showDockBadge && snapshot.badgeCount > 0 ? String(snapshot.badgeCount) : "";
    if (desiredBadge !== this.lastDockBadge) {
      this.lastDockBadge = desiredBadge;
      this.deps.setDockBadge(desiredBadge);
    }
    const fingerprint = snapshotFingerprint(snapshot);
    if (fingerprint === this.lastSnapshotKey) {
      return;
    }
    this.lastSnapshotKey = fingerprint;
    this.deps.onSnapshotChanged?.(snapshot);
  }
}

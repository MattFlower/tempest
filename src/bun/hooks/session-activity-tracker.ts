import { ActivityState } from "../../shared/ipc-types";
import type { HookEvent } from "../../shared/ipc-types";

export interface SessionActivitySnapshot {
  pid: number;
  state: ActivityState | undefined;
  lastEventType: string;
  seq: number;
  activated: boolean;
  updatedAt: number;
}

export type ActivityEventListener = (
  event: HookEvent,
  snapshot: SessionActivitySnapshot,
) => void;

/**
 * Tracks active Claude Code, Codex, and Antigravity sessions by PID and their
 * activity state. Provides per-PID and per-CWD aggregate queries plus an
 * event-driven subscription for wait/delivery coordination.
 */
export class SessionActivityTracker {
  private sessions = new Map<number, ActivityState>();
  private sessionCWDs = new Map<number, string>();
  /** Sessions that have received user input (user_prompt). Only activated sessions can show Working. */
  private activatedSessions = new Set<number>();
  private snapshots = new Map<number, SessionActivitySnapshot>();
  private eventSeq = 0;
  private listeners = new Set<ActivityEventListener>();
  private cleanupTimer?: ReturnType<typeof setInterval>;

  onEvent(listener: ActivityEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getCurrentSeq(): number {
    return this.eventSeq;
  }

  getSnapshot(pid: number): SessionActivitySnapshot | undefined {
    return this.snapshots.get(pid);
  }

  private emit(event: HookEvent, snapshot: SessionActivitySnapshot): void {
    for (const listener of this.listeners) {
      try {
        listener(event, snapshot);
      } catch (err) {
        console.warn("[SessionActivityTracker] listener error:", err);
      }
    }
  }

  /**
   * Treat a session as having had real user input. For a session whose early
   * hook history (including its user_prompt) is no longer available.
   */
  assumeActivated(pid: number): void {
    this.activatedSessions.add(pid);
  }

  handleEvent(event: HookEvent): void {
    const seq = ++this.eventSeq;
    const now = Date.now();

    if (event.eventType === "session_end") {
      this.sessions.delete(event.pid);
      this.sessionCWDs.delete(event.pid);
      this.activatedSessions.delete(event.pid);
      this.snapshots.delete(event.pid);
      this.emit(event, {
        pid: event.pid,
        state: undefined,
        lastEventType: event.eventType,
        seq,
        activated: false,
        updatedAt: now,
      });
      return;
    }
    // Codex only: a tool finished or the model was called again, so any
    // permission prompt is over. These only ever clear NeedsInput — one that
    // arrives late (after an interrupt or stop) must not revive an idle tab.
    if (event.eventType === "post_tool_use" || event.eventType === "model_request") {
      if (this.sessions.get(event.pid) === ActivityState.NeedsInput) {
        this.sessions.set(event.pid, ActivityState.Working);
      }
      const snap: SessionActivitySnapshot = {
        pid: event.pid,
        state: this.sessions.get(event.pid),
        lastEventType: event.eventType,
        seq,
        activated: this.activatedSessions.has(event.pid),
        updatedAt: now,
      };
      this.snapshots.set(event.pid, snap);
      this.emit(event, snap);
      return;
    }
    // A user_prompt means real user input — activate the session
    if (event.eventType === "user_prompt") {
      this.activatedSessions.add(event.pid);
    }
    const nextState = activityStateFromEvent(event.eventType);
    this.sessions.set(event.pid, nextState);
    if (event.cwd) {
      this.sessionCWDs.set(event.pid, event.cwd);
      // When transitioning to idle, clean stale sibling PIDs immediately
      // so they don't inflate the aggregate back to Working
      if (event.eventType === "stop" || event.eventType === "idle_prompt") {
        this.cleanStalePidsForCWD(event.cwd, event.pid);
      }
    }
    const snap: SessionActivitySnapshot = {
      pid: event.pid,
      state: nextState,
      lastEventType: event.eventType,
      seq,
      activated: this.activatedSessions.has(event.pid),
      updatedAt: now,
    };
    this.snapshots.set(event.pid, snap);
    this.emit(event, snap);
  }

  activityState(pid: number): ActivityState | undefined {
    return this.sessions.get(pid);
  }

  removeSession(pid: number): void {
    this.sessions.delete(pid);
    this.sessionCWDs.delete(pid);
    this.activatedSessions.delete(pid);
    this.snapshots.delete(pid);
  }

  /** Returns PIDs associated with a given working directory. */
  pidsForCWD(cwd: string): number[] {
    const result: number[] = [];
    for (const [pid, dir] of this.sessionCWDs) {
      if (dir === cwd) result.push(pid);
    }
    return result;
  }

  /** Returns the most urgent state across the given PIDs, or undefined if none tracked. */
  aggregateState(pids: number[]): ActivityState | undefined {
    let min: ActivityState | undefined;
    for (const pid of pids) {
      let state = this.sessions.get(pid);
      if (state === undefined) continue;
      // Non-activated sessions (no user input yet) can't show Working —
      // they may be auto-resuming or initializing, not doing real work
      if (state === ActivityState.Working && !this.activatedSessions.has(pid)) {
        state = ActivityState.Idle;
      }
      if (min === undefined || state < min) {
        min = state;
      }
    }
    return min;
  }

  startCleanupTimer(): void {
    this.stopCleanupTimer();
    this.cleanupTimer = setInterval(() => this.cleanStaleSessions(), 30_000);
  }

  stopCleanupTimer(): void {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = undefined;
    }
  }

  /** Returns aggregate state for every tracked CWD. */
  allCWDStates(): Record<string, ActivityState> {
    // Collect unique CWDs
    const cwds = new Set(this.sessionCWDs.values());
    const result: Record<string, ActivityState> = {};
    for (const cwd of cwds) {
      const pids = this.pidsForCWD(cwd);
      const state = this.aggregateState(pids);
      if (state !== undefined) result[cwd] = state;
    }
    return result;
  }

  /** Remove dead sibling PIDs for a specific CWD. */
  private cleanStalePidsForCWD(cwd: string, excludePid?: number): void {
    for (const [pid, dir] of this.sessionCWDs) {
      if (dir !== cwd || pid === excludePid) continue;
      try {
        process.kill(pid, 0);
      } catch {
        this.sessions.delete(pid);
        this.sessionCWDs.delete(pid);
        this.activatedSessions.delete(pid);
        this.snapshots.delete(pid);
      }
    }
  }

  /** Remove all tracked PIDs whose processes no longer exist. */
  cleanStale(): void {
    this.cleanStaleSessions();
  }

  private cleanStaleSessions(): void {
    for (const pid of this.sessions.keys()) {
      try {
        process.kill(pid, 0); // Signal 0 = check if process exists
      } catch {
        // Process no longer exists
        this.sessions.delete(pid);
        this.sessionCWDs.delete(pid);
        this.activatedSessions.delete(pid);
        this.snapshots.delete(pid);
      }
    }
  }
}

/** Map hook event type strings to ActivityState values. */
function activityStateFromEvent(eventType: string): ActivityState {
  switch (eventType) {
    case "user_prompt":
    case "pre_tool_use":
      return ActivityState.Working;
    case "permission_request":
    case "permission_prompt":
      return ActivityState.NeedsInput;
    case "session_start":
    case "stop":
    case "idle_prompt":
    default:
      return ActivityState.Idle;
  }
}

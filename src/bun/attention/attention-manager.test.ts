import { describe, expect, it } from "bun:test";
import {
  ActivityState,
  PaneTabKind,
  type AppConfig,
  type HookEvent,
} from "../../shared/ipc-types";
import {
  higherAttentionState,
  rollupAttentionStates,
  type AttentionSnapshot,
} from "../../shared/attention-types";
import type { SessionActivitySnapshot } from "../hooks/session-activity-tracker";
import type { NativeNotificationRequest } from "../native/macos-attention";
import { AttentionManager } from "./attention-manager";

interface FakeTimer {
  id: number;
  runAt: number;
  fn: () => void;
  cleared: boolean;
}

function createHarness(initialConfig?: Partial<AppConfig>) {
  let clock = 10_000;
  let nextTimerId = 1;
  const timers: FakeTimer[] = [];

  let config: AppConfig = {
    workspaceRoot: "/tmp/ws",
    claudeArgs: [],
    notifications: {
      silenced: false,
      notifyOnNeedsInput: true,
      notifyOnTurnFinished: true,
      playSound: false,
      soundName: "Glass",
      showDockBadge: true,
      mutedWorkspacePaths: [],
    },
    ...initialConfig,
  };

  const pidToTerminal = new Map<number, string>();
  const postedNotifications: NativeNotificationRequest[] = [];
  const removedNotifications: string[] = [];
  const removedTrackedPids: number[] = [];
  const dockBadges: string[] = [];
  const playedSounds: string[] = [];
  const snapshots: AttentionSnapshot[] = [];
  let fallbackCwdStates: Record<string, ActivityState> = {};

  const setTimeoutFn = ((fn: () => void, ms = 0) => {
    const t: FakeTimer = { id: nextTimerId++, runAt: clock + ms, fn, cleared: false };
    timers.push(t);
    return t.id as unknown as ReturnType<typeof setTimeout>;
  }) as unknown as typeof setTimeout;

  const clearTimeoutFn = ((id: ReturnType<typeof setTimeout>) => {
    const found = timers.find((t) => t.id === (id as unknown as number));
    if (found) found.cleared = true;
  }) as unknown as typeof clearTimeout;

  const advance = (ms: number) => {
    const target = clock + ms;
    while (true) {
      const due = timers
        .filter((t) => !t.cleared && t.runAt <= target)
        .sort((a, b) => a.runAt - b.runAt)[0];
      if (!due) break;
      due.cleared = true;
      clock = due.runAt;
      due.fn();
    }
    clock = target;
  };

  const manager = new AttentionManager({
    getConfig: () => config,
    findTerminalByPid: (pid) => pidToTerminal.get(pid),
    getWorkspaceName: (wsPath) => wsPath.split("/").pop(),
    getFallbackCwdStates: () => fallbackCwdStates,
    onRemoveTrackedPid: (pid) => {
      removedTrackedPids.push(pid);
    },
    postNotification: (req) => postedNotifications.push(req),
    removeNotification: (id) => removedNotifications.push(id),
    setDockBadge: (label) => dockBadges.push(label),
    playSound: (name) => playedSounds.push(name),
    onSnapshotChanged: (snap) => snapshots.push(snap),
    now: () => clock,
    setTimeoutFn,
    clearTimeoutFn,
  });

  let seq = 0;
  const emitHook = (
    pid: number,
    eventType: string,
    opts?: {
      cwd?: string;
      agent?: string;
      activated?: boolean;
      state?: ActivityState;
      alreadySeen?: boolean;
    },
  ) => {
    const event: HookEvent = {
      eventType,
      pid,
      cwd: opts?.cwd ?? "/ws/alpha",
      agent: opts?.agent,
    };
    const snap: SessionActivitySnapshot = {
      pid,
      state:
        opts?.state ??
        (eventType === "permission_request" || eventType === "permission_prompt"
          ? ActivityState.NeedsInput
          : eventType === "user_prompt" || eventType === "pre_tool_use"
            ? ActivityState.Working
            : ActivityState.Idle),
      lastEventType: eventType,
      seq: ++seq,
      activated: opts?.activated ?? true,
      updatedAt: clock,
    };
    manager.handleActivityEvent(event, snap, undefined, { alreadySeen: opts?.alreadySeen });
  };

  return {
    manager,
    pidToTerminal,
    postedNotifications,
    removedNotifications,
    removedTrackedPids,
    dockBadges,
    playedSounds,
    snapshots,
    advance,
    emitHook,
    setFallbackCwdStates: (next: Record<string, ActivityState>) => {
      fallbackCwdStates = next;
    },
    setConfig: (next: Partial<AppConfig>) => {
      config = {
        ...config,
        ...next,
        notifications:
          next.notifications !== undefined
            ? { ...config.notifications, ...next.notifications }
            : config.notifications,
      };
      manager.handleConfigChanged();
    },
    getConfig: () => config,
  };
}

describe("attention priority helpers", () => {
  it("rolls up needs_input > done_unseen > working > idle", () => {
    expect(rollupAttentionStates(["idle", "working"])).toBe("working");
    expect(rollupAttentionStates(["working", "done_unseen"])).toBe("done_unseen");
    expect(rollupAttentionStates(["done_unseen", "needs_input", "working"])).toBe(
      "needs_input",
    );
    expect(higherAttentionState(undefined, "done_unseen")).toBe("done_unseen");
    expect(higherAttentionState("done_unseen", "working")).toBe("done_unseen");
  });
});

describe("AttentionManager", () => {
  it("transitions background agent turn to done_unseen, notifies after settle, updates dock badge, and clears on view", () => {
    const h = createHarness();
    h.pidToTerminal.set(101, "term-1");
    h.manager.registerTerminal({
      terminalId: "term-1",
      workspacePath: "/ws/alpha",
      tabKind: PaneTabKind.Claude,
      tabLabel: "Claude",
    });
    h.manager.updateVisibility({ windowFocused: true, visibleTerminalIds: ["other-term"] });

    h.emitHook(101, "user_prompt", { cwd: "/ws/alpha" });
    expect(h.manager.getSnapshot().byTerminalId["term-1"]?.state).toBe("working");

    // Long enough turn (>= 3s)
    h.advance(4_000);
    h.emitHook(101, "stop", { cwd: "/ws/alpha" });

    const snapAfterStop = h.manager.getSnapshot();
    expect(snapAfterStop.byTerminalId["term-1"]?.state).toBe("done_unseen");
    expect(snapAfterStop.byWorkspacePath["/ws/alpha"]).toBe("done_unseen");
    expect(snapAfterStop.badgeCount).toBe(1);
    expect(h.dockBadges.at(-1)).toBe("1");

    // Notification is debounced by 1500ms
    h.advance(1_000);
    expect(h.postedNotifications).toHaveLength(0);
    h.advance(600);
    expect(h.postedNotifications).toHaveLength(1);
    expect(h.postedNotifications[0]?.title).toBe("alpha · Claude");
    expect(h.postedNotifications[0]?.body).toBe("Finished its turn");
    expect(h.postedNotifications[0]?.terminalId).toBe("term-1");

    // Viewing the tab clears done_unseen, dock badge, and removes delivered notification
    h.manager.updateVisibility({ windowFocused: true, visibleTerminalIds: ["term-1"] });
    const snapAfterView = h.manager.getSnapshot();
    expect(snapAfterView.byTerminalId["term-1"]?.state).toBe("idle");
    expect(snapAfterView.badgeCount).toBe(0);
    expect(h.dockBadges.at(-1)).toBe("");
    expect(h.removedNotifications).toContain("tempest-attention-term-1");
  });

  it("produces nothing when an agent finishes in the tab the user is looking at", () => {
    const h = createHarness();
    h.pidToTerminal.set(101, "term-1");
    h.manager.registerTerminal({
      terminalId: "term-1",
      workspacePath: "/ws/alpha",
      tabKind: PaneTabKind.Claude,
      tabLabel: "Claude",
    });
    h.manager.updateVisibility({ windowFocused: true, visibleTerminalIds: ["term-1"] });

    h.emitHook(101, "user_prompt");
    h.advance(5_000);
    h.emitHook(101, "stop");
    h.advance(5_000);

    expect(h.manager.getSnapshot().byTerminalId["term-1"]?.state).toBe("idle");
    expect(h.manager.getSnapshot().badgeCount).toBe(0);
    expect(h.postedNotifications).toHaveLength(0);
  });

  it("notifies when the tab is selected in its pane but the app window is unfocused", () => {
    const h = createHarness();
    h.pidToTerminal.set(101, "term-1");
    h.manager.registerTerminal({
      terminalId: "term-1",
      workspacePath: "/ws/alpha",
      tabKind: PaneTabKind.Codex,
      tabLabel: "Codex",
    });
    h.manager.updateVisibility({ windowFocused: false, visibleTerminalIds: ["term-1"] });

    h.emitHook(101, "user_prompt");
    h.emitHook(101, "permission_request");
    h.advance(600);

    expect(h.manager.getSnapshot().byTerminalId["term-1"]?.state).toBe("needs_input");
    expect(h.postedNotifications).toHaveLength(1);
    expect(h.postedNotifications[0]?.title).toBe("alpha · Codex");
    expect(h.postedNotifications[0]?.body).toBe("Waiting for your input");
  });

  it("suppresses OS notifications for short turns (< 3s) and cancels flapping states", () => {
    const h = createHarness();
    h.pidToTerminal.set(101, "term-1");
    h.manager.registerTerminal({
      terminalId: "term-1",
      workspacePath: "/ws/alpha",
      tabKind: PaneTabKind.Claude,
      tabLabel: "Claude",
    });
    h.manager.updateVisibility({ windowFocused: false, visibleTerminalIds: [] });

    // Short 1.5s turn: no OS notification
    h.emitHook(101, "user_prompt");
    h.advance(1_500);
    h.emitHook(101, "stop");
    h.advance(5_000);
    expect(h.postedNotifications).toHaveLength(0);

    // Flapping turn: stops after 4s, then resumes working 500ms later before 1500ms debounce expires
    h.emitHook(101, "user_prompt");
    h.advance(4_000);
    h.emitHook(101, "stop");
    h.advance(500);
    h.emitHook(101, "pre_tool_use");
    h.advance(3_000);
    expect(h.postedNotifications).toHaveLength(0);
    expect(h.manager.getSnapshot().byTerminalId["term-1"]?.state).toBe("working");
  });

  it("rolls up multiple tabs in one workspace with needs_input > done_unseen > working > idle", () => {
    const h = createHarness();
    h.pidToTerminal.set(1, "t1");
    h.pidToTerminal.set(2, "t2");
    h.pidToTerminal.set(3, "t3");
    for (const id of ["t1", "t2", "t3"]) {
      h.manager.registerTerminal({
        terminalId: id,
        workspacePath: "/ws/alpha",
        tabKind: PaneTabKind.Claude,
      });
    }
    h.manager.updateVisibility({ windowFocused: false, visibleTerminalIds: [] });

    h.emitHook(1, "user_prompt"); // working
    h.emitHook(2, "user_prompt"); // working
    h.advance(4_000);
    h.emitHook(2, "stop"); // done_unseen
    expect(h.manager.getSnapshot().byWorkspacePath["/ws/alpha"]).toBe("done_unseen");

    h.emitHook(3, "user_prompt");
    h.emitHook(3, "permission_request"); // needs_input
    expect(h.manager.getSnapshot().byWorkspacePath["/ws/alpha"]).toBe("needs_input");
    expect(h.manager.getSnapshot().badgeCount).toBe(2);

    // Resolving permission drops workspace back to done_unseen (t2 still unseen)
    h.emitHook(3, "post_tool_use");
    expect(h.manager.getSnapshot().byWorkspacePath["/ws/alpha"]).toBe("done_unseen");
    expect(h.manager.getSnapshot().badgeCount).toBe(1);
  });

  it("handles Antigravity done_unseen and never enters needs_input", () => {
    const h = createHarness();
    h.pidToTerminal.set(200, "agy-1");
    h.manager.registerTerminal({
      terminalId: "agy-1",
      workspacePath: "/ws/alpha",
      tabKind: PaneTabKind.Antigravity,
      tabLabel: "Antigravity",
    });
    h.manager.updateVisibility({ windowFocused: false, visibleTerminalIds: [] });

    h.emitHook(200, "user_prompt", { agent: "antigravity" });
    h.emitHook(200, "permission_request", { agent: "antigravity" });
    expect(h.manager.getSnapshot().byTerminalId["agy-1"]?.state).toBe("working");

    h.advance(4_000);
    h.emitHook(200, "stop", { agent: "antigravity" });
    h.advance(1_600);
    expect(h.manager.getSnapshot().byTerminalId["agy-1"]?.state).toBe("done_unseen");
    expect(h.postedNotifications).toHaveLength(1);
    expect(h.postedNotifications[0]?.title).toBe("alpha · Antigravity");
  });

  it("respects master silence toggle, per-event settings, sound coalescing, dock badge toggle, and muted workspaces", () => {
    const h = createHarness({
      notifications: {
        silenced: false,
        notifyOnNeedsInput: true,
        notifyOnTurnFinished: true,
        playSound: true,
        soundName: "Pop",
        showDockBadge: true,
        mutedWorkspacePaths: ["/ws/muted"],
      },
    });

    h.pidToTerminal.set(1, "t-muted");
    h.pidToTerminal.set(2, "t-live-1");
    h.pidToTerminal.set(3, "t-live-2");
    h.manager.registerTerminal({
      terminalId: "t-muted",
      workspacePath: "/ws/muted",
      tabKind: PaneTabKind.Claude,
    });
    h.manager.registerTerminal({
      terminalId: "t-live-1",
      workspacePath: "/ws/live",
      tabKind: PaneTabKind.Claude,
    });
    h.manager.registerTerminal({
      terminalId: "t-live-2",
      workspacePath: "/ws/live",
      tabKind: PaneTabKind.Codex,
    });
    h.manager.updateVisibility({ windowFocused: false, visibleTerminalIds: [] });

    // Muted workspace stays silent and doesn't increment dock badge
    h.emitHook(1, "user_prompt", { cwd: "/ws/muted" });
    h.emitHook(1, "permission_request", { cwd: "/ws/muted" });
    h.advance(1_000);
    expect(h.postedNotifications).toHaveLength(0);
    expect(h.playedSounds).toHaveLength(0);
    expect(h.manager.getSnapshot().badgeCount).toBe(0);

    // Two agents needing input simultaneously produce 2 banners but only 1 coalesced sound
    h.emitHook(2, "user_prompt", { cwd: "/ws/live" });
    h.emitHook(3, "user_prompt", { cwd: "/ws/live" });
    h.emitHook(2, "permission_request", { cwd: "/ws/live" });
    h.emitHook(3, "permission_request", { cwd: "/ws/live" });
    h.advance(600);
    expect(h.postedNotifications).toHaveLength(2);
    expect(h.playedSounds).toEqual(["Pop"]);
    expect(h.dockBadges.at(-1)).toBe("2");

    // Disabling dock badge clears it immediately
    h.setConfig({
      ...h.getConfig(),
      notifications: { ...h.getConfig().notifications, showDockBadge: false },
    });
    expect(h.dockBadges.at(-1)).toBe("");

    // Master silence toggle suppresses notifications and sounds while preserving settings
    h.setConfig({
      ...h.getConfig(),
      notifications: { ...h.getConfig().notifications, silenced: true },
    });
    h.emitHook(2, "post_tool_use", { cwd: "/ws/live" });
    h.advance(4_000);
    h.emitHook(2, "stop", { cwd: "/ws/live" });
    h.advance(2_000);
    expect(h.postedNotifications).toHaveLength(2); // unchanged
    expect(h.playedSounds).toHaveLength(1);
  });

  it("suppresses OSC 9/99 duplicates for hook-monitored agent tabs while passing through shell and Pi tabs", () => {
    const h = createHarness();
    h.pidToTerminal.set(10, "claude-1");
    h.pidToTerminal.set(11, "codex-hooked");
    h.pidToTerminal.set(12, "codex-hookless");

    h.manager.registerTerminal({
      terminalId: "claude-1",
      workspacePath: "/ws/alpha",
      tabKind: PaneTabKind.Claude,
    });
    h.manager.registerTerminal({
      terminalId: "codex-hooked",
      workspacePath: "/ws/alpha",
      tabKind: PaneTabKind.Codex,
      hooksActive: true,
    });
    h.manager.registerTerminal({
      terminalId: "codex-hookless",
      workspacePath: "/ws/alpha",
      tabKind: PaneTabKind.Codex,
      hooksActive: false,
    });

    expect(
      h.manager.handleOscNotification({
        terminalId: "claude-1",
        workspacePath: "/ws/alpha",
        tabKind: PaneTabKind.Claude,
        title: "Claude finished",
      }),
    ).toBe(false);

    expect(
      h.manager.handleOscNotification({
        terminalId: "codex-hooked",
        workspacePath: "/ws/alpha",
        tabKind: PaneTabKind.Codex,
        title: "Codex finished",
      }),
    ).toBe(false);

    // Hookless Codex passes through
    expect(
      h.manager.handleOscNotification({
        terminalId: "codex-hookless",
        workspacePath: "/ws/alpha",
        tabKind: PaneTabKind.Codex,
        title: "Codex finished",
      }),
    ).toBe(true);

    // Plain shell passes through
    expect(
      h.manager.handleOscNotification({
        terminalId: "shell-1",
        workspacePath: "/ws/alpha",
        tabKind: PaneTabKind.Shell,
        title: "Build done",
      }),
    ).toBe(true);

    // Pi passes through
    expect(
      h.manager.handleOscNotification({
        terminalId: "pi-1",
        workspacePath: "/ws/alpha",
        tabKind: PaneTabKind.Pi,
        title: "Pi done",
      }),
    ).toBe(true);

    expect(h.postedNotifications).toHaveLength(3);
  });

  it("preserves restored done_unseen across startup session_start until viewed", () => {
    const h = createHarness();
    h.pidToTerminal.set(50, "restored-1");
    h.manager.updateVisibility({ windowFocused: true, visibleTerminalIds: ["other"] });

    h.manager.restoreUnseenTerminals([
      {
        terminalId: "restored-1",
        workspacePath: "/ws/alpha",
        tabKind: PaneTabKind.Claude,
        tabLabel: "Claude",
      },
    ]);
    expect(h.manager.getSnapshot().byTerminalId["restored-1"]?.state).toBe("done_unseen");
    expect(h.postedNotifications).toHaveLength(0);

    // Resumed agent emits session_start — must NOT clear done_unseen
    h.emitHook(50, "session_start", { activated: false });
    expect(h.manager.getSnapshot().byTerminalId["restored-1"]?.state).toBe("done_unseen");

    // Viewing the tab clears it
    h.manager.updateVisibility({ windowFocused: true, visibleTerminalIds: ["restored-1"] });
    expect(h.manager.getSnapshot().byTerminalId["restored-1"]?.state).toBe("idle");
  });

  it("does not postpone needs_input notification when permission_request and permission_prompt repeat", () => {
    const h = createHarness();
    h.pidToTerminal.set(77, "claude-perm");
    h.manager.registerTerminal({
      terminalId: "claude-perm",
      workspacePath: "/ws/alpha",
      tabKind: PaneTabKind.Claude,
      tabLabel: "Claude",
    });
    h.manager.updateVisibility({ windowFocused: false, visibleTerminalIds: [] });

    h.emitHook(77, "user_prompt");
    h.emitHook(77, "permission_request");
    h.advance(300);
    // Repeated permission_prompt arriving at 300ms must NOT reset the 500ms timer
    h.emitHook(77, "permission_prompt");
    h.advance(250); // total 550ms since first permission_request
    expect(h.postedNotifications).toHaveLength(1);
    expect(h.postedNotifications[0]?.body).toBe("Waiting for your input");
  });

  it("keeps authoritative workspacePath over subdirectory or stale post-rename hook cwd (H1)", () => {
    const h = createHarness();
    h.pidToTerminal.set(81, "t-rename");
    h.manager.registerTerminal({
      terminalId: "t-rename",
      workspacePath: "/ws/old-name",
      tabKind: PaneTabKind.Claude,
      tabLabel: "Claude",
    });
    h.manager.updateVisibility({ windowFocused: false, visibleTerminalIds: [] });

    // Agent cds into a subdirectory — record must stay keyed to /ws/old-name
    h.emitHook(81, "user_prompt", { cwd: "/ws/old-name/packages/sub" });
    expect(h.manager.getSnapshot().byTerminalId["t-rename"]?.workspacePath).toBe("/ws/old-name");
    expect(h.manager.getSnapshot().byWorkspacePath["/ws/old-name"]).toBe("working");

    // Rename workspace and mute the renamed workspace
    h.manager.migrateWorkspacePath("/ws/old-name", "/ws/new-name", "new-name");
    h.setConfig({
      notifications: { mutedWorkspacePaths: ["/ws/new-name"] },
    });

    // Running agent still reports stale /ws/old-name in hook events
    h.advance(5_000);
    h.emitHook(81, "stop", { cwd: "/ws/old-name" });
    h.advance(2_000);

    const snap = h.manager.getSnapshot();
    expect(snap.byTerminalId["t-rename"]?.workspacePath).toBe("/ws/new-name");
    expect(snap.byWorkspacePath["/ws/new-name"]).toBe("done_unseen");
    expect(snap.byWorkspacePath["/ws/old-name"]).toBeUndefined();
    // Muted workspace must NOT post notification or increment badge
    expect(h.postedNotifications).toHaveLength(0);
    expect(snap.badgeCount).toBe(0);
  });

  it("preserves native window focus when updating visible terminal IDs (H2)", () => {
    const h = createHarness();
    h.pidToTerminal.set(82, "t-split");
    h.manager.registerTerminal({
      terminalId: "t-split",
      workspacePath: "/ws/alpha",
      tabKind: PaneTabKind.Claude,
    });
    h.manager.setWindowFocused(true);
    h.manager.updateVisibleTerminals(["t-split"]);

    h.emitHook(82, "user_prompt");
    h.advance(5_000);
    h.emitHook(82, "stop");
    h.advance(2_000);
    expect(h.manager.getSnapshot().byTerminalId["t-split"]?.state).toBe("idle");
    expect(h.postedNotifications).toHaveLength(0);

    // Native blur sets unfocused; updateVisibleTerminals must NOT flip it back to focused
    h.manager.setWindowFocused(false);
    h.manager.updateVisibleTerminals(["t-split"]);
    h.emitHook(82, "user_prompt");
    h.advance(5_000);
    h.emitHook(82, "stop");
    h.advance(2_000);
    expect(h.manager.getSnapshot().byTerminalId["t-split"]?.state).toBe("done_unseen");
    expect(h.postedNotifications).toHaveLength(1);
  });

  it("downgrades needs_input to working on approval keystrokes while ignoring terminal protocol sequences (M1)", () => {
    const h = createHarness();
    h.pidToTerminal.set(83, "t-claude");
    h.manager.registerTerminal({
      terminalId: "t-claude",
      workspacePath: "/ws/alpha",
      tabKind: PaneTabKind.Claude,
    });
    h.manager.updateVisibility({ windowFocused: false, visibleTerminalIds: [] });

    h.emitHook(83, "user_prompt");
    h.emitHook(83, "permission_request");
    h.advance(600);
    expect(h.manager.getSnapshot().byTerminalId["t-claude"]?.state).toBe("needs_input");
    expect(h.postedNotifications).toHaveLength(1);

    // Focus-in, mouse report, and arrow navigation must NOT clear needs_input
    h.manager.handleTerminalInput("t-claude", "\x1b[I");
    h.manager.handleTerminalInput("t-claude", "\x1b[<64;10;10M");
    h.manager.handleTerminalInput("t-claude", "\x1b[B");
    expect(h.manager.getSnapshot().byTerminalId["t-claude"]?.state).toBe("needs_input");

    // Pressing Enter approves/answers the prompt -> immediately working + clears delivered banner
    h.manager.handleTerminalInput("t-claude", "\r");
    expect(h.manager.getSnapshot().byTerminalId["t-claude"]?.state).toBe("working");
    expect(h.removedNotifications).toContain("tempest-attention-t-claude");
  });

  it("does not cancel pending done_unseen notification on duplicate stop or idle_prompt (M2)", () => {
    const h = createHarness();
    h.pidToTerminal.set(84, "t-dup-stop");
    h.manager.registerTerminal({
      terminalId: "t-dup-stop",
      workspacePath: "/ws/alpha",
      tabKind: PaneTabKind.Claude,
    });
    h.manager.updateVisibility({ windowFocused: false, visibleTerminalIds: [] });

    h.emitHook(84, "user_prompt");
    h.advance(5_000);
    h.emitHook(84, "stop");
    h.advance(500);
    // Duplicate idle_prompt / stop arrives inside 1500ms debounce window
    h.emitHook(84, "idle_prompt");
    h.emitHook(84, "stop");
    h.advance(1_100);

    expect(h.postedNotifications).toHaveLength(1);
    expect(h.postedNotifications[0]?.body).toBe("Finished its turn");
  });

  it("removes tracked hook PIDs on handleTerminalExit so stale fallback roll-up clears (M4)", () => {
    const h = createHarness();
    h.pidToTerminal.set(85, "t-close");
    h.manager.registerTerminal({
      terminalId: "t-close",
      workspacePath: "/ws/alpha",
      tabKind: PaneTabKind.Claude,
    });
    h.emitHook(85, "user_prompt");
    expect(h.manager.getSnapshot().byWorkspacePath["/ws/alpha"]).toBe("working");

    h.manager.handleTerminalExit("t-close");
    expect(h.removedTrackedPids).toContain(85);
    expect(h.manager.getSnapshot().byWorkspacePath["/ws/alpha"]).toBeUndefined();
  });

  it("suppresses redundant snapshot emissions during repeated pre_tool_use in working state (M5)", () => {
    const h = createHarness();
    h.pidToTerminal.set(86, "t-busy");
    h.manager.registerTerminal({
      terminalId: "t-busy",
      workspacePath: "/ws/alpha",
      tabKind: PaneTabKind.Claude,
    });
    h.emitHook(86, "user_prompt");
    const countAfterStart = h.snapshots.length;

    h.emitHook(86, "pre_tool_use");
    h.emitHook(86, "pre_tool_use");
    h.emitHook(86, "pre_tool_use");
    expect(h.snapshots.length).toBe(countAfterStart);
  });

  it("cancels pending timers on silence/mute and clears needs_input banner when stop arrives", () => {
    const h = createHarness();
    h.pidToTerminal.set(87, "t-cfg");
    h.manager.registerTerminal({
      terminalId: "t-cfg",
      workspacePath: "/ws/alpha",
      tabKind: PaneTabKind.Claude,
    });
    h.manager.updateVisibility({ windowFocused: false, visibleTerminalIds: [] });

    h.emitHook(87, "user_prompt");
    h.emitHook(87, "permission_request");
    // Silence before 500ms debounce fires -> timer cancelled
    h.setConfig({ notifications: { silenced: true } });
    h.advance(1_000);
    expect(h.postedNotifications).toHaveLength(0);

    // Unsilence, get needs_input delivered, then transition to stop -> removes needs_input banner
    h.setConfig({ notifications: { silenced: false } });
    h.emitHook(87, "user_prompt");
    h.emitHook(87, "permission_request");
    h.advance(600);
    expect(h.postedNotifications).toHaveLength(1);

    h.advance(5_000);
    h.emitHook(87, "stop");
    expect(h.removedNotifications).toContain("tempest-attention-t-cfg");
    h.advance(1_600);
    expect(h.postedNotifications).toHaveLength(2);
    expect(h.postedNotifications[1]?.body).toBe("Finished its turn");
  });

  it("skips visible tabs during restoreUnseenTerminals and preserves unseen across unactivated pre_tool_use/stop", () => {
    const h = createHarness();
    h.pidToTerminal.set(88, "restored-bg");
    h.manager.updateVisibility({ windowFocused: true, visibleTerminalIds: ["restored-visible"] });

    h.manager.restoreUnseenTerminals([
      { terminalId: "restored-visible", workspacePath: "/ws/a", tabKind: PaneTabKind.Claude },
      { terminalId: "restored-bg", workspacePath: "/ws/b", tabKind: PaneTabKind.Claude },
    ]);

    expect(h.manager.getSnapshot().byTerminalId["restored-visible"]).toBeUndefined();
    expect(h.manager.getSnapshot().byTerminalId["restored-bg"]?.state).toBe("done_unseen");

    // Unactivated pre_tool_use and stop during auto-resume preserve restored done_unseen
    h.emitHook(88, "pre_tool_use", { activated: false, cwd: "/ws/b" });
    h.emitHook(88, "stop", { activated: false, cwd: "/ws/b" });
    expect(h.manager.getSnapshot().byTerminalId["restored-bg"]?.state).toBe("done_unseen");
  });

  it("rebuilds state from replayed history an earlier run already showed without raising anything new", () => {
    const h = createHarness();
    h.pidToTerminal.set(201, "kept-done");
    h.pidToTerminal.set(202, "kept-working");
    h.pidToTerminal.set(203, "kept-prompt");
    h.manager.updateVisibility({ windowFocused: true, visibleTerminalIds: ["other-term"] });

    // Replay arrives in one burst at launch, before the saved markers.
    h.emitHook(201, "user_prompt", { alreadySeen: true });
    h.emitHook(201, "stop", { alreadySeen: true });
    h.emitHook(202, "user_prompt", { alreadySeen: true });
    h.emitHook(203, "user_prompt", { alreadySeen: true });
    h.emitHook(203, "permission_request", { alreadySeen: true });

    const snap = h.manager.getSnapshot();
    expect(snap.byTerminalId["kept-done"]?.state).toBe("idle");
    expect(snap.byTerminalId["kept-working"]?.state).toBe("working");
    expect(snap.byTerminalId["kept-prompt"]?.state).toBe("needs_input");
    h.advance(10_000);
    expect(h.postedNotifications).toHaveLength(0);

    // The saved marker for a turn that was still unseen at quit goes on top.
    h.manager.restoreUnseenTerminals([
      { terminalId: "kept-done", workspacePath: "/ws/alpha", tabKind: PaneTabKind.Claude },
    ]);
    expect(h.manager.getSnapshot().byTerminalId["kept-done"]?.state).toBe("done_unseen");
    expect(h.postedNotifications).toHaveLength(0);
  });

  it("marks a turn that finished while Tempest was closed as done_unseen", () => {
    const h = createHarness();
    h.pidToTerminal.set(211, "kept");
    h.manager.updateVisibility({ windowFocused: true, visibleTerminalIds: ["other-term"] });

    h.emitHook(211, "user_prompt", { alreadySeen: true });
    // Nobody was connected for the stop: it is news.
    h.emitHook(211, "stop");
    expect(h.manager.getSnapshot().byTerminalId["kept"]?.state).toBe("done_unseen");
    expect(h.manager.getSnapshot().badgeCount).toBe(1);
  });

  it("closes a replayed permission prompt that was answered before the quit", () => {
    const h = createHarness();
    h.pidToTerminal.set(221, "kept");
    h.manager.updateVisibility({ windowFocused: true, visibleTerminalIds: ["other-term"] });

    h.emitHook(221, "user_prompt", { alreadySeen: true });
    h.emitHook(221, "permission_request", { alreadySeen: true });
    expect(h.manager.getSnapshot().byTerminalId["kept"]?.state).toBe("needs_input");

    // The journal also holds the app's note that the user answered it.
    expect(h.manager.clearNeedsInput("kept")).toBeTrue();
    expect(h.manager.getSnapshot().byTerminalId["kept"]?.state).toBe("working");
    expect(h.manager.clearNeedsInput("kept")).toBeFalse();
    h.advance(10_000);
    expect(h.postedNotifications).toHaveLength(0);
  });
});

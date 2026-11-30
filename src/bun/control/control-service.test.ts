import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ActivityState,
  PaneTabKind,
  VCSType,
  WorkspaceStatus,
  type AppConfig,
  type SourceRepo,
  type TempestWorkspace,
} from "../../shared/ipc-types";
import { SessionActivityTracker } from "../hooks/session-activity-tracker";
import type { PtyManager } from "../pty-manager";
import { SessionManager } from "../session-manager";
import { SessionStateManager } from "../session-state-manager";
import {
  ControlService,
  type ControlWorkspaceManagerLike,
  type OpenTerminalTabPayload,
  type PersistedTerminalRecord,
} from "./control-service";
import { ControlError, ControlExitCode } from "./types";

class FakePtyManager {
  private running = new Map<
    string,
    {
      pid: number;
      command: string[];
      cwd: string;
      env?: Record<string, string>;
      writes: string[];
      buffer: Uint8Array;
    }
  >();
  private nextPid = 40_000;

  create(params: {
    id: string;
    command: string[];
    cwd: string;
    env?: Record<string, string>;
    cols: number;
    rows: number;
  }): { success: boolean; error?: string } {
    const pid = this.nextPid++;
    this.running.set(params.id, {
      pid,
      command: params.command,
      cwd: params.cwd,
      env: params.env,
      writes: [],
      buffer: new Uint8Array(0),
    });
    return { success: true };
  }

  registerExisting(id: string, pid: number, bufferText = ""): void {
    this.running.set(id, {
      pid,
      command: [],
      cwd: "/tmp",
      writes: [],
      buffer: new TextEncoder().encode(bufferText),
    });
  }

  write(id: string, data: string): void {
    this.running.get(id)?.writes.push(data);
  }

  getWrites(id: string): string[] {
    return this.running.get(id)?.writes ?? [];
  }

  getCreated(id: string) {
    return this.running.get(id);
  }

  setBuffer(id: string, text: string): void {
    const entry = this.running.get(id);
    if (entry) entry.buffer = new TextEncoder().encode(text);
  }

  exit(id: string): void {
    this.running.delete(id);
  }

  isRunning(id: string): boolean {
    return this.running.has(id);
  }

  getPid(id: string): number | undefined {
    return this.running.get(id)?.pid;
  }

  findTerminalByPid(pid: number): string | undefined {
    for (const [id, entry] of this.running) {
      if (entry.pid === pid) return id;
    }
    return undefined;
  }

  getBufferedOutput(id: string): { data: Uint8Array; seq: number } | null {
    const entry = this.running.get(id);
    if (!entry) return null;
    return { data: entry.buffer, seq: 1 };
  }
}

function makeHarness(options: {
  codexHooksOk?: boolean;
  agyInjectionRoot?: string;
  readWebview?: (params: { terminalId: string; lines: number; raw?: boolean }) => Promise<any>;
  submitDelayMs?: number;
  userTypingGraceMs?: number;
  onAgentInboxChanged?: (state: import("../../shared/ipc-types").AgentInboxState) => void;
} = {}) {
  const tempRoot = mkdtempSync(join(tmpdir(), "tempest-ctrl-svc-"));
  const repo: SourceRepo = {
    id: "repo-1",
    name: "tempest",
    path: "/Users/dev/code/tempest",
    isExpanded: true,
    vcsType: VCSType.JJ,
  };
  const workspaces: TempestWorkspace[] = [
    {
      id: "ws-main",
      name: "main",
      path: "/Users/dev/workspaces/tempest/main",
      repoPath: repo.path,
      status: WorkspaceStatus.Idle,
    },
  ];
  const config: AppConfig = {
    workspaceRoot: "/Users/dev/workspaces",
    claudePath: "/bin/echo",
    codexPath: "/bin/echo",
    piPath: "/bin/echo",
    antigravityPath: "/bin/echo",
    claudeArgs: ["--dangerously-skip-permissions"],
  };

  const workspaceManager: ControlWorkspaceManagerLike = {
    getRepos: () => [repo],
    getWorkspaces: (repoId) => (repoId === repo.id ? workspaces : []),
    getAllWorkspaces: () => workspaces,
    getConfig: () => config,
    createWorkspace: async (_repoId, name) => {
      const ws: TempestWorkspace = {
        id: `ws-${name}`,
        name,
        path: `/Users/dev/workspaces/tempest/${name}`,
        repoPath: repo.path,
        status: WorkspaceStatus.Idle,
      };
      workspaces.push(ws);
      return { success: true, workspace: ws };
    },
  };

  const codexTrustResolver = async () =>
    options.codexHooksOk === false
      ? null
      : {
          k1: "h1",
          k2: "h2",
          k3: "h3",
          k4: "h4",
          k5: "h5",
          k6: "h6",
          k7: "h7",
          k8: "h8",
          k9: "h9",
        };

  const sessionManager = new SessionManager(config, null, codexTrustResolver, {
    injectionRoot: options.agyInjectionRoot ?? join(tempRoot, "zz-agy"),
    settingsDir: tempRoot,
  });
  const ptyManager = new FakePtyManager();
  const sessionStateManager = new SessionStateManager(tempRoot);
  const activityTracker = new SessionActivityTracker();
  const scrollbackCache = new Map<string, { scrollback: string; cwd?: string }>();
  const openedTabs: OpenTerminalTabPayload[] = [];
  const persisted = new Map<string, PersistedTerminalRecord>();

  const service = new ControlService({
    workspaceManager,
    sessionManager,
    ptyManager: ptyManager as unknown as PtyManager,
    sessionStateManager,
    activityTracker,
    scrollbackCache,
    getMcpConnection: () => ({ port: 54321, token: "mcp-tok" }),
    openTerminalTab: (payload) => openedTabs.push(payload),
    onAgentInboxChanged: options.onAgentInboxChanged,
    readWebviewTerminalOutput: options.readWebview,
    getControlInfoPath: () => join(tempRoot, "control.json"),
    // Deep-copied, as it is when it crosses the daemon socket as JSON.
    persistTerminalRecord: (id, record) => persisted.set(id, JSON.parse(JSON.stringify(record))),
    submitDelayMs: options.submitDelayMs ?? 0,
    userTypingGraceMs: options.userTypingGraceMs ?? 0,
  });

  return {
    tempRoot,
    repo,
    workspaces,
    ptyManager,
    sessionStateManager,
    activityTracker,
    scrollbackCache,
    openedTabs,
    persisted,
    service,
    cleanup: () => {
      service.dispose();
      rmSync(tempRoot, { recursive: true, force: true });
    },
  };
}

let cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups) fn();
  cleanups = [];
});

describe("ControlService", () => {
  it("lists repos and workspaces and creates workspace with optional agent + model/effort", async () => {
    const h = makeHarness();
    cleanups.push(h.cleanup);

    expect(h.service.listRepos()).toHaveLength(1);
    expect(h.service.listWorkspaces()).toHaveLength(1);

    // Rejects --prompt without --agent
    await expect(
      h.service.createWorkspace({ name: "bad-ws", prompt: "hello" }),
    ).rejects.toBeInstanceOf(ControlError);

    // Creates workspace and launches Claude in plan mode with model/effort
    const created = await h.service.createWorkspace({
      name: "feature-x",
      branch: "main",
      agent: "claude",
      model: "opus",
      effort: "high",
      planMode: true,
      prompt: "Design feature X",
    });

    expect(created.workspace.name).toBe("feature-x");
    expect(created.agent).toBeDefined();
    expect(created.agent!.kind).toBe("claude");
    expect(h.openedTabs).toHaveLength(1);
    expect(h.openedTabs[0]!.workspacePath).toBe(created.workspace.path);
    expect(h.openedTabs[0]!.tab.prestarted).toBe(true);

    const spawned = h.ptyManager.getCreated(created.agent!.id)!;
    const cmdStr = spawned.command[2]!;
    expect(cmdStr).toContain("'--permission-mode' 'plan'");
    expect(cmdStr).toContain("'--model' 'opus'");
    expect(cmdStr).toContain("'--effort' 'high'");
    expect(cmdStr).toContain("'--' 'Design feature X'");
    expect(spawned.env?.TEMPEST_AGENT_ID).toBe(created.agent!.id);
    expect(spawned.env?.TEMPEST_WORKSPACE_NAME).toBe("feature-x");
  });

  it("agent-control state survives an app restart for sessions that kept running", async () => {
    const before = makeHarness();
    cleanups.push(before.cleanup);
    const wsPath = before.workspaces[0]!.path;

    before.ptyManager.registerExisting("parent", 7001);
    before.service.registerUiTerminal({ id: "parent", kind: "claude", workspacePath: wsPath, cwd: wsPath });
    before.ptyManager.registerExisting("shell", 7002);
    before.service.registerUiTerminal({ id: "shell", kind: "shell", workspacePath: wsPath, cwd: wsPath });
    const child = await before.service.launchAgent({
      agent: "claude",
      workspace: wsPath,
      fromAgentId: "parent",
    });
    // The child is mid-turn, so a message to it is queued, not delivered.
    before.activityTracker.handleEvent({
      eventType: "user_prompt",
      pid: before.ptyManager.getPid(child.id)!,
      cwd: wsPath,
    } as any);
    await before.service.sendAgentMessage({
      targetId: child.id,
      message: "queued while you were busy",
      fromAgentId: "parent",
    });
    expect(before.ptyManager.getWrites(child.id).join("")).not.toContain("queued while you were busy");

    // A new app process: same terminals still running, nothing in memory.
    const after = makeHarness();
    cleanups.push(after.cleanup);
    const afterWs = after.workspaces[0]!.path;
    after.ptyManager.registerExisting("parent", 7001);
    after.ptyManager.registerExisting("shell", 7002);
    after.ptyManager.registerExisting(child.id, 7003);
    for (const [id, record] of before.persisted) {
      // Workspace paths differ between the two harnesses' temp dirs.
      const moved = record.agent ? { ...record, workspacePath: afterWs } : record;
      after.service.restoreTerminalRecord(id, moved);
    }

    const agents = after.service.listAgents({ all: true });
    expect(agents.map((a) => a.id).sort()).toEqual([child.id, "parent"].sort());
    expect(agents.find((a) => a.id === child.id)!.parentAgentId).toBe("parent");

    const inbox = after.service.getAgentMessages({ targetId: child.id });
    expect(inbox.messages.map((m) => m.text)).toEqual(["queued while you were busy"]);
    expect(after.service.getPendingInboxState(child.id).messages).toHaveLength(1);

    // The shell is still off limits.
    await expect(after.service.readAgentOutput({ targetId: "shell" })).rejects.toThrow();

    // Once the agent goes idle, the queued message is finally delivered.
    after.activityTracker.handleEvent({ eventType: "stop", pid: 7003, cwd: afterWs } as any);
    await Bun.sleep(50);
    expect(after.ptyManager.getWrites(child.id).join("")).toContain("queued while you were busy");
  });

  it("refuses to list or control shell and editor terminals (403 forbidden)", async () => {
    const h = makeHarness();
    cleanups.push(h.cleanup);

    h.ptyManager.registerExisting("shell-1", 1001, "zsh output");
    h.service.registerUiTerminal({
      id: "shell-1",
      kind: "shell",
      workspacePath: h.workspaces[0]!.path,
      cwd: h.workspaces[0]!.path,
    });

    h.ptyManager.registerExisting("claude-1", 1002, "claude output");
    h.service.registerUiTerminal({
      id: "claude-1",
      kind: "claude",
      workspacePath: h.workspaces[0]!.path,
      cwd: h.workspaces[0]!.path,
    });

    const agents = h.service.listAgents({ all: true });
    expect(agents.map((a) => a.id)).toEqual(["claude-1"]);

    for (const op of [
      () => h.service.sendAgentMessage({ targetId: "shell-1", message: "rm -rf /" }),
      () => h.service.readAgentOutput({ targetId: "shell-1" }),
      () => h.service.waitAgent({ targetId: "shell-1" }),
    ]) {
      try {
        await op();
        throw new Error("Expected ControlError");
      } catch (err) {
        expect(err).toBeInstanceOf(ControlError);
        expect((err as ControlError).status).toBe(403);
        expect((err as ControlError).code).toBe("forbidden_non_agent");
      }
    }
  });

  it("launches Codex from Claude with sender header, parent lineage, model/effort, and handles wait races", async () => {
    const h = makeHarness();
    cleanups.push(h.cleanup);

    // Register parent Claude tab
    h.ptyManager.registerExisting("claude-parent", 2001);
    h.service.registerUiTerminal({
      id: "claude-parent",
      kind: "claude",
      workspacePath: h.workspaces[0]!.path,
      cwd: h.workspaces[0]!.path,
    });

    const launched = await h.service.launchAgent({
      agent: "codex",
      prompt: "Review auth.ts",
      workspace: h.workspaces[0]!.path,
      model: "gpt-5",
      effort: "high",
      fromAgentId: "claude-parent",
    });

    expect(launched.parentAgentId).toBe("claude-parent");
    expect(launched.headerAttached).toBe(true);
    expect(launched.activityCapabilities).toEqual({
      working: true,
      idle: true,
      needsInput: true,
    });

    const spawned = h.ptyManager.getCreated(launched.id)!;
    const cmdStr = spawned.command[2]!;
    expect(cmdStr).toContain("'--model' 'gpt-5'");
    expect(cmdStr).toContain("model_reasoning_effort=\"high\"");
    expect(cmdStr).toContain("[Tempest message from claude agent claude-parent");
    expect(cmdStr).toContain("Review auth.ts");
    expect(spawned.env?.TEMPEST_PARENT_AGENT_ID).toBe("claude-parent");

    // Start waiting immediately after launch
    const waitPromise = h.service.waitAgent({
      targetId: launched.id,
      callerAgentId: "claude-parent",
      sliceMs: 5_000,
    });

    // session_start (Idle) arrives before prompt starts — MUST NOT resolve wait!
    h.activityTracker.handleEvent({
      eventType: "session_start",
      pid: launched.pid!,
      cwd: h.workspaces[0]!.path,
    });
    await new Promise((r) => setTimeout(r, 20));

    // Now Codex begins working and then stops -> wait resolves with exitCode 0 (idle)
    h.activityTracker.handleEvent({
      eventType: "user_prompt",
      pid: launched.pid!,
      cwd: h.workspaces[0]!.path,
    });
    h.activityTracker.handleEvent({
      eventType: "stop",
      pid: launched.pid!,
      cwd: h.workspaces[0]!.path,
    });

    const waitRes = await waitPromise;
    expect(waitRes.status).toBe("idle");
    expect(waitRes.exitCode).toBe(ControlExitCode.Idle);

    // Follow-up send while Codex is idle: immediate wait must NOT return stale Idle
    const sendRes = await h.service.sendAgentMessage({
      targetId: launched.id,
      message: "Check line 42 too",
      fromAgentId: "claude-parent",
    });
    expect(sendRes.delivered).toBe("immediate");
    expect(sendRes.headerAttached).toBe(true);
    const writes = h.ptyManager.getWrites(launched.id);
    expect(writes.join("")).toContain("[Tempest message from claude agent claude-parent");
    expect(writes.join("")).toContain("Check line 42 too");
    expect(writes[writes.length - 1]).toBe("\r");

    const wait2 = h.service.waitAgent({
      targetId: launched.id,
      callerAgentId: "claude-parent",
      sliceMs: 5_000,
    });
    // Codex asks for permission -> NeedsInput (exit code 2)
    h.activityTracker.handleEvent({
      eventType: "permission_request",
      pid: launched.pid!,
      cwd: h.workspaces[0]!.path,
    });
    const wait2Res = await wait2;
    expect(wait2Res.status).toBe("needs_input");
    expect(wait2Res.exitCode).toBe(ControlExitCode.NeedsInput);
  });

  it("supports two-way conversation: reply wakes blocking waiter with exit code 5", async () => {
    const h = makeHarness();
    cleanups.push(h.cleanup);

    h.ptyManager.registerExisting("claude-coord", 3001);
    h.service.registerUiTerminal({
      id: "claude-coord",
      kind: "claude",
      workspacePath: h.workspaces[0]!.path,
      cwd: h.workspaces[0]!.path,
    });

    const worker = await h.service.launchAgent({
      agent: "codex",
      prompt: "Refactor auth",
      workspace: h.workspaces[0]!.path,
      fromAgentId: "claude-coord",
    });

    // Coordinator blocks waiting on worker
    const waitPromise = h.service.waitAgent({
      targetId: worker.id,
      callerAgentId: "claude-coord",
      sliceMs: 5_000,
    });

    // Worker calls `tempest agent reply` with a question
    const replyRes = await h.service.replyToSender({
      callerAgentId: worker.id,
      message: "Should we keep v1 token format?",
    });

    expect(replyRes.delivered).toBe("woke_waiter");
    expect(replyRes.targetId).toBe("claude-coord");

    const waitRes = await waitPromise;
    expect(waitRes.status).toBe("message");
    expect(waitRes.exitCode).toBe(ControlExitCode.Message);
    expect(waitRes.message?.fromAgentId).toBe(worker.id);
    expect(waitRes.message?.fromKind).toBe("codex");
    expect(waitRes.message?.text).toBe("Should we keep v1 token format?");
  });

  it("queues replies to a working agent and flushes them when it becomes idle", async () => {
    const h = makeHarness();
    cleanups.push(h.cleanup);

    h.ptyManager.registerExisting("coord", 4001);
    h.service.registerUiTerminal({
      id: "coord",
      kind: "claude",
      workspacePath: h.workspaces[0]!.path,
      cwd: h.workspaces[0]!.path,
    });
    // Mark coordinator as actively working
    h.activityTracker.handleEvent({
      eventType: "user_prompt",
      pid: 4001,
      cwd: h.workspaces[0]!.path,
    });

    const worker = await h.service.launchAgent({
      agent: "codex",
      prompt: "Run audit",
      workspace: h.workspaces[0]!.path,
      fromAgentId: "coord",
    });

    // Worker replies while coordinator is busy -> queued, not written yet
    const r1 = await h.service.replyToSender({
      callerAgentId: worker.id,
      message: "Part 1 done",
    });
    expect(r1.delivered).toBe("queued");
    expect(r1.queueLength).toBe(1);
    expect(h.ptyManager.getWrites("coord")).toHaveLength(0);

    // Second reply coalesces in the queue
    const r2 = await h.service.replyToSender({
      callerAgentId: worker.id,
      message: "Part 2 done",
    });
    expect(r2.delivered).toBe("queued");
    expect(r2.queueLength).toBe(2);

    // Coordinator finishes its turn -> both messages flush via bracketed paste + \r
    h.activityTracker.handleEvent({
      eventType: "stop",
      pid: 4001,
      cwd: h.workspaces[0]!.path,
    });
    await new Promise((r) => setTimeout(r, 10));

    const coordWrites = h.ptyManager.getWrites("coord").join("");
    expect(coordWrites).toContain("\x1b[200~");
    expect(coordWrites).toContain("Part 1 done");
    expect(coordWrites).toContain("Part 2 done");
    expect(coordWrites).toContain("\x1b[201~");
    expect(coordWrites.endsWith("\r")).toBe(true);
  });

  it("is honest about Pi, Antigravity, and hookless Codex wait capabilities", async () => {
    const h = makeHarness({ codexHooksOk: false });
    cleanups.push(h.cleanup);

    const pi = await h.service.launchAgent({
      agent: "pi",
      prompt: "Hello Pi",
      workspace: h.workspaces[0]!.path,
      model: "claude-sonnet",
      effort: "medium",
    });
    expect(h.ptyManager.getCreated(pi.id)!.command[2]).toContain("'--thinking' 'medium'");
    const piWait = await h.service.waitAgent({ targetId: pi.id, waitFor: "any" });
    expect(piWait.status).toBe("unsupported");
    expect(piWait.exitCode).toBe(ControlExitCode.Unsupported);
    expect(piWait.reason).toContain("Pi");

    // Codex whose hook trust probe failed -> unsupported
    const codex = await h.service.launchAgent({
      agent: "codex",
      prompt: "Hello Codex",
      workspace: h.workspaces[0]!.path,
    });
    const codexWait = await h.service.waitAgent({ targetId: codex.id, waitFor: "idle" });
    expect(codexWait.status).toBe("unsupported");
    expect(codexWait.exitCode).toBe(ControlExitCode.Unsupported);

    // Antigravity -> supports idle (with limitations note), rejects needs_input
    const agy = await h.service.launchAgent({
      agent: "antigravity",
      prompt: "Hello agy",
      workspace: h.workspaces[0]!.path,
      model: "flash",
      effort: "high",
    });
    expect(h.ptyManager.getCreated(agy.id)!.command[2]).toContain("'--prompt-interactive'");
    expect(h.ptyManager.getCreated(agy.id)!.command[2]).toContain("'--effort' 'high'");

    const agyNeedsInput = await h.service.waitAgent({
      targetId: agy.id,
      waitFor: "needs_input",
    });
    expect(agyNeedsInput.status).toBe("unsupported");
    expect(agyNeedsInput.exitCode).toBe(ControlExitCode.Unsupported);

    // --for exit still works even on Pi
    const piExitWait = h.service.waitAgent({ targetId: pi.id, waitFor: "exit", sliceMs: 5_000 });
    h.ptyManager.exit(pi.id);
    h.service.handleTerminalExit(pi.id, 0);
    const piExitRes = await piExitWait;
    expect(piExitRes.status).toBe("exited");
    expect(piExitRes.exitCode).toBe(ControlExitCode.Idle);
  });

  it("reads output from xterm when available and falls back to ANSI-stripped ring buffer", async () => {
    const h = makeHarness({
      readWebview: async ({ terminalId }) =>
        terminalId === "agent-xterm"
          ? { ok: true, lines: ["rendered line 1", "rendered line 2"], text: "rendered line 1\nrendered line 2" }
          : null,
    });
    cleanups.push(h.cleanup);

    h.ptyManager.registerExisting("agent-xterm", 5001, "\x1b[31mraw\x1b[0m");
    h.service.registerUiTerminal({
      id: "agent-xterm",
      kind: "claude",
      workspacePath: h.workspaces[0]!.path,
      cwd: h.workspaces[0]!.path,
    });

    const r1 = await h.service.readAgentOutput({ targetId: "agent-xterm", lines: 10 });
    expect(r1.source).toBe("xterm");
    expect(r1.lines).toEqual(["rendered line 1", "rendered line 2"]);

    h.ptyManager.registerExisting(
      "agent-fallback",
      5002,
      "\x1b[32mline A\x1b[0m\r\n\x1b[33mline B\x1b[0m\r\n",
    );
    h.service.registerUiTerminal({
      id: "agent-fallback",
      kind: "codex",
      workspacePath: h.workspaces[0]!.path,
      cwd: h.workspaces[0]!.path,
    });

    const r2 = await h.service.readAgentOutput({ targetId: "agent-fallback", lines: 10 });
    expect(r2.source).toBe("ring_buffer");
    expect(r2.lines).toEqual(["line A", "line B"]);

    const r2Raw = await h.service.readAgentOutput({
      targetId: "agent-fallback",
      lines: 10,
      raw: true,
    });
    expect(r2Raw.text).toContain("\x1b[32m");
  });

  it("queues messages sent to an agent sitting at NeedsInput instead of submitting its approval prompt", async () => {
    const h = makeHarness();
    cleanups.push(h.cleanup);

    h.ptyManager.registerExisting("claude-approval", 6001);
    h.service.registerUiTerminal({
      id: "claude-approval",
      kind: "claude",
      workspacePath: h.workspaces[0]!.path,
      cwd: h.workspaces[0]!.path,
    });
    h.activityTracker.handleEvent({
      eventType: "permission_request",
      pid: 6001,
      cwd: h.workspaces[0]!.path,
    });

    // Normal send must queue (not press Enter on the approval prompt!)
    const queued = await h.service.sendAgentMessage({
      targetId: "claude-approval",
      message: "Also check tests after approving",
    });
    expect(queued.delivered).toBe("queued");
    expect(queued.queueLength).toBe(1);
    expect(h.ptyManager.getWrites("claude-approval")).toHaveLength(0);

    // Explicit --raw --now bypasses queue to answer the prompt directly
    const rawAnswer = await h.service.sendAgentMessage({
      targetId: "claude-approval",
      message: "y",
      raw: true,
      now: true,
    });
    expect(rawAnswer.delivered).toBe("immediate");
    expect(h.ptyManager.getWrites("claude-approval")).toEqual(["y", "\r"]);

    // Once the agent finishes and returns to Idle, the queued message flushes cleanly
    h.activityTracker.handleEvent({
      eventType: "stop",
      pid: 6001,
      cwd: h.workspaces[0]!.path,
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(h.ptyManager.getWrites("claude-approval").join("")).toContain(
      "Also check tests after approving",
    );
  });

  it("cleans up aborted wait callers immediately so replies are never swallowed", async () => {
    const h = makeHarness();
    cleanups.push(h.cleanup);

    h.ptyManager.registerExisting("coord-abort", 6101);
    h.service.registerUiTerminal({
      id: "coord-abort",
      kind: "claude",
      workspacePath: h.workspaces[0]!.path,
      cwd: h.workspaces[0]!.path,
    });

    const worker = await h.service.launchAgent({
      agent: "codex",
      prompt: "Work",
      workspace: h.workspaces[0]!.path,
      fromAgentId: "coord-abort",
    });

    // Coordinator starts waiting, then its CLI process is killed (AbortSignal fires)
    const ac = new AbortController();
    const waitPromise = h.service.waitAgent({
      targetId: worker.id,
      callerAgentId: "coord-abort",
      sliceMs: 5_000,
      signal: ac.signal,
    });
    ac.abort();
    const abortedWait = await waitPromise;
    expect(abortedWait.status).toBe("pending");

    // Worker replies right after abort -> must NOT resolve into dead waiter or grace-hold;
    // must deliver directly to coordinator's PTY (since coord is idle/unknown).
    const reply = await h.service.replyToSender({
      callerAgentId: worker.id,
      message: "Finished review",
    });
    expect(reply.delivered).toBe("immediate");
    expect(h.ptyManager.getWrites("coord-abort").join("")).toContain("Finished review");
  });

  it("does not resolve wait as idle before queued messages are drained and processed", async () => {
    const h = makeHarness();
    cleanups.push(h.cleanup);

    h.ptyManager.registerExisting("worker-q", 6201);
    h.service.registerUiTerminal({
      id: "worker-q",
      kind: "claude",
      workspacePath: h.workspaces[0]!.path,
      cwd: h.workspaces[0]!.path,
    });

    // Worker is busy on turn 1
    h.activityTracker.handleEvent({
      eventType: "user_prompt",
      pid: 6201,
      cwd: h.workspaces[0]!.path,
    });

    // Caller sends follow-up (queued) and waits for worker to finish
    const sendRes = await h.service.sendAgentMessage({
      targetId: "worker-q",
      message: "Turn 2 work",
    });
    expect(sendRes.delivered).toBe("queued");

    let waitResolved = false;
    const waitPromise = h.service
      .waitAgent({ targetId: "worker-q", sliceMs: 5_000 })
      .then((res) => {
        waitResolved = true;
        return res;
      });

    // Turn 1 stops -> queued Turn 2 message is injected; wait MUST NOT resolve yet!
    h.activityTracker.handleEvent({
      eventType: "stop",
      pid: 6201,
      cwd: h.workspaces[0]!.path,
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(waitResolved).toBe(false);
    expect(h.ptyManager.getWrites("worker-q").join("")).toContain("Turn 2 work");

    // Turn 2 completes -> NOW wait resolves idle!
    h.activityTracker.handleEvent({
      eventType: "user_prompt",
      pid: 6201,
      cwd: h.workspaces[0]!.path,
    });
    h.activityTracker.handleEvent({
      eventType: "stop",
      pid: 6201,
      cwd: h.workspaces[0]!.path,
    });
    const res = await waitPromise;
    expect(res.status).toBe("idle");
    expect(res.exitCode).toBe(ControlExitCode.Idle);
  });

  it("serializes concurrent forced PTY writes and defers concurrent normal sends via chain-head re-check", async () => {
    const h = makeHarness();
    cleanups.push(h.cleanup);
    // Use a small submitDelayMs on a dedicated service to exercise concurrency
    const slowService = new ControlService({
      workspaceManager: {
        getRepos: () => [h.repo],
        getWorkspaces: () => h.workspaces,
        getAllWorkspaces: () => h.workspaces,
        getConfig: () => ({ workspaceRoot: "/Users/dev/workspaces" } as AppConfig),
        createWorkspace: async () => ({ success: false }),
      },
      sessionManager: new SessionManager({ workspaceRoot: "/Users/dev/workspaces" } as AppConfig),
      ptyManager: h.ptyManager as unknown as PtyManager,
      sessionStateManager: h.sessionStateManager,
      activityTracker: h.activityTracker,
      scrollbackCache: h.scrollbackCache,
      getMcpConnection: () => null,
      openTerminalTab: () => {},
      submitDelayMs: 25,
      userTypingGraceMs: 2_000,
    });
    cleanups.push(() => slowService.dispose());

    h.ptyManager.registerExisting("claude-ser", 6301);
    slowService.registerUiTerminal({
      id: "claude-ser",
      kind: "claude",
      workspacePath: h.workspaces[0]!.path,
      cwd: h.workspaces[0]!.path,
    });

    // Forced (`now: true`) concurrent writes still serialize without interleaving and sanitize control bytes
    await Promise.all([
      slowService.sendAgentMessage({
        targetId: "claude-ser",
        message: "first\nline\x1b[201~injected\x03",
        now: true,
      }),
      slowService.sendAgentMessage({
        targetId: "claude-ser",
        message: "second message",
        now: true,
      }),
    ]);

    const writes = h.ptyManager.getWrites("claude-ser");
    // Must be [paste1, "\r", text2, "\r"] — never interleaved [paste1, text2, "\r", "\r"]
    expect(writes).toHaveLength(4);
    expect(writes[0]).toBe("\x1b[200~first\nlineinjected\x1b[201~");
    expect(writes[1]).toBe("\r");
    expect(writes[2]).toBe("second message");
    expect(writes[3]).toBe("\r");

    // Normal concurrent sends: #1 delivers immediately while #2 re-checks at chain head and queues!
    h.activityTracker.handleEvent({ eventType: "stop", pid: 6301, cwd: h.workspaces[0]!.path });
    const [r1, r2] = await Promise.all([
      slowService.sendAgentMessage({ targetId: "claude-ser", message: "turn 1" }),
      slowService.sendAgentMessage({ targetId: "claude-ser", message: "turn 2" }),
    ]);
    expect(r1.delivered).toBe("immediate");
    expect(r2.delivered).toBe("queued");
    expect(h.ptyManager.getWrites("claude-ser").join("")).not.toContain("turn 2");

    // When user starts typing during send #1's paste delay on an agent without idle hooks (Pi),
    // send #2 re-checks typing at chain head and queues instead of clobbering the user's draft!
    h.ptyManager.registerExisting("pi-ser", 6302);
    slowService.registerUiTerminal({
      id: "pi-ser",
      kind: "pi",
      workspacePath: h.workspaces[0]!.path,
      cwd: h.workspaces[0]!.path,
    });
    const p1 = slowService.sendAgentMessage({ targetId: "pi-ser", message: "alpha\nbeta" });
    const p2 = slowService.sendAgentMessage({ targetId: "pi-ser", message: "gamma" });
    slowService.recordUserTerminalInput("pi-ser", "user started typing");
    const [pr1, pr2] = await Promise.all([p1, p2]);
    expect(pr1.delivered).toBe("immediate");
    expect(pr2.delivered).toBe("queued");
    expect(h.ptyManager.getWrites("pi-ser").join("")).not.toContain("gamma");
  });

  it("clears inherited TEMPEST_* env vars for non-agent PTYs and rejects self-wait / empty messages", async () => {
    const h = makeHarness();
    cleanups.push(h.cleanup);

    const shellEnv = h.service.buildPtyContextEnv({
      terminalId: "shell-99",
      cwd: h.workspaces[0]!.path,
      workspacePath: h.workspaces[0]!.path,
      kind: "shell",
    });
    expect(shellEnv.TEMPEST_TERMINAL_ID).toBe("shell-99");
    expect(shellEnv.TEMPEST_AGENT_ID).toBeUndefined();
    expect(shellEnv.TEMPEST_AGENT_KIND).toBeUndefined();
    expect(shellEnv.TEMPEST_PARENT_AGENT_ID).toBeUndefined();
    expect("TEMPEST_AGENT_ID" in shellEnv).toBe(true);

    h.ptyManager.registerExisting("claude-self", 6401);
    h.service.registerUiTerminal({
      id: "claude-self",
      kind: "claude",
      workspacePath: h.workspaces[0]!.path,
      cwd: h.workspaces[0]!.path,
    });

    await expect(
      h.service.waitAgent({ targetId: "claude-self", callerAgentId: "claude-self" }),
    ).rejects.toMatchObject({ status: 400 });

    await expect(
      h.service.sendAgentMessage({ targetId: "claude-self", message: "" }),
    ).rejects.toMatchObject({ status: 400 });
  });

  it("reports delivered='held' during the wait-slice grace window and delivers on next wait", async () => {
    const h = makeHarness();
    cleanups.push(h.cleanup);

    h.ptyManager.registerExisting("coord-grace", 6501);
    h.service.registerUiTerminal({
      id: "coord-grace",
      kind: "claude",
      workspacePath: h.workspaces[0]!.path,
      cwd: h.workspaces[0]!.path,
    });

    const worker = await h.service.launchAgent({
      agent: "codex",
      prompt: "Slow task",
      workspace: h.workspaces[0]!.path,
      fromAgentId: "coord-grace",
    });

    // Slice 1 times out cleanly -> sets recentWaiterByPair grace window
    const slice1 = await h.service.waitAgent({
      targetId: worker.id,
      callerAgentId: "coord-grace",
      sliceMs: 100,
    });
    expect(slice1.status).toBe("pending");

    // Worker replies right in the gap between slices
    const reply = await h.service.replyToSender({
      callerAgentId: worker.id,
      message: "Question between slices",
    });
    expect(reply.delivered).toBe("held");

    // Slice 2 immediately picks up the held message
    const slice2 = await h.service.waitAgent({
      targetId: worker.id,
      callerAgentId: "coord-grace",
      sliceMs: 5_000,
    });
    expect(slice2.status).toBe("message");
    expect(slice2.exitCode).toBe(ControlExitCode.Message);
    expect(slice2.message?.text).toBe("Question between slices");
  });

  it("arms pendingTurnAfterSeq before awaiting PTY write so concurrent waits and fast stops never race", async () => {
    const h = makeHarness();
    cleanups.push(h.cleanup);

    const slowService = new ControlService({
      workspaceManager: {
        getRepos: () => [h.repo],
        getWorkspaces: () => h.workspaces,
        getAllWorkspaces: () => h.workspaces,
        getConfig: () => ({ workspaceRoot: "/Users/dev/workspaces" } as AppConfig),
        createWorkspace: async () => ({ success: false }),
      },
      sessionManager: new SessionManager({ workspaceRoot: "/Users/dev/workspaces" } as AppConfig),
      ptyManager: h.ptyManager as unknown as PtyManager,
      sessionStateManager: h.sessionStateManager,
      activityTracker: h.activityTracker,
      scrollbackCache: h.scrollbackCache,
      getMcpConnection: () => null,
      openTerminalTab: () => {},
      submitDelayMs: 40,
    });
    cleanups.push(() => slowService.dispose());

    h.ptyManager.registerExisting("claude-fast", 6601);
    slowService.registerUiTerminal({
      id: "claude-fast",
      kind: "claude",
      workspacePath: h.workspaces[0]!.path,
      cwd: h.workspaces[0]!.path,
    });
    // Start in Idle state
    h.activityTracker.handleEvent({
      eventType: "stop",
      pid: 6601,
      cwd: h.workspaces[0]!.path,
    });

    // Begin sending (will sleep 40ms before writing \r)
    const sendPromise = slowService.sendAgentMessage({
      targetId: "claude-fast",
      message: "Quick check",
    });

    // A wait started immediately during the write delay must NOT return stale Idle
    let waitSettled = false;
    const waitPromise = slowService
      .waitAgent({ targetId: "claude-fast", sliceMs: 5_000 })
      .then((res) => {
        waitSettled = true;
        return res;
      });
    await new Promise((r) => setTimeout(r, 10));
    expect(waitSettled).toBe(false);

    // Even if a fast stop arrives BEFORE sendPromise finishes awaiting, the
    // watermark was already armed before the write so it clears cleanly!
    h.activityTracker.handleEvent({
      eventType: "stop",
      pid: 6601,
      cwd: h.workspaces[0]!.path,
    });

    await sendPromise;
    const waitRes = await waitPromise;
    expect(waitRes.status).toBe("idle");
    expect(waitRes.exitCode).toBe(ControlExitCode.Idle);

    // Subsequent wait also returns idle immediately (watermark was not re-armed stale)
    const waitAfter = await slowService.waitAgent({
      targetId: "claude-fast",
      sliceMs: 200,
    });
    expect(waitAfter.status).toBe("idle");
  });

  it("preserves held replies for a waiting parent when the replying worker exits immediately", async () => {
    const h = makeHarness();
    cleanups.push(h.cleanup);

    h.ptyManager.registerExisting("coord-exit", 6701);
    h.service.registerUiTerminal({
      id: "coord-exit",
      kind: "claude",
      workspacePath: h.workspaces[0]!.path,
      cwd: h.workspaces[0]!.path,
    });

    const worker = await h.service.launchAgent({
      agent: "codex",
      prompt: "Quick report",
      workspace: h.workspaces[0]!.path,
      fromAgentId: "coord-exit",
    });

    // Parent ends a wait slice -> grace window active
    const slice1 = await h.service.waitAgent({
      targetId: worker.id,
      callerAgentId: "coord-exit",
      sliceMs: 100,
    });
    expect(slice1.status).toBe("pending");

    // Worker replies in the grace window and immediately exits
    const reply = await h.service.replyToSender({
      callerAgentId: worker.id,
      message: "Final report before exit",
    });
    expect(reply.delivered).toBe("held");

    h.ptyManager.exit(worker.id);
    h.service.handleTerminalExit(worker.id, 0);

    // Parent's next wait slice MUST still receive the held reply
    const slice2 = await h.service.waitAgent({
      targetId: worker.id,
      callerAgentId: "coord-exit",
      sliceMs: 5_000,
    });
    expect(slice2.status).toBe("message");
    expect(slice2.exitCode).toBe(ControlExitCode.Message);
    expect(slice2.message?.text).toBe("Final report before exit");
  });

  it("reports exited (not unsupported) when waiting on an already-exited Pi or hookless agent", async () => {
    const h = makeHarness({ codexHooksOk: false });
    cleanups.push(h.cleanup);

    const pi = await h.service.launchAgent({
      agent: "pi",
      prompt: "Short task",
      workspace: h.workspaces[0]!.path,
    });
    h.ptyManager.exit(pi.id);
    h.service.handleTerminalExit(pi.id, 2);

    const waitAny = await h.service.waitAgent({ targetId: pi.id, waitFor: "any" });
    expect(waitAny.status).toBe("exited");
    expect(waitAny.exitCode).toBe(ControlExitCode.Exited);
    expect(waitAny.processExitCode).toBe(2);

    const waitIdle = await h.service.waitAgent({ targetId: pi.id, waitFor: "idle" });
    expect(waitIdle.status).toBe("exited");
    expect(waitIdle.exitCode).toBe(ControlExitCode.Exited);
  });

  it("defers incoming replies while the user is actively typing and flushes cleanly once quiet", async () => {
    const h = makeHarness({ userTypingGraceMs: 60 });
    cleanups.push(h.cleanup);

    h.ptyManager.registerExisting("coord-typing", 6801);
    h.service.registerUiTerminal({
      id: "coord-typing",
      kind: "claude",
      workspacePath: h.workspaces[0]!.path,
      cwd: h.workspaces[0]!.path,
    });
    h.activityTracker.handleEvent({
      eventType: "stop",
      pid: 6801,
      cwd: h.workspaces[0]!.path,
    });

    const worker = await h.service.launchAgent({
      agent: "codex",
      prompt: "Review PR",
      workspace: h.workspaces[0]!.path,
      fromAgentId: "coord-typing",
    });

    // Clicking / scrolling (focus + mouse escape sequences) does NOT defer delivery
    h.service.recordUserTerminalInput("coord-typing", "\x1b[I\x1b[<64;10;10M");
    expect(h.service.listAgents({ all: true }).find((a) => a.id === "coord-typing")?.userTyping).toBe(false);

    // User starts typing a draft in coord-typing's terminal
    h.service.recordUserTerminalInput("coord-typing", "Actually wait");
    expect(h.service.listAgents({ all: true }).find((a) => a.id === "coord-typing")?.userTyping).toBe(true);

    // Worker replies while user is mid-sentence -> MUST queue instead of writing to PTY
    const reply = await h.service.replyToSender({
      callerAgentId: worker.id,
      message: "Review complete: 2 minor issues",
    });
    expect(reply.delivered).toBe("queued");
    expect(reply.reason).toContain("typing");
    expect(h.ptyManager.getWrites("coord-typing")).toEqual([]);

    // Even a stop hook arriving while draft is still dirty must NOT interrupt the user
    h.activityTracker.handleEvent({
      eventType: "stop",
      pid: 6801,
      cwd: h.workspaces[0]!.path,
    });
    await new Promise((r) => setTimeout(r, 80));
    expect(h.ptyManager.getWrites("coord-typing")).toEqual([]);

    // Inbox already holds the verbatim queued message
    const pendingInbox = h.service.getAgentMessages({
      targetId: "coord-typing",
      pendingOnly: true,
    });
    expect(pendingInbox.userTyping).toBe(true);
    expect(pendingInbox.queuedMessageCount).toBe(1);
    expect(pendingInbox.messages).toHaveLength(1);
    expect(pendingInbox.messages[0]!.status).toBe("queued");
    expect(pendingInbox.messages[0]!.text).toBe("Review complete: 2 minor issues");

    // User clears their draft with Ctrl-U -> after grace expires, queued reply flushes automatically
    h.service.recordUserTerminalInput("coord-typing", "\x15");
    await new Promise((r) => setTimeout(r, 120));

    const writes = h.ptyManager.getWrites("coord-typing").join("");
    expect(writes).toContain("Review complete: 2 minor issues");

    const afterInbox = h.service.getAgentMessages({ targetId: "coord-typing" });
    expect(afterInbox.queuedMessageCount).toBe(0);
    expect(afterInbox.messages).toHaveLength(1);
    expect(afterInbox.messages[0]!.status).toBe("delivered");
    expect(afterInbox.messages[0]!.deliveryMethod).toBe("queued");
    expect(afterInbox.messages[0]!.deliveredAt).toBeTruthy();
  });

  it("defers reply when user submits their prompt and flushes only after the user's turn finishes", async () => {
    const h = makeHarness({ userTypingGraceMs: 80 });
    cleanups.push(h.cleanup);

    h.ptyManager.registerExisting("coord-turn", 6802);
    h.service.registerUiTerminal({
      id: "coord-turn",
      kind: "claude",
      workspacePath: h.workspaces[0]!.path,
      cwd: h.workspaces[0]!.path,
    });
    h.activityTracker.handleEvent({
      eventType: "stop",
      pid: 6802,
      cwd: h.workspaces[0]!.path,
    });

    const worker = await h.service.launchAgent({
      agent: "claude",
      prompt: "Check tests",
      workspace: h.workspaces[0]!.path,
      fromAgentId: "coord-turn",
    });

    // User types a question, worker replies while typing, user presses Enter & agent starts Working
    h.service.recordUserTerminalInput("coord-turn", "Explain auth.ts");
    const reply = await h.service.replyToSender({
      callerAgentId: worker.id,
      message: "Tests passed",
    });
    expect(reply.delivered).toBe("queued");

    h.service.recordUserTerminalInput("coord-turn", "\r");
    h.activityTracker.handleEvent({
      eventType: "user_prompt",
      pid: 6802,
      cwd: h.workspaces[0]!.path,
    });

    // Grace window passes while agent is Working -> still must NOT flush into a busy agent
    await new Promise((r) => setTimeout(r, 120));
    expect(h.ptyManager.getWrites("coord-turn")).toEqual([]);

    // Agent finishes user's turn -> stop event flushes the queued reply cleanly
    h.activityTracker.handleEvent({
      eventType: "stop",
      pid: 6802,
      cwd: h.workspaces[0]!.path,
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(h.ptyManager.getWrites("coord-turn").join("")).toContain("Tests passed");
  });

  it("records verbatim inbox messages with status transitions, honors limit/pendingOnly, caps at 50, and refuses non-agent tabs", async () => {
    const h = makeHarness();
    cleanups.push(h.cleanup);

    h.ptyManager.registerExisting("shell-inbox", 6901);
    h.service.registerUiTerminal({
      id: "shell-inbox",
      kind: "shell",
      workspacePath: h.workspaces[0]!.path,
      cwd: h.workspaces[0]!.path,
    });
    expect(() => h.service.getAgentMessages({ targetId: "shell-inbox" })).toThrow(/not an agent session/);

    h.ptyManager.registerExisting("agent-inbox", 6902);
    h.service.registerUiTerminal({
      id: "agent-inbox",
      kind: "claude",
      workspacePath: h.workspaces[0]!.path,
      cwd: h.workspaces[0]!.path,
    });

    // Send 55 messages (with stop between turns) -> ring buffer retains most recent 50
    for (let i = 1; i <= 55; i++) {
      await h.service.sendAgentMessage({
        targetId: "agent-inbox",
        message: `msg-${i}`,
      });
      h.activityTracker.handleEvent({
        eventType: "stop",
        pid: 6902,
        cwd: h.workspaces[0]!.path,
      });
    }

    const all = h.service.getAgentMessages({ targetId: "agent-inbox" });
    expect(all.messages).toHaveLength(50);
    expect(all.messages[0]!.text).toBe("msg-6");
    expect(all.messages[49]!.text).toBe("msg-55");
    expect(all.messages[49]!.status).toBe("delivered");
    expect(all.messages[49]!.deliveryMethod).toBe("immediate");

    const limited = h.service.getAgentMessages({ targetId: "agent-inbox", limit: 3 });
    expect(limited.messages.map((m) => m.text)).toEqual(["msg-53", "msg-54", "msg-55"]);

    const pending = h.service.getAgentMessages({ targetId: "agent-inbox", pendingOnly: true });
    expect(pending.messages).toHaveLength(0);
  });

  it("scales pre-Enter delay for non-raw bracketed pastes so large messages settle before CR", async () => {
    const h = makeHarness({ submitDelayMs: 10 });
    cleanups.push(h.cleanup);

    h.ptyManager.registerExisting("agent-paste", 6950);
    h.service.registerUiTerminal({
      id: "agent-paste",
      kind: "claude",
      workspacePath: h.workspaces[0]!.path,
      cwd: h.workspaces[0]!.path,
    });

    const multiLineBig = `Header\n${"x".repeat(4000)}`;
    const t0 = Date.now();
    await h.service.sendAgentMessage({
      targetId: "agent-paste",
      message: multiLineBig,
    });
    const elapsed = Date.now() - t0;

    // Bracketed paste min delay (120ms) + ceil(~4020/64) (~63ms) ≈ 183ms
    expect(elapsed).toBeGreaterThanOrEqual(140);
    const writes = h.ptyManager.getWrites("agent-paste");
    expect(writes[0]).toContain("\x1b[200~");
    expect(writes[0]).toContain("\x1b[201~");
    expect(writes[1]).toBe("\r");
  });

  it("emits live agentInboxChanged events and supports manual deliver now and dismiss actions", async () => {
    const events: Array<import("../../shared/ipc-types").AgentInboxState> = [];
    const h = makeHarness({
      userTypingGraceMs: 5_000,
      onAgentInboxChanged: (state) => events.push(state),
    });
    cleanups.push(h.cleanup);

    h.ptyManager.registerExisting("coord-banner", 6980);
    h.service.registerUiTerminal({
      id: "coord-banner",
      kind: "claude",
      workspacePath: h.workspaces[0]!.path,
      cwd: h.workspaces[0]!.path,
    });
    h.activityTracker.handleEvent({
      eventType: "stop",
      pid: 6980,
      cwd: h.workspaces[0]!.path,
    });

    const worker = await h.service.launchAgent({
      agent: "codex",
      prompt: "Audit",
      workspace: h.workspaces[0]!.path,
      fromAgentId: "coord-banner",
    });

    // User is actively typing -> two replies queue and push live inbox states
    h.service.recordUserTerminalInput("coord-banner", "Half typed question");
    await h.service.replyToSender({ callerAgentId: worker.id, message: "First finding" });
    await h.service.replyToSender({ callerAgentId: worker.id, message: "Second finding" });

    const snap = h.service.getPendingInboxState("coord-banner");
    expect(snap.pendingCount).toBe(2);
    expect(snap.userTyping).toBe(true);
    expect(snap.reason).toBe("typing");
    expect(snap.messages.map((m) => m.text)).toEqual(["First finding", "Second finding"]);
    expect(events[events.length - 1]!.pendingCount).toBe(2);

    // Dismiss the first message -> removed from queue, kept in inbox history as "dismissed"
    const firstId = snap.messages[0]!.id;
    const dismissed = h.service.dismissPendingMessages("coord-banner", firstId);
    expect(dismissed.dismissedCount).toBe(1);
    expect(h.service.getPendingInboxState("coord-banner").pendingCount).toBe(1);
    expect(h.ptyManager.getWrites("coord-banner")).toEqual([]);

    const historyAfterDismiss = h.service.getAgentMessages({ targetId: "coord-banner" });
    expect(historyAfterDismiss.messages.find((m) => m.id === firstId)?.status).toBe("dismissed");
    const pendingOnly = h.service.getAgentMessages({ targetId: "coord-banner", pendingOnly: true });
    expect(pendingOnly.messages).toHaveLength(1);
    expect(pendingOnly.messages[0]!.text).toBe("Second finding");

    // Deliver remaining message immediately via "Deliver now" (even while draft is dirty)
    const delivered = await h.service.deliverPendingMessagesNow("coord-banner");
    expect(delivered.deliveredCount).toBe(1);
    expect(h.service.getPendingInboxState("coord-banner").pendingCount).toBe(0);
    expect(events[events.length - 1]!.pendingCount).toBe(0);
    expect(h.ptyManager.getWrites("coord-banner").join("")).toContain("Second finding");
    expect(h.ptyManager.getWrites("coord-banner").join("")).not.toContain("First finding");

    const finalInbox = h.service.getAgentMessages({ targetId: "coord-banner" });
    expect(finalInbox.messages[1]!.status).toBe("delivered");
    expect(finalInbox.messages[1]!.deliveryMethod).toBe("manual");
  });

  it("wakes idle waiters when all queued messages are dismissed and clears banner on exit", async () => {
    const events: Array<import("../../shared/ipc-types").AgentInboxState> = [];
    const h = makeHarness({
      userTypingGraceMs: 5_000,
      onAgentInboxChanged: (state) => events.push(state),
    });
    cleanups.push(h.cleanup);

    h.ptyManager.registerExisting("coord-dismiss", 6985);
    h.service.registerUiTerminal({
      id: "coord-dismiss",
      kind: "claude",
      workspacePath: h.workspaces[0]!.path,
      cwd: h.workspaces[0]!.path,
    });
    h.activityTracker.handleEvent({
      eventType: "stop",
      pid: 6985,
      cwd: h.workspaces[0]!.path,
    });

    // Queue a message while user is typing
    h.service.recordUserTerminalInput("coord-dismiss", "typing...");
    await h.service.sendAgentMessage({ targetId: "coord-dismiss", message: "Stale update" });

    // A waiter waiting for idle cannot resolve while queue is non-empty
    let waitResolved = false;
    const waitPromise = h.service.waitAgent({ targetId: "coord-dismiss", sliceMs: 2_000 }).then((r) => {
      waitResolved = true;
      return r;
    });
    await new Promise((r) => setTimeout(r, 15));
    expect(waitResolved).toBe(false);

    // Dismissing all queued messages wakes the idle waiter cleanly
    expect(h.service.dismissPendingMessages("coord-dismiss").dismissedCount).toBe(1);
    const waitRes = await waitPromise;
    expect(waitRes.status).toBe("idle");

    // Re-queue and exit -> banner clears via empty push
    await h.service.sendAgentMessage({ targetId: "coord-dismiss", message: "Before exit" });
    expect(events[events.length - 1]!.pendingCount).toBe(1);
    h.ptyManager.exit("coord-dismiss");
    h.service.handleTerminalExit("coord-dismiss", 0);
    expect(events[events.length - 1]!.pendingCount).toBe(0);
  });

  it("queues enter=false messages when busy/typing, preserves held replies on sender close, keeps pending items past 50-entry trim, and marks failed PTY writes honestly", async () => {
    const events: Array<import("../../shared/ipc-types").AgentInboxState> = [];
    const h = makeHarness({
      submitDelayMs: 30,
      userTypingGraceMs: 5_000,
      onAgentInboxChanged: (state) => events.push(state),
    });
    cleanups.push(h.cleanup);

    // 1. MAJOR 1: enter: false still queues when working or typing, and delivers without \r on flush
    h.ptyManager.registerExisting("claude-noenter", 7101);
    h.service.registerUiTerminal({
      id: "claude-noenter",
      kind: "claude",
      workspacePath: h.workspaces[0]!.path,
      cwd: h.workspaces[0]!.path,
    });
    h.activityTracker.handleEvent({
      eventType: "user_prompt",
      pid: 7101,
      cwd: h.workspaces[0]!.path,
    });
    const noEnterRes = await h.service.sendAgentMessage({
      targetId: "claude-noenter",
      message: "draft snippet",
      enter: false,
    });
    expect(noEnterRes.delivered).toBe("queued");
    expect(h.ptyManager.getWrites("claude-noenter")).toEqual([]);
    h.activityTracker.handleEvent({
      eventType: "stop",
      pid: 7101,
      cwd: h.workspaces[0]!.path,
    });
    await new Promise((r) => setTimeout(r, 40));
    expect(h.ptyManager.getWrites("claude-noenter")).toEqual(["draft snippet"]);

    // 2. MAJOR 6: closing a sender tab preserves its already-accepted held reply for the parent
    h.ptyManager.registerExisting("parent-close", 7102);
    h.service.registerUiTerminal({
      id: "parent-close",
      kind: "claude",
      workspacePath: h.workspaces[0]!.path,
      cwd: h.workspaces[0]!.path,
    });
    const worker = await h.service.launchAgent({
      agent: "codex",
      prompt: "Quick check",
      workspace: h.workspaces[0]!.path,
      fromAgentId: "parent-close",
    });
    await h.service.waitAgent({
      targetId: worker.id,
      callerAgentId: "parent-close",
      sliceMs: 50,
    });
    const heldReply = await h.service.replyToSender({
      callerAgentId: worker.id,
      message: "Survives sender tab close",
    });
    expect(heldReply.delivered).toBe("held");
    // Sender tab is explicitly closed before parent resumes wait
    h.ptyManager.exit(worker.id);
    h.service.handleTerminalClosed(worker.id);
    const nextWait = await h.service.waitAgent({
      targetId: worker.id,
      callerAgentId: "parent-close",
      sliceMs: 1_000,
    });
    expect(nextWait.status).toBe("message");
    expect(nextWait.message?.text).toBe("Survives sender tab close");

    // 3. MINOR 1: >50 messages do not evict active queued pending entries
    h.ptyManager.registerExisting("claude-many", 7103);
    h.service.registerUiTerminal({
      id: "claude-many",
      kind: "claude",
      workspacePath: h.workspaces[0]!.path,
      cwd: h.workspaces[0]!.path,
    });
    h.activityTracker.handleEvent({
      eventType: "user_prompt",
      pid: 7103,
      cwd: h.workspaces[0]!.path,
    });
    for (let i = 1; i <= 55; i++) {
      await h.service.sendAgentMessage({ targetId: "claude-many", message: `queued-${i}` });
    }
    const pending55 = h.service.getAgentMessages({
      targetId: "claude-many",
      pendingOnly: true,
      limit: 100,
    });
    expect(pending55.messages).toHaveLength(55);
    expect(pending55.messages[0]!.text).toBe("queued-1");
    expect(pending55.messages[54]!.text).toBe("queued-55");

    // 4. MAJOR 5: PTY exit between paste and Enter marks inbox entry "failed" (not "delivered")
    h.ptyManager.registerExisting("claude-die", 7104);
    h.service.registerUiTerminal({
      id: "claude-die",
      kind: "claude",
      workspacePath: h.workspaces[0]!.path,
      cwd: h.workspaces[0]!.path,
    });
    h.activityTracker.handleEvent({
      eventType: "user_prompt",
      pid: 7104,
      cwd: h.workspaces[0]!.path,
    });
    await h.service.sendAgentMessage({ targetId: "claude-die", message: "Will fail mid-write" });
    const deliverPromise = h.service.deliverPendingMessagesNow("claude-die");
    // Kill PTY during the 30ms pre-Enter delay (after payload write, before \r)
    await new Promise((r) => setTimeout(r, 5));
    h.ptyManager.exit("claude-die");
    const deliverRes = await deliverPromise;
    expect(deliverRes.deliveredCount).toBe(0);
    const dieInbox = h.service.getAgentMessages({ targetId: "claude-die" });
    expect(dieInbox.messages[0]!.status).toBe("failed");

    // 5. MINOR 2: monotonic version increments on every inbox push
    const manyEvents = events.filter((e) => e.terminalId === "claude-many");
    expect(manyEvents.length).toBeGreaterThanOrEqual(55);
    for (let i = 1; i < manyEvents.length; i++) {
      expect(manyEvents[i]!.version).toBeGreaterThan(manyEvents[i - 1]!.version);
    }
  });

  it("buffers human typing during paste-to-Enter delay, drains mixed enter batches at turn boundaries, retries missed flush wakeups, caps held+queued pending, and marks exit failures cleanly", async () => {
    const h = makeHarness({ submitDelayMs: 40, userTypingGraceMs: 5_000 });
    cleanups.push(h.cleanup);

    // 1. MAJOR 2: human typing during an active agent paste→Enter delay lands AFTER \r (never mixed into paste)
    h.ptyManager.registerExisting("claude-midpaste", 7201);
    h.service.registerUiTerminal({
      id: "claude-midpaste",
      kind: "claude",
      workspacePath: h.workspaces[0]!.path,
      cwd: h.workspaces[0]!.path,
    });
    const send1 = h.service.sendAgentMessage({
      targetId: "claude-midpaste",
      message: "agent msg",
    });
    // User types during the 40ms pre-Enter delay
    await new Promise((r) => setTimeout(r, 10));
    h.service.handleHumanTerminalInput("claude-midpaste", "human draft");
    // Second send while user is typing must queue
    const send2 = h.service.sendAgentMessage({
      targetId: "claude-midpaste",
      message: "later msg",
    });
    const [r1, r2] = await Promise.all([send1, send2]);
    expect(r1.delivered).toBe("immediate");
    expect(r2.delivered).toBe("queued");
    // Exact write order MUST be [agent payload, "\r", human draft] — never [agent payload, human draft, "\r"]
    expect(h.ptyManager.getWrites("claude-midpaste")).toEqual([
      "agent msg",
      "\r",
      "human draft",
    ]);

    // 2. MAJOR 5: mixed [enter: true, enter: false] queue drains only the first turn batch on stop
    h.ptyManager.registerExisting("claude-mixed", 7202);
    h.service.registerUiTerminal({
      id: "claude-mixed",
      kind: "claude",
      workspacePath: h.workspaces[0]!.path,
      cwd: h.workspaces[0]!.path,
    });
    h.activityTracker.handleEvent({ eventType: "user_prompt", pid: 7202, cwd: h.workspaces[0]!.path });
    await h.service.sendAgentMessage({ targetId: "claude-mixed", message: "turn A", enter: true });
    await h.service.sendAgentMessage({ targetId: "claude-mixed", message: "draft B", enter: false });
    h.activityTracker.handleEvent({ eventType: "stop", pid: 7202, cwd: h.workspaces[0]!.path });
    await new Promise((r) => setTimeout(r, 80));
    // Only "turn A" + "\r" was written; "draft B" waits for the next turn boundary!
    expect(h.ptyManager.getWrites("claude-mixed")).toEqual(["turn A", "\r"]);
    expect(h.service.getPendingInboxState("claude-mixed").pendingCount).toBe(1);
    h.activityTracker.handleEvent({ eventType: "stop", pid: 7202, cwd: h.workspaces[0]!.path });
    await new Promise((r) => setTimeout(r, 40));
    expect(h.ptyManager.getWrites("claude-mixed")).toEqual(["turn A", "\r", "draft B"]);

    // 3. MAJOR 4: fast stop arriving while an in-flight flush is still sleeping retries queued work in finally
    h.ptyManager.registerExisting("claude-wakeup", 7203);
    h.service.registerUiTerminal({
      id: "claude-wakeup",
      kind: "claude",
      workspacePath: h.workspaces[0]!.path,
      cwd: h.workspaces[0]!.path,
    });
    h.activityTracker.handleEvent({ eventType: "user_prompt", pid: 7203, cwd: h.workspaces[0]!.path });
    await h.service.sendAgentMessage({ targetId: "claude-wakeup", message: "batch 1" });
    // Trigger flush #1 (now inside 40ms paste→Enter delay with flushingTerminals set)
    h.activityTracker.handleEvent({ eventType: "stop", pid: 7203, cwd: h.workspaces[0]!.path });
    await new Promise((r) => setTimeout(r, 5));
    // Queue batch 2 while flush #1 is still in flight, then emit fast stop BEFORE flush #1 finishes
    const q2 = await h.service.sendAgentMessage({ targetId: "claude-wakeup", message: "batch 2" });
    expect(q2.delivered).toBe("queued");
    h.activityTracker.handleEvent({ eventType: "stop", pid: 7203, cwd: h.workspaces[0]!.path });
    // Once flush #1 completes, finally MUST automatically drain batch 2 without stranding it!
    await new Promise((r) => setTimeout(r, 150));
    expect(h.ptyManager.getWrites("claude-wakeup").join("")).toContain("batch 1");
    expect(h.ptyManager.getWrites("claude-wakeup").join("")).toContain("batch 2");
    expect(h.service.getPendingInboxState("claude-wakeup").pendingCount).toBe(0);

    // 4. MINOR 2: held + queued share the 100-message pending cap (101st fails with 429 queue_full)
    h.ptyManager.registerExisting("parent-cap", 7204);
    h.service.registerUiTerminal({
      id: "parent-cap",
      kind: "claude",
      workspacePath: h.workspaces[0]!.path,
      cwd: h.workspaces[0]!.path,
    });
    const capWorker = await h.service.launchAgent({
      agent: "codex",
      prompt: "Burst",
      workspace: h.workspaces[0]!.path,
      fromAgentId: "parent-cap",
    });
    await h.service.waitAgent({ targetId: capWorker.id, callerAgentId: "parent-cap", sliceMs: 50 });
    for (let i = 0; i < 100; i++) {
      const r = await h.service.replyToSender({ callerAgentId: capWorker.id, message: `h-${i}` });
      expect(r.delivered).toBe("held");
    }
    await expect(
      h.service.replyToSender({ callerAgentId: capWorker.id, message: "h-overflow" }),
    ).rejects.toMatchObject({ status: 429, code: "queue_full" });

    // 5. MINOR 3: recipient exit marks undelivered messages "failed", NOT "dismissed"
    h.ptyManager.registerExisting("claude-exit-fail", 7205);
    h.service.registerUiTerminal({
      id: "claude-exit-fail",
      kind: "claude",
      workspacePath: h.workspaces[0]!.path,
      cwd: h.workspaces[0]!.path,
    });
    h.activityTracker.handleEvent({ eventType: "user_prompt", pid: 7205, cwd: h.workspaces[0]!.path });
    await h.service.sendAgentMessage({ targetId: "claude-exit-fail", message: "never delivered" });
    h.ptyManager.exit("claude-exit-fail");
    h.service.handleTerminalExit("claude-exit-fail", 0);
    const afterExit = h.service.getAgentMessages({ targetId: "claude-exit-fail" });
    expect(afterExit.messages[0]!.status).toBe("failed");

    // 6. [enter: false, enter: true] auto-flush does not strand the subsequent enter: true item
    h.ptyManager.registerExisting("claude-ft", 7206);
    h.service.registerUiTerminal({
      id: "claude-ft",
      kind: "claude",
      workspacePath: h.workspaces[0]!.path,
      cwd: h.workspaces[0]!.path,
    });
    h.activityTracker.handleEvent({ eventType: "user_prompt", pid: 7206, cwd: h.workspaces[0]!.path });
    await h.service.sendAgentMessage({ targetId: "claude-ft", message: "prefix ", enter: false });
    await h.service.sendAgentMessage({ targetId: "claude-ft", message: "suffix", enter: true });
    h.activityTracker.handleEvent({ eventType: "stop", pid: 7206, cwd: h.workspaces[0]!.path });
    await new Promise((r) => setTimeout(r, 120));
    expect(h.ptyManager.getWrites("claude-ft")).toEqual(["prefix ", "suffix", "\r"]);
    expect(h.service.getPendingInboxState("claude-ft").pendingCount).toBe(0);

    // 7. Buffered human draft survives the agent's own user_prompt hook, and Ctrl-C aborts pending Enter
    h.activityTracker.handleEvent({ eventType: "user_prompt", pid: 7201, cwd: h.workspaces[0]!.path });
    // Even after user_prompt fired for "agent msg", "human draft" is STILL protected as actively typing!
    expect(h.service.getAgentMessages({ targetId: "claude-midpaste" }).userTyping).toBe(true);

    h.ptyManager.registerExisting("claude-ctrlc", 7207);
    h.service.registerUiTerminal({
      id: "claude-ctrlc",
      kind: "claude",
      workspacePath: h.workspaces[0]!.path,
      cwd: h.workspaces[0]!.path,
    });
    const abortedSend = h.service.sendAgentMessage({
      targetId: "claude-ctrlc",
      message: "cancel me",
    });
    await new Promise((r) => setTimeout(r, 10));
    h.service.handleHumanTerminalInput("claude-ctrlc", "oops");
    h.service.handleHumanTerminalInput("claude-ctrlc", "\x03");
    await expect(abortedSend).rejects.toMatchObject({ code: "delivery_failed" });
    // Preserves already-buffered human text + Ctrl-C in exact keystroke order without sending agent's \r
    expect(h.ptyManager.getWrites("claude-ctrlc")).toEqual(["cancel me", "oops\x03"]);
  });
});

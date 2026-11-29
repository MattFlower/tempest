import { afterEach, describe, expect, it } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  VCSType,
  WorkspaceStatus,
  type AppConfig,
  type SourceRepo,
  type TempestWorkspace,
} from "../../shared/ipc-types";
import { ControlClient, type ControlTransport } from "../../cli/client";
import { runCli } from "../../cli/run";
import { SessionActivityTracker } from "../hooks/session-activity-tracker";
import type { PtyManager } from "../pty-manager";
import { SessionManager } from "../session-manager";
import { SessionStateManager } from "../session-state-manager";
import { ControlHttpServer } from "./control-server";
import { ControlService, type ControlWorkspaceManagerLike } from "./control-service";
import { ControlExitCode } from "./types";

function setupServer() {
  const tmpDir = mkdtempSync(join(tmpdir(), "tempest-ctrl-http-"));
  const repo: SourceRepo = {
    id: "repo-1",
    name: "app",
    path: "/Users/dev/app",
    isExpanded: true,
    vcsType: VCSType.Git,
  };
  const workspaces: TempestWorkspace[] = [
    {
      id: "ws-1",
      name: "main",
      path: "/Users/dev/ws/app/main",
      repoPath: repo.path,
      status: WorkspaceStatus.Idle,
    },
  ];
  const config: AppConfig = {
    workspaceRoot: "/Users/dev/ws",
    claudePath: "/bin/echo",
    codexPath: "/bin/echo",
    piPath: "/bin/echo",
    antigravityPath: "/bin/echo",
    claudeArgs: [],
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
        path: `/Users/dev/ws/app/${name}`,
        repoPath: repo.path,
        status: WorkspaceStatus.Idle,
      };
      workspaces.push(ws);
      return { success: true, workspace: ws };
    },
  };

  const running = new Map<string, { pid: number; writes: string[]; output: string }>();
  let nextPid = 60_000;
  const ptyManager = {
    create: (params: any) => {
      running.set(params.id, { pid: nextPid++, writes: [], output: "initial output\n" });
      return { success: true };
    },
    write: (id: string, data: string) => running.get(id)?.writes.push(data),
    isRunning: (id: string) => running.has(id),
    getPid: (id: string) => running.get(id)?.pid,
    findTerminalByPid: (pid: number) => {
      for (const [id, v] of running) if (v.pid === pid) return id;
      return undefined;
    },
    getBufferedOutput: (id: string) => {
      const entry = running.get(id);
      return entry ? { data: new TextEncoder().encode(entry.output), seq: 1 } : null;
    },
  };

  const sessionManager = new SessionManager(
    config,
    null,
    async () => ({
      k1: "1",
      k2: "2",
      k3: "3",
      k4: "4",
      k5: "5",
      k6: "6",
      k7: "7",
      k8: "8",
      k9: "9",
    }),
    { injectionRoot: join(tmpDir, "zz-agy"), settingsDir: tmpDir },
  );
  const activityTracker = new SessionActivityTracker();
  const service = new ControlService({
    workspaceManager,
    sessionManager,
    ptyManager: ptyManager as unknown as PtyManager,
    sessionStateManager: new SessionStateManager(tmpDir),
    activityTracker,
    scrollbackCache: new Map(),
    getMcpConnection: () => null,
    openTerminalTab: () => {},
    submitDelayMs: 0,
  });

  const server = new ControlHttpServer(service, {
    stateDir: tmpDir,
    socketPath: join(tmpDir, "ctrl.sock"),
    token: "test-secret-token",
  });

  const inProcessTransport: ControlTransport = async (path, init) => {
    const res = await server.handleRequest(
      new Request(`http://localhost${path}`, {
        method: init.method,
        headers: init.headers,
        body: init.body,
      }),
    );
    return { status: res.status, json: () => res.json() };
  };

  return {
    tmpDir,
    workspaces,
    running,
    activityTracker,
    service,
    server,
    makeClient: (caller: { agentId?: string; workspacePath?: string; cwd?: string } = {}) =>
      new ControlClient({
        token: "test-secret-token",
        transport: inProcessTransport,
        caller: {
          agentId: caller.agentId,
          workspacePath: caller.workspacePath ?? workspaces[0]!.path,
          cwd: caller.cwd ?? workspaces[0]!.path,
        },
      }),
    cleanup: () => {
      server.stop();
      service.dispose();
      rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

async function execCli(
  argv: string[],
  client: ControlClient,
  stdinText = "",
): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  const code = await runCli(argv, {
    client,
    waitSliceMs: 120,
    io: {
      stdout: (t) => { stdout += t; },
      stderr: (t) => { stderr += t; },
      readStdin: async () => stdinText,
    },
  });
  return { code, stdout, stderr };
}

describe("ControlHttpServer + CLI end-to-end", () => {
  it("enforces bearer token auth on every endpoint", async () => {
    const h = setupServer();
    cleanups.push(h.cleanup);

    const noAuth = await h.server.handleRequest(new Request("http://localhost/v1/repos"));
    expect(noAuth.status).toBe(401);

    const badAuth = await h.server.handleRequest(
      new Request("http://localhost/v1/repos", {
        headers: { Authorization: "Bearer wrong" },
      }),
    );
    expect(badAuth.status).toBe(401);

    const okAuth = await h.server.handleRequest(
      new Request("http://localhost/v1/repos", {
        headers: { Authorization: "Bearer test-secret-token" },
      }),
    );
    expect(okAuth.status).toBe(200);
  });

  it("runs launch -> wait -> read -> send -> reply -> whoami through the CLI with --json", async () => {
    const h = setupServer();
    cleanups.push(h.cleanup);

    // Register a Claude coordinator tab
    h.running.set("claude-1", { pid: 55_001, writes: [], output: "claude prompt\n" });
    h.service.registerUiTerminal({
      id: "claude-1",
      kind: "claude",
      workspacePath: h.workspaces[0]!.path,
      cwd: h.workspaces[0]!.path,
    });
    const claudeClient = h.makeClient({ agentId: "claude-1" });

    // Launch Codex from Claude
    const launch = await execCli(
      ["agent", "launch", "codex", "Check tests", "--model", "gpt-5", "--effort", "high", "--json"],
      claudeClient,
    );
    expect(launch.code).toBe(0);
    const launchJson = JSON.parse(launch.stdout);
    const codexId: string = launchJson.agent.id;
    expect(launchJson.agent.parentAgentId).toBe("claude-1");
    expect(launchJson.agent.headerAttached).toBe(true);

    // Codex calls whoami
    const codexClient = h.makeClient({ agentId: codexId });
    const whoami = await execCli(["agent", "whoami", "--json"], codexClient);
    expect(whoami.code).toBe(0);
    expect(JSON.parse(whoami.stdout).parentAgentId).toBe("claude-1");

    // Claude waits; Codex completes its turn
    const waitPromise = execCli(["agent", "wait", codexId, "--timeout", "5", "--json"], claudeClient);
    const codexPid = h.running.get(codexId)!.pid;
    h.activityTracker.handleEvent({ eventType: "user_prompt", pid: codexPid, cwd: h.workspaces[0]!.path });
    h.activityTracker.handleEvent({ eventType: "stop", pid: codexPid, cwd: h.workspaces[0]!.path });

    const waited = await waitPromise;
    expect(waited.code).toBe(ControlExitCode.Idle);
    expect(JSON.parse(waited.stdout).status).toBe("idle");

    // Claude reads Codex output
    const read = await execCli(["agent", "read", codexId, "--lines", "20", "--json"], claudeClient);
    expect(read.code).toBe(0);
    expect(JSON.parse(read.stdout).lines).toEqual(["initial output"]);

    // Claude waits again while Codex replies with a question -> exit code 5!
    await execCli(["agent", "send", codexId, "Fix the bug", "--json"], claudeClient);
    const waitForReply = execCli(
      ["agent", "wait", codexId, "--timeout", "5", "--json"],
      claudeClient,
    );
    await new Promise((r) => setTimeout(r, 15));
    const reply = await execCli(
      ["agent", "reply", "Should I also update README?", "--json"],
      codexClient,
    );
    expect(reply.code).toBe(0);
    expect(JSON.parse(reply.stdout).delivered).toBe("woke_waiter");

    const replyReceived = await waitForReply;
    expect(replyReceived.code).toBe(ControlExitCode.Message);
    const msgPayload = JSON.parse(replyReceived.stdout);
    expect(msgPayload.status).toBe("message");
    expect(msgPayload.message.text).toBe("Should I also update README?");
  });

  it("returns exit code 124 on wait timeout and 4 on unsupported Pi wait", async () => {
    const h = setupServer();
    cleanups.push(h.cleanup);
    const client = h.makeClient();

    const piLaunch = await execCli(["agent", "launch", "pi", "Hi", "--json"], client);
    const piId = JSON.parse(piLaunch.stdout).agent.id;
    const piWait = await execCli(["agent", "wait", piId, "--json"], client);
    expect(piWait.code).toBe(ControlExitCode.Unsupported);

    const claudeLaunch = await execCli(["agent", "launch", "claude", "Work", "--json"], client);
    const claudeId = JSON.parse(claudeLaunch.stdout).agent.id;
    const timeoutWait = await execCli(
      ["agent", "wait", claudeId, "--timeout", "0.15", "--json"],
      client,
    );
    expect(timeoutWait.code).toBe(ControlExitCode.Timeout);
    expect(JSON.parse(timeoutWait.stdout).status).toBe("timeout");
  });

  it("binds a 0600 Unix socket + 0600 discovery file and serves real CLI requests", async () => {
    const h = setupServer();
    cleanups.push(h.cleanup);

    const info = h.server.start();
    expect(existsSync(info.socketPath)).toBe(true);
    expect(existsSync(h.server.getInfoFilePath())).toBe(true);
    expect(statSync(h.server.getInfoFilePath()).mode & 0o777).toBe(0o600);
    expect(statSync(info.socketPath).mode & 0o777).toBe(0o600);

    let stdout = "";
    let stderr = "";
    const code = await runCli(["repo", "list", "--json"], {
      env: { TEMPEST_CONTROL_INFO: h.server.getInfoFilePath() },
      cwd: h.workspaces[0]!.path,
      io: {
        stdout: (t) => { stdout += t; },
        stderr: (t) => { stderr += t; },
        readStdin: async () => "",
      },
    });
    expect(stderr).toBe("");
    expect(code).toBe(0);
    expect(JSON.parse(stdout).repos[0].name).toBe("app");

    h.server.stop();
    expect(existsSync(info.socketPath)).toBe(false);
    expect(existsSync(h.server.getInfoFilePath())).toBe(false);
  });

  it("refuses symlinked socket directories, prunes stale discovery files, and falls back from stale TEMPEST_CONTROL_INFO", async () => {
    const h = setupServer();
    cleanups.push(h.cleanup);

    // 1. Symlinked socket directory must fail closed.
    const realTarget = join(h.tmpDir, "real-dir");
    const linkDir = join(h.tmpDir, "link-dir");
    mkdirSync(realTarget, { mode: 0o700 });
    symlinkSync(realTarget, linkDir);
    const badServer = new ControlHttpServer(h.service, {
      stateDir: h.tmpDir,
      socketPath: join(linkDir, "ctrl.sock"),
      token: "tok",
    });
    expect(() => badServer.start()).toThrow(/non-directory\/symlink/);

    // 2. Stale control-<dead-pid>.json is pruned on startup.
    const stalePidFile = join(h.tmpDir, "control-999999.json");
    writeFileSync(
      stalePidFile,
      JSON.stringify({ socketPath: join(h.tmpDir, "dead.sock"), token: "dead", pid: 999999 }),
    );
    const looseDir = join(h.tmpDir, "loose-sock-dir");
    mkdirSync(looseDir, { mode: 0o755 });
    chmodSync(looseDir, 0o755);
    const tightServer = new ControlHttpServer(h.service, {
      stateDir: h.tmpDir,
      socketPath: join(looseDir, "ctrl.sock"),
      token: "live-token",
    });
    cleanups.push(() => tightServer.stop());
    tightServer.start();
    expect(existsSync(stalePidFile)).toBe(false);
    expect(statSync(looseDir).mode & 0o777).toBe(0o700);

    // 3. Stale explicit TEMPEST_CONTROL_INFO falls back to live control.json on connect failure.
    const deadExplicit = join(h.tmpDir, "stale-explicit.json");
    writeFileSync(
      deadExplicit,
      JSON.stringify({
        socketPath: join(h.tmpDir, "nonexistent.sock"),
        token: "wrong-token",
        pid: 999998,
      }),
    );
    let stdout = "";
    let stderr = "";
    const code = await runCli(["repo", "list", "--json"], {
      env: {
        TEMPEST_CONTROL_INFO: deadExplicit,
        TEMPEST_CONFIG_DIR: h.tmpDir,
      },
      cwd: h.workspaces[0]!.path,
      io: {
        stdout: (t) => { stdout += t; },
        stderr: (t) => { stderr += t; },
        readStdin: async () => "",
      },
    });
    expect(stderr).toBe("");
    expect(code).toBe(0);
    expect(JSON.parse(stdout).repos[0].name).toBe("app");
  });

  it("handles Unicode workspace paths in headers and returns 400 for invalid URL encoding", async () => {
    const h = setupServer();
    cleanups.push(h.cleanup);

    const unicodePath = "/Users/dev/ws/app/café-日本語";
    h.workspaces.push({
      id: "ws-unicode",
      name: "café-日本語",
      path: unicodePath,
      repoPath: "/Users/dev/app",
      status: WorkspaceStatus.Idle,
    });

    const unicodeClient = h.makeClient({
      workspacePath: unicodePath,
      cwd: unicodePath,
    });
    const whoami = await execCli(["agent", "whoami", "--json"], unicodeClient);
    expect(whoami.code).toBe(0);
    expect(JSON.parse(whoami.stdout).workspaceName).toBe("café-日本語");

    const badEncoded = await h.server.handleRequest(
      new Request("http://localhost/v1/agents/%ZZ/read", {
        headers: { Authorization: "Bearer test-secret-token" },
      }),
    );
    expect(badEncoded.status).toBe(400);
  });

  it("rejects oversized chunked request bodies mid-stream with 413 without buffering the full stream", async () => {
    const h = setupServer();
    cleanups.push(h.cleanup);

    let pulledChunks = 0;
    const chunk = new Uint8Array(1024 * 1024); // 1 MiB
    chunk.fill(65); // 'A'

    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulledChunks++;
        if (pulledChunks > 20) {
          controller.close();
          return;
        }
        controller.enqueue(chunk);
      },
    });

    const res = await h.server.handleRequest(
      new Request("http://localhost/v1/agents/launch", {
        method: "POST",
        headers: {
          Authorization: "Bearer test-secret-token",
          "Content-Type": "application/json",
        },
        body: stream,
      }),
    );

    expect(res.status).toBe(413);
    const json = await res.json();
    expect(json.code).toBe("payload_too_large");
    // Stopped as soon as 4 MiB was exceeded (5th 1 MiB chunk), far below all 20 chunks.
    expect(pulledChunks).toBeLessThanOrEqual(6);
  });

  it("serves GET /v1/agents/inbox and GET /v1/agents/:id/messages via CLI `agent inbox`", async () => {
    const h = setupServer();
    cleanups.push(h.cleanup);

    h.running.set("claude-inbox", { pid: 4401, writes: [], output: "" });
    h.service.registerUiTerminal({
      id: "claude-inbox",
      kind: "claude",
      workspacePath: h.workspaces[0]!.path,
      cwd: h.workspaces[0]!.path,
    });
    h.running.set("shell-tab", { pid: 4402, writes: [], output: "" });
    h.service.registerUiTerminal({
      id: "shell-tab",
      kind: "shell",
      workspacePath: h.workspaces[0]!.path,
      cwd: h.workspaces[0]!.path,
    });

    const claudeClient = h.makeClient({ agentId: "claude-inbox" });
    const noAgentClient = h.makeClient();

    await execCli(["agent", "send", "claude-inbox", "First note", "--json"], noAgentClient);
    await execCli(["agent", "send", "claude-inbox", "Second note", "--json"], noAgentClient);

    // Self inbox via `tempest agent inbox` (no ID)
    const selfInbox = await execCli(["agent", "inbox", "--limit", "1", "--json"], claudeClient);
    expect(selfInbox.code).toBe(0);
    const selfPayload = JSON.parse(selfInbox.stdout);
    expect(selfPayload.id).toBe("claude-inbox");
    expect(selfPayload.messages).toHaveLength(1);
    expect(selfPayload.messages[0].text).toBe("Second note");

    // Explicit target inbox via `tempest agent inbox <id>`
    const targetInbox = await execCli(["agent", "inbox", "claude-inbox", "--json"], noAgentClient);
    expect(targetInbox.code).toBe(0);
    expect(JSON.parse(targetInbox.stdout).messages.map((m: any) => m.text)).toEqual([
      "First note",
      "Second note",
    ]);

    // Without agentId and without caller context -> 400 no_caller_context
    const missingCtx = await execCli(["agent", "inbox", "--json"], noAgentClient);
    expect(missingCtx.code).toBe(1);
    expect(JSON.parse(missingCtx.stdout).code).toBe("no_caller_context");

    // Non-agent tab -> 403
    const forbidden = await execCli(["agent", "inbox", "shell-tab", "--json"], noAgentClient);
    expect(forbidden.code).toBe(1);
    expect(JSON.parse(forbidden.stdout).code).toBe("forbidden_non_agent");
  });
});

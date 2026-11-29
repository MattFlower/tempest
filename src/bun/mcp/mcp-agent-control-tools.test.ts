import { afterEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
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
import { ControlService, type ControlWorkspaceManagerLike } from "../control/control-service";
import { ControlExitCode } from "../control/types";
import {
  antigravityInjectionDir,
  buildAntigravityMcpConfigJson,
  cleanupStaleAntigravityInjectionDirs,
} from "../hooks/antigravity-hook-config";
import { buildCodexMcpServerToml } from "../hooks/codex-hook-config";
import { HookSettingsBuilder } from "../hooks/hook-settings-builder";
import { SessionActivityTracker } from "../hooks/session-activity-tracker";
import type { PtyManager } from "../pty-manager";
import { SessionManager } from "../session-manager";
import { SessionStateManager } from "../session-state-manager";
import {
  AGENT_CONTROL_MCP_TOOL_NAMES,
  isAgentControlMcpToolName,
} from "./mcp-agent-control-tools";
import { deriveMcpSessionToken, McpHttpServer } from "./mcp-http-server";

function workspaceKeyFor(workspacePath: string): string {
  return createHash("sha256").update(workspacePath).digest("hex").slice(0, 16);
}

function setupMcpControlHarness(options: { agentControlEnabled?: boolean } = {}) {
  const tmpDir = mkdtempSync(join(tmpdir(), "tempest-mcp-ctrl-"));
  const repo: SourceRepo = {
    id: "repo-1",
    name: "tempest",
    path: "/Users/dev/code/tempest",
    isExpanded: true,
    vcsType: VCSType.JJ,
  };
  const wsPath = "/Users/dev/ws/tempest/main";
  const wsKey = workspaceKeyFor(wsPath);
  const workspaces: TempestWorkspace[] = [
    {
      id: wsKey,
      name: "main",
      path: wsPath,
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
      const path = `/Users/dev/ws/tempest/${name}`;
      const ws: TempestWorkspace = {
        id: workspaceKeyFor(path),
        name,
        path,
        repoPath: repo.path,
        status: WorkspaceStatus.Idle,
      };
      workspaces.push(ws);
      return { success: true, workspace: ws };
    },
  };

  const running = new Map<string, { pid: number; command: string[]; writes: string[]; output: string }>();
  let nextPid = 70_000;
  const ptyManager = {
    create: (params: any) => {
      running.set(params.id, {
        pid: nextPid++,
        command: params.command,
        writes: [],
        output: "codex review complete\n",
      });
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
  let mcpServer!: McpHttpServer;

  const controlService = new ControlService({
    workspaceManager,
    sessionManager,
    ptyManager: ptyManager as unknown as PtyManager,
    sessionStateManager: new SessionStateManager(tmpDir),
    activityTracker,
    scrollbackCache: new Map(),
    getMcpConnection: () =>
      mcpServer.getPort() > 0 && mcpServer.getToken()
        ? { port: mcpServer.getPort(), token: mcpServer.getToken() }
        : null,
    openTerminalTab: () => {},
    submitDelayMs: 0,
  });

  let agentControlEnabled = options.agentControlEnabled ?? true;
  mcpServer = new McpHttpServer({
    webpagePreviewsDir: join(tmpDir, "webpages"),
    mermaidDiagramsDir: join(tmpDir, "mermaid"),
    markdownPreviewsDir: join(tmpDir, "markdown"),
    controlService,
    resolveWorkspacePath: (key) => workspaces.find((w) => w.id === key)?.path,
    isToolEnabled: (name) => (isAgentControlMcpToolName(name) ? agentControlEnabled : true),
  });
  mcpServer.start();

  const baseUrl = `http://127.0.0.1:${mcpServer.getPort()}`;
  const masterToken = mcpServer.getToken();

  async function rpcCall(
    workspaceKey: string,
    agentId: string | undefined,
    method: string,
    params: Record<string, unknown> = {},
    options: { token?: string; signal?: AbortSignal } = {},
  ): Promise<any> {
    const path = agentId ? `/mcp/${workspaceKey}/${agentId}` : `/mcp/${workspaceKey}`;
    const authToken = options.token ?? mcpServer.getSessionToken(workspaceKey, agentId);
    const res = await fetch(`${baseUrl}${path}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${authToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: options.signal,
    });
    const text = await res.text();
    let body: any;
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
    return { status: res.status, body };
  }

  return {
    tmpDir,
    wsKey,
    wsPath,
    workspaces,
    running,
    activityTracker,
    sessionManager,
    controlService,
    mcpServer,
    baseUrl,
    masterToken,
    setAgentControlEnabled: (v: boolean) => {
      agentControlEnabled = v;
    },
    rpcCall,
    cleanup: () => {
      mcpServer.stop();
      controlService.dispose();
      rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

describe("McpHttpServer agent-control tools", () => {
  it("lists all agent-control tools with server name 'tempest', includes instructions, and honors agentControl toggle", async () => {
    const h = setupMcpControlHarness();
    cleanups.push(h.cleanup);

    const init = await h.rpcCall(h.wsKey, "parent-1", "initialize");
    expect(init.status).toBe(200);
    expect(init.body.result.serverInfo.name).toBe("tempest");
    expect(init.body.result.instructions).toContain("reply_to_agent");
    expect(init.body.result.instructions).toContain("launch_agent");

    const list = await h.rpcCall(h.wsKey, "parent-1", "tools/list");
    const toolNames: string[] = list.body.result.tools.map((t: any) => t.name);
    for (const name of AGENT_CONTROL_MCP_TOOL_NAMES) {
      expect(toolNames).toContain(name);
    }
    const readTool = list.body.result.tools.find((t: any) => t.name === "read_agent_output");
    expect(readTool.annotations?.readOnlyHint).toBe(true);
    const sendTool = list.body.result.tools.find((t: any) => t.name === "send_agent_message");
    expect(sendTool.inputSchema.properties.raw).toBeUndefined();
    expect(sendTool.inputSchema.properties.now).toBeUndefined();

    // Disabling agentControl hides the tools and refuses direct tools/call
    h.setAgentControlEnabled(false);
    const listDisabled = await h.rpcCall(h.wsKey, "parent-1", "tools/list");
    const disabledNames: string[] = listDisabled.body.result.tools.map((t: any) => t.name);
    expect(disabledNames).toEqual(["show_webpage", "show_mermaid_diagram", "show_markdown"]);

    const refused = await h.rpcCall(h.wsKey, "parent-1", "tools/call", {
      name: "list_repos",
      arguments: {},
    });
    expect(refused.body.result.isError).toBe(true);
    expect(refused.body.result.content[0].text).toContain("disabled in Tempest settings");
  });

  it("enforces per-session HMAC auth, rejects spoofing/bad paths/missing auth", async () => {
    const h = setupMcpControlHarness();
    cleanups.push(h.cleanup);

    const tokenA = h.mcpServer.getSessionToken(h.wsKey, "agent-A");
    // Session A's token cannot act as agent-B or on another workspace
    const spoofAgent = await h.rpcCall(h.wsKey, "agent-B", "ping", {}, { token: tokenA });
    expect(spoofAgent.status).toBe(401);

    const spoofWs = await h.rpcCall("other-ws", "agent-A", "ping", {}, { token: tokenA });
    expect(spoofWs.status).toBe(401);

    // Master token is rejected on 3-segment per-session routes
    const masterOnPerSession = await h.rpcCall(
      h.wsKey,
      "agent-A",
      "ping",
      {},
      { token: h.masterToken },
    );
    expect(masterOnPerSession.status).toBe(401);

    // Missing Authorization header and non-Bearer scheme return 401
    const noAuth = await fetch(`${h.baseUrl}/mcp/${h.wsKey}/agent-A`, {
      method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    expect(noAuth.status).toBe(401);

    const basicAuth = await fetch(`${h.baseUrl}/mcp/${h.wsKey}/agent-A`, {
      method: "POST",
      headers: { Authorization: `Basic ${tokenA}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    expect(basicAuth.status).toBe(401);

    // 4-segment path -> 404; invalid agentId characters -> 400
    const fourSeg = await fetch(`${h.baseUrl}/mcp/${h.wsKey}/agent-A/extra`, {
      method: "POST",
      headers: { Authorization: `Bearer ${tokenA}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    expect(fourSeg.status).toBe(404);

    const badAgentId = await fetch(`${h.baseUrl}/mcp/${h.wsKey}/bad%20id!`, {
      method: "POST",
      headers: { Authorization: `Bearer ${tokenA}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    expect(badAgentId.status).toBe(400);
  });

  it("supports end-to-end launch_agent -> agent_whoami -> wait_for_agent <-> reply_to_agent -> read_agent_output", async () => {
    const h = setupMcpControlHarness();
    cleanups.push(h.cleanup);

    h.running.set("agy-parent", { pid: 65_001, command: [], writes: [], output: "" });
    h.controlService.registerUiTerminal({
      id: "agy-parent",
      kind: "antigravity",
      workspacePath: h.wsPath,
      cwd: h.wsPath,
    });
    h.running.set("shell-1", { pid: 65_002, command: [], writes: [], output: "secret" });
    h.controlService.registerUiTerminal({
      id: "shell-1",
      kind: "shell",
      workspacePath: h.wsPath,
      cwd: h.wsPath,
    });

    // Parent launches Codex via MCP (inherits workspace & parentAgentId from URL)
    const launchRes = await h.rpcCall(h.wsKey, "agy-parent", "tools/call", {
      name: "launch_agent",
      arguments: {
        agent: "codex",
        prompt: "Review this branch",
        model: "gpt-5",
      },
    });
    expect(launchRes.body.result.isError).toBeUndefined();
    const launchPayload = JSON.parse(launchRes.body.result.content[0].text);
    const codexId: string = launchPayload.agent.id;
    expect(launchPayload.agent.parentAgentId).toBe("agy-parent");
    expect(launchPayload.agent.headerAttached).toBe(true);

    // Codex's spawned command embeds its per-session agentId, tool_timeout_sec=360,
    // and its HMAC-derived session token (never the master token)
    const codexCmd = h.running.get(codexId)!.command[2]!;
    const expectedCodexToken = deriveMcpSessionToken(h.masterToken, h.wsKey, codexId);
    expect(codexCmd).toContain(`/mcp/${h.wsKey}/${codexId}`);
    expect(codexCmd).toContain("tool_timeout_sec=360");
    expect(codexCmd).toContain(expectedCodexToken);
    expect(codexCmd).not.toContain(h.masterToken);
    expect(codexCmd).toContain("reply_to_agent");

    // Child calls agent_whoami over its own HMAC-authenticated MCP URL
    const whoamiRes = await h.rpcCall(h.wsKey, codexId, "tools/call", {
      name: "agent_whoami",
      arguments: {},
    });
    const whoami = JSON.parse(whoamiRes.body.result.content[0].text);
    expect(whoami.agentId).toBe(codexId);
    expect(whoami.parentAgentId).toBe("agy-parent");

    // Parent blocks in wait_for_agent while child replies via reply_to_agent
    const waitPromise = h.rpcCall(h.wsKey, "agy-parent", "tools/call", {
      name: "wait_for_agent",
      arguments: { target_id: codexId, timeout_seconds: 5 },
    });
    await new Promise((r) => setTimeout(r, 20));

    const replyRes = await h.rpcCall(h.wsKey, codexId, "tools/call", {
      name: "reply_to_agent",
      arguments: { message: "Review complete: 0 critical bugs." },
    });
    expect(replyRes.body.result.isError).toBeUndefined();
    const replyPayload = JSON.parse(replyRes.body.result.content[0].text);
    expect(replyPayload.delivered).toBe("woke_waiter");
    expect(replyPayload.targetId).toBe("agy-parent");

    const waited = await waitPromise;
    const waitPayload = JSON.parse(waited.body.result.content[0].text);
    expect(waitPayload.status).toBe("message");
    expect(waitPayload.exitCode).toBe(ControlExitCode.Message);
    expect(waitPayload.message.fromAgentId).toBe(codexId);
    expect(waitPayload.message.text).toBe("Review complete: 0 critical bugs.");

    // Parent reads child output, creates workspace, lists workspaces & agents
    const readRes = await h.rpcCall(h.wsKey, "agy-parent", "tools/call", {
      name: "read_agent_output",
      arguments: { target_id: codexId, lines: 20 },
    });
    expect(JSON.parse(readRes.body.result.content[0].text).lines).toEqual([
      "codex review complete",
    ]);

    const createWs = await h.rpcCall(h.wsKey, "agy-parent", "tools/call", {
      name: "create_workspace",
      arguments: { name: "feat-mcp" },
    });
    expect(createWs.body.result.isError).toBeUndefined();
    expect(JSON.parse(createWs.body.result.content[0].text).workspace.name).toBe("feat-mcp");

    const listWs = await h.rpcCall(h.wsKey, "agy-parent", "tools/call", {
      name: "list_workspaces",
      arguments: { repo: "tempest" },
    });
    expect(JSON.parse(listWs.body.result.content[0].text).workspaces).toHaveLength(2);

    const listAgents = await h.rpcCall(h.wsKey, "agy-parent", "tools/call", {
      name: "list_agents",
      arguments: {},
    });
    const agentIds = JSON.parse(listAgents.body.result.content[0].text).agents.map((a: any) => a.id);
    expect(agentIds).toContain("agy-parent");
    expect(agentIds).toContain(codexId);
    expect(agentIds).not.toContain("shell-1");

    // Targeting a plain shell tab is refused with forbidden_non_agent
    const shellRead = await h.rpcCall(h.wsKey, "agy-parent", "tools/call", {
      name: "read_agent_output",
      arguments: { target_id: "shell-1" },
    });
    expect(shellRead.body.result.isError).toBe(true);
    expect(JSON.parse(shellRead.body.result.content[0].text).code).toBe("forbidden_non_agent");
  });

  it("handles workspace rename fallback via agentId, strict argument types, raw/now refusal, and wait_for edge cases", async () => {
    const h = setupMcpControlHarness();
    cleanups.push(h.cleanup);

    h.running.set("coord-1", { pid: 66_001, command: [], writes: [], output: "" });
    h.controlService.registerUiTerminal({
      id: "coord-1",
      kind: "claude",
      workspacePath: h.wsPath,
      cwd: h.wsPath,
    });

    // Simulate workspace rename: old workspaceKey no longer matches workspaces[]
    const staleKey = "0000000000000000";
    const listViaFallback = await h.rpcCall(staleKey, "coord-1", "tools/call", {
      name: "list_agents",
      arguments: {},
    });
    expect(listViaFallback.body.result.isError).toBeUndefined();
    expect(
      JSON.parse(listViaFallback.body.result.content[0].text).agents.map((a: any) => a.id),
    ).toEqual(["coord-1"]);

    // When neither workspaceKey nor agentId resolves, list_agents fails instead of leaking all workspaces
    const listNoCtx = await h.rpcCall(staleKey, undefined, "tools/call", {
      name: "list_agents",
      arguments: {},
    });
    expect(listNoCtx.body.result.isError).toBe(true);
    expect(JSON.parse(listNoCtx.body.result.content[0].text).code).toBe("workspace_required");

    // reply_to_agent without agentId -> no_caller_context; with no parent/sender -> no_reply_target
    const noCaller = await h.rpcCall(h.wsKey, undefined, "tools/call", {
      name: "reply_to_agent",
      arguments: { message: "hi" },
    });
    expect(JSON.parse(noCaller.body.result.content[0].text).code).toBe("no_caller_context");

    const noTarget = await h.rpcCall(h.wsKey, "coord-1", "tools/call", {
      name: "reply_to_agent",
      arguments: { message: "hi" },
    });
    expect(JSON.parse(noTarget.body.result.content[0].text).code).toBe("no_reply_target");

    // Wrong-typed arguments return 400 invalid_request instead of silently defaulting
    const badTimeoutType = await h.rpcCall(h.wsKey, "coord-1", "tools/call", {
      name: "wait_for_agent",
      arguments: { target_id: "coord-1", timeout_seconds: "60" },
    });
    expect(badTimeoutType.body.result.isError).toBe(true);
    expect(JSON.parse(badTimeoutType.body.result.content[0].text).code).toBe("invalid_request");

    const badTimeoutRange = await h.rpcCall(h.wsKey, "coord-1", "tools/call", {
      name: "wait_for_agent",
      arguments: { target_id: "coord-1", timeout_seconds: 301 },
    });
    expect(badTimeoutRange.body.result.isError).toBe(true);

    const badLines = await h.rpcCall(h.wsKey, "coord-1", "tools/call", {
      name: "read_agent_output",
      arguments: { target_id: "coord-1", lines: "50" },
    });
    expect(badLines.body.result.isError).toBe(true);

    // raw and now are refused on MCP send_agent_message / reply_to_agent
    const rawRefused = await h.rpcCall(h.wsKey, "coord-1", "tools/call", {
      name: "send_agent_message",
      arguments: { target_id: "coord-1", message: "y", raw: true },
    });
    expect(rawRefused.body.result.isError).toBe(true);
    expect(JSON.parse(rawRefused.body.result.content[0].text).code).toBe("unsupported_option");

    // Pi agent: wait_for="any" returns unsupported, while wait_for="message" blocks and receives reply!
    const piLaunch = await h.rpcCall(h.wsKey, "coord-1", "tools/call", {
      name: "launch_agent",
      arguments: { agent: "pi", prompt: "Analyze logs" },
    });
    const piId: string = JSON.parse(piLaunch.body.result.content[0].text).agent.id;
    // Pi header must NOT advertise reply_to_agent MCP tool (Pi has no MCP)
    expect(h.running.get(piId)!.command[2]).not.toContain("reply_to_agent");

    const piAny = await h.rpcCall(h.wsKey, "coord-1", "tools/call", {
      name: "wait_for_agent",
      arguments: { target_id: piId, wait_for: "any", timeout_seconds: 1 },
    });
    expect(JSON.parse(piAny.body.result.content[0].text).status).toBe("unsupported");

    const piMsgWait = h.rpcCall(h.wsKey, "coord-1", "tools/call", {
      name: "wait_for_agent",
      arguments: { target_id: piId, wait_for: "message", timeout_seconds: 5 },
    });
    await new Promise((r) => setTimeout(r, 20));
    await h.controlService.replyToSender({ callerAgentId: piId, message: "Pi report ready" });
    const piMsgRes = await piMsgWait;
    const piMsgPayload = JSON.parse(piMsgRes.body.result.content[0].text);
    expect(piMsgPayload.status).toBe("message");
    expect(piMsgPayload.message.text).toBe("Pi report ready");

    // Timeout returns status="timeout" cleanly
    const timeoutRes = await h.rpcCall(h.wsKey, "coord-1", "tools/call", {
      name: "wait_for_agent",
      arguments: { target_id: piId, wait_for: "message", timeout_seconds: 0.15 },
    });
    expect(JSON.parse(timeoutRes.body.result.content[0].text).status).toBe("timeout");
  });

  it("writes 0600 per-session MCP configs and cleans up per-tab artifacts on exit and startup", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "tempest-mcp-cfg-"));
    cleanups.push(() => rmSync(tmpDir, { recursive: true, force: true }));

    // Claude config file must be 0600 and use server name "tempest"
    const claudeCfgPath = await HookSettingsBuilder.writeMcpConfigFile(
      4321,
      "tok-1",
      "ws-abc",
      tmpDir,
      "agent-uuid-1",
    );
    expect(statSync(claudeCfgPath).mode & 0o777).toBe(0o600);
    const claudeCfg = JSON.parse(readFileSync(claudeCfgPath, "utf-8"));
    expect(claudeCfg.mcpServers["tempest"].url).toBe(
      "http://127.0.0.1:4321/mcp/ws-abc/agent-uuid-1",
    );

    // cleanupStaleSettingsFiles removes old mcp-*.json and preserves fresh ones
    const staleMcp = join(tmpDir, "mcp-deadbeef1234.json");
    writeFileSync(staleMcp, "{}");
    const tenDaysAgo = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
    utimesSync(staleMcp, tenDaysAgo, tenDaysAgo);
    await HookSettingsBuilder.cleanupStaleSettingsFiles(tmpDir);
    expect(existsSync(staleMcp)).toBe(false);
    expect(existsSync(claudeCfgPath)).toBe(true);

    // Codex TOML includes per-session agentId and tool_timeout_sec=360
    const codexToml = buildCodexMcpServerToml(4321, "ws-abc", "agent-uuid-2");
    expect(codexToml).toContain("http://127.0.0.1:4321/mcp/ws-abc/agent-uuid-2");
    expect(codexToml).toContain("tool_timeout_sec=360");

    // Antigravity per-tab dir + stale cleanup
    const agyJson = JSON.parse(
      buildAntigravityMcpConfigJson(4321, "tok-2", "ws-abc", "agent-uuid-3"),
    );
    expect(agyJson.mcpServers["tempest"].url).toBe(
      "http://127.0.0.1:4321/mcp/ws-abc/agent-uuid-3",
    );
    const agyDir = antigravityInjectionDir("ws-abc", tmpDir, "agent-uuid-3");
    expect(agyDir).toBe(join(tmpDir, "tempest-agy", "ws-abc", "agent-uuid-3"));

    // SessionManager tracks and cleans up per-tab Claude mcp-*.json and Antigravity injection dirs
    const sm = new SessionManager(
      { workspaceRoot: tmpDir, claudePath: "/bin/echo", antigravityPath: "/bin/echo", claudeArgs: [] },
      null,
      async () => null,
      { injectionRoot: join(tmpDir, "zz-agy"), settingsDir: tmpDir },
    );
    const claudeBuilt = await sm.buildClaudeCommand({
      workspacePath: "/Users/dev/ws/app",
      resume: false,
      withHooks: false,
      withMcp: true,
      mcpPort: 4321,
      mcpToken: "master-secret",
      terminalId: "term-claude-1",
    });
    const mcpFileMatch = claudeBuilt.command[2]!.match(/mcp-[0-9a-f]{12}\.json/);
    expect(mcpFileMatch).not.toBeNull();
    const createdClaudeMcp = join(tmpDir, mcpFileMatch![0]!);
    expect(existsSync(createdClaudeMcp)).toBe(true);
    expect(statSync(createdClaudeMcp).mode & 0o777).toBe(0o600);
    await sm.cleanupSessionArtifacts("term-claude-1");
    expect(existsSync(createdClaudeMcp)).toBe(false);

    const agyBuilt = await sm.buildAntigravityCommand({
      workspacePath: "/Users/dev/ws/app",
      withHooks: true,
      withMcp: true,
      mcpPort: 4321,
      mcpToken: "master-secret",
      terminalId: "term-agy-1",
    });
    const wsHash = workspaceKeyFor("/Users/dev/ws/app");
    const agyTabDir = join(tmpDir, "zz-agy", "tempest-agy", wsHash, "term-agy-1");
    expect(agyBuilt.command[2]).toContain(agyTabDir);
    expect(existsSync(agyTabDir)).toBe(true);
    await sm.cleanupSessionArtifacts("term-agy-1");
    expect(existsSync(agyTabDir)).toBe(false);

    // Stale Antigravity dir cleanup prunes old per-tab dirs
    const staleAgyDir = join(tmpDir, "zz-agy", "tempest-agy", wsHash, "old-tab");
    await sm.buildAntigravityCommand({
      workspacePath: "/Users/dev/ws/app",
      withHooks: true,
      withMcp: true,
      mcpPort: 4321,
      mcpToken: "master-secret",
      terminalId: "old-tab",
    });
    utimesSync(staleAgyDir, tenDaysAgo, tenDaysAgo);
    await cleanupStaleAntigravityInjectionDirs(join(tmpDir, "zz-agy"));
    expect(existsSync(staleAgyDir)).toBe(false);
  });

  it("supports get_agent_messages MCP tool (self default, explicit target_id, pending_only, limit, and error cases)", async () => {
    const h = setupMcpControlHarness();
    cleanups.push(h.cleanup);

    h.running.set("parent-1", { pid: 9001, command: [], writes: [], output: "" });
    h.controlService.registerUiTerminal({
      id: "parent-1",
      kind: "claude",
      workspacePath: h.wsPath,
      cwd: h.wsPath,
    });
    h.running.set("shell-1", { pid: 9002, command: [], writes: [], output: "" });
    h.controlService.registerUiTerminal({
      id: "shell-1",
      kind: "shell",
      workspacePath: h.wsPath,
      cwd: h.wsPath,
    });

    // Launch a worker from parent-1 and have it send two messages back while parent-1 is busy
    const launchRes = await h.rpcCall(h.wsKey, "parent-1", "tools/call", {
      name: "launch_agent",
      arguments: { agent: "claude", prompt: "Work" },
    });
    const workerId = JSON.parse(launchRes.body.result.content[0].text).agent.id;

    // Mark parent-1 Working so replies queue
    h.activityTracker.handleEvent({
      eventType: "user_prompt",
      pid: 9001,
      cwd: h.wsPath,
    });

    await h.rpcCall(h.wsKey, workerId, "tools/call", {
      name: "reply_to_agent",
      arguments: { message: "First queued reply" },
    });
    await h.rpcCall(h.wsKey, workerId, "tools/call", {
      name: "reply_to_agent",
      arguments: { message: "Second queued reply" },
    });

    // parent-1 reads its own inbox without passing target_id
    const selfPending = await h.rpcCall(h.wsKey, "parent-1", "tools/call", {
      name: "get_agent_messages",
      arguments: { pending_only: true, limit: 1 },
    });
    expect(selfPending.body.result.isError).toBeUndefined();
    const selfPayload = JSON.parse(selfPending.body.result.content[0].text);
    expect(selfPayload.id).toBe("parent-1");
    expect(selfPayload.queuedMessageCount).toBe(2);
    expect(selfPayload.messages).toHaveLength(1);
    expect(selfPayload.messages[0].text).toBe("Second queued reply");
    expect(selfPayload.messages[0].status).toBe("queued");

    // Worker can read parent-1's inbox via explicit target_id
    const explicit = await h.rpcCall(h.wsKey, workerId, "tools/call", {
      name: "get_agent_messages",
      arguments: { target_id: "parent-1" },
    });
    const explicitPayload = JSON.parse(explicit.body.result.content[0].text);
    expect(explicitPayload.messages.map((m: any) => m.text)).toEqual([
      "First queued reply",
      "Second queued reply",
    ]);

    // Missing agentId in URL without target_id returns no_caller_context
    const noCtx = await h.rpcCall(h.wsKey, undefined, "tools/call", {
      name: "get_agent_messages",
      arguments: {},
    });
    expect(noCtx.body.result.isError).toBe(true);
    expect(JSON.parse(noCtx.body.result.content[0].text).code).toBe("no_caller_context");

    // Non-agent target is refused with forbidden_non_agent
    const shellRes = await h.rpcCall(h.wsKey, "parent-1", "tools/call", {
      name: "get_agent_messages",
      arguments: { target_id: "shell-1" },
    });
    expect(shellRes.body.result.isError).toBe(true);
    expect(JSON.parse(shellRes.body.result.content[0].text).code).toBe("forbidden_non_agent");

    // Invalid limit rejected with invalid_request
    const badLimit = await h.rpcCall(h.wsKey, "parent-1", "tools/call", {
      name: "get_agent_messages",
      arguments: { limit: 0 },
    });
    expect(badLimit.body.result.isError).toBe(true);
    expect(JSON.parse(badLimit.body.result.content[0].text).code).toBe("invalid_request");

    // send_agent_message rejects enter: false over MCP so safe queueing cannot be bypassed
    const enterFalse = await h.rpcCall(h.wsKey, workerId, "tools/call", {
      name: "send_agent_message",
      arguments: { target_id: "parent-1", message: "sneaky", enter: false },
    });
    expect(enterFalse.body.result.isError).toBe(true);
    expect(JSON.parse(enterFalse.body.result.content[0].text).code).toBe("unsupported_option");
  });
});

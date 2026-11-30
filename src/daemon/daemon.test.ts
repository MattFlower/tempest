import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DaemonBackend } from "../bun/pty-daemon-client";
import { PtyManager } from "../bun/pty-manager";
import { PtyDaemon } from "./daemon";
import { daemonDir, daemonPaths, isPidAlive } from "./paths";
import { FrameDecoder, PROTOCOL_VERSION, encodeJsonFrame } from "./protocol";

// These tests run a real tempest-ptyd (as a detached child, the way the app
// starts it) against a scratch directory, with real PTYs.

const SCRIPT = resolve(import.meta.dir, "main.ts");
const BUILD = "test";

async function waitFor(check: () => boolean, what: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await Bun.sleep(15);
  }
}

function text(backend: { getBufferedOutput(id: string): { data: Uint8Array } | null }, id: string): string {
  const buffered = backend.getBufferedOutput(id);
  return buffered ? new TextDecoder().decode(buffered.data) : "";
}

const ENV = { PATH: "/usr/bin:/bin", TERM: "xterm-256color", TEMPEST_TEST_MARK: "from-app" };

describe("tempest-ptyd", () => {
  let root: string;
  let dir: string;
  let backends: DaemonBackend[];

  const backend = (overrides: Partial<ConstructorParameters<typeof DaemonBackend>[0]> = {}) => {
    const b = new DaemonBackend({
      dir,
      build: BUILD,
      scriptPath: SCRIPT,
      idleExitMs: 200,
      ...overrides,
    });
    backends.push(b);
    return b;
  };

  const daemonPid = (): number => {
    try {
      return JSON.parse(readFileSync(daemonPaths(dir, BUILD).infoPath, "utf-8")).pid;
    } catch {
      return 0;
    }
  };

  beforeEach(() => {
    // /tmp keeps the socket path inside the sun_path limit.
    root = mkdtempSync("/tmp/tptyd-");
    dir = daemonDir(root, "test");
    backends = [];
  });

  afterEach(async () => {
    const pid = daemonPid();
    for (const b of backends) {
      if (b.connected) await b.shutdownDaemon();
      b.close();
    }
    if (pid) {
      await waitFor(() => !isPidAlive(pid), "daemon exit").catch(() => {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Already gone
        }
      });
    }
    rmSync(root, { recursive: true, force: true });
  });

  test("starts on demand, relays ordered output and input, and reports pid and exit", async () => {
    const b = backend();
    expect(await b.ensureConnected(false)).toBeFalse();
    expect(await b.ensureConnected(true)).toBeTrue();

    const paths = daemonPaths(dir, BUILD);
    expect(statSync(paths.socketPath).mode & 0o777).toBe(0o600);
    expect(statSync(paths.infoPath).mode & 0o777).toBe(0o600);
    expect(statSync(dir).mode & 0o777).toBe(0o700);

    const seqs: number[] = [];
    const exits: Array<{ id: string; code: number }> = [];
    b.onOutput((_id, _data, seq) => seqs.push(seq));
    b.onExit((id, code) => exits.push({ id, code }));

    const res = await b.spawn({
      id: "t1",
      command: ["/bin/sh", "-c", 'echo "mark=$TEMPEST_TEST_MARK home=${HOME:-unset}"; read line; echo "got:$line"; exit 7'],
      cwd: root,
      env: ENV,
      cols: 80,
      rows: 24,
    });
    expect(res.success).toBeTrue();
    expect(b.getPid("t1")).toBe(res.pid!);
    expect(b.findTerminalByPid(res.pid!)).toBe("t1");
    expect(isPidAlive(res.pid!)).toBeTrue();

    // The child sees exactly the environment the app sent, not the daemon's.
    await waitFor(() => text(b, "t1").includes("mark=from-app home=unset"), "initial output");

    b.write("t1", "héllo\n");
    await waitFor(() => exits.length === 1, "exit");
    expect(text(b, "t1")).toContain("got:héllo");
    expect(exits[0]).toEqual({ id: "t1", code: 7 });
    expect(b.isRunning("t1")).toBeFalse();
    expect(b.getExitCode("t1")).toBe(7);
    expect(seqs).toEqual(seqs.map((_, i) => i + 1));

    const duplicate = await b.spawn({ id: "t2", command: ["/bin/cat"], cwd: root, env: ENV, cols: 80, rows: 24 });
    expect(duplicate.success).toBeTrue();
    const again = await b.spawn({ id: "t2", command: ["/bin/cat"], cwd: root, env: ENV, cols: 80, rows: 24 });
    expect(again.success).toBeFalse();
    expect(again.error).toContain("already exists");
    expect(again.transport).toBeFalsy();

    const badCwd = await b.spawn({ id: "t3", command: ["/bin/cat"], cwd: join(root, "nope"), env: ENV, cols: 80, rows: 24 });
    expect(badCwd.success).toBeFalse();
    expect(badCwd.error).toContain("cwd does not exist");
  });

  test("resizes and kills a terminal", async () => {
    const b = backend();
    await b.ensureConnected(true);
    await b.spawn({ id: "t1", command: ["/bin/sh"], cwd: root, env: ENV, cols: 80, rows: 24 });
    b.resize("t1", 101, 37);
    b.write("t1", "stty size\n");
    await waitFor(() => text(b, "t1").includes("37 101"), "resized dimensions");

    const pid = b.getPid("t1")!;
    let exited = false;
    b.onExit(() => {
      exited = true;
    });
    b.kill("t1");
    await waitFor(() => exited, "exit after kill");
    expect(isPidAlive(pid)).toBeFalse();
  });

  test("with the kill policy, losing the client stops every terminal and the idle daemon exits", async () => {
    const b = backend({ onDisconnect: "kill" });
    await b.ensureConnected(true);
    const res = await b.spawn({ id: "t1", command: ["/bin/cat"], cwd: root, env: ENV, cols: 80, rows: 24 });
    const pid = daemonPid();
    expect(isPidAlive(pid)).toBeTrue();

    b.close();
    await waitFor(() => !isPidAlive(res.pid!), "terminal stopped");
    await waitFor(() => !isPidAlive(pid), "daemon exit");
    const paths = daemonPaths(dir, BUILD);
    expect(existsSync(paths.socketPath)).toBeFalse();
    expect(existsSync(paths.infoPath)).toBeFalse();
    expect(existsSync(paths.lockPath)).toBeFalse();
  });

  test("with the keep policy, terminals outlive the client and a new client picks them up", async () => {
    const first = backend({ onDisconnect: "keep" });
    await first.ensureConnected(true);
    const res = await first.spawn({
      id: "t1",
      command: ["/bin/sh", "-c", 'echo before; while read line; do echo "echo:$line"; done'],
      cwd: root,
      env: ENV,
      cols: 80,
      rows: 24,
    });
    await waitFor(() => text(first, "t1").includes("before"), "output before detach");
    const seqBefore = first.getBufferedOutput("t1")!.seq;
    const pid = daemonPid();
    first.close();

    // Longer than the idle timeout: a daemon holding a terminal must not exit.
    await Bun.sleep(400);
    expect(isPidAlive(pid)).toBeTrue();
    expect(isPidAlive(res.pid!)).toBeTrue();

    const second = backend({ onDisconnect: "keep", scriptPath: null });
    const exits: string[] = [];
    second.onExit((id) => exits.push(id));
    expect(await second.ensureConnected(false)).toBeTrue();
    expect(second.runningIds()).toEqual(["t1"]);
    expect(second.getPid("t1")).toBe(res.pid!);

    expect(await second.syncAdopted("t1")).toEqual({ truncated: false, altScreen: false, cols: 80, rows: 24 });
    expect(await second.syncAdopted("t1")).toBeNull();
    expect(text(second, "t1")).toContain("before");
    // The app numbers what it forwards itself; nothing has been forwarded yet.
    expect(second.getBufferedOutput("t1")!.seq).toBe(0);

    const live: number[] = [];
    second.onOutput((_id, _data, seq) => live.push(seq));
    second.write("t1", "again\n");
    await waitFor(() => text(second, "t1").includes("echo:again"), "live output after reattach");
    expect(seqBefore).toBe(1);
    expect(live[0]).toBe(1);

    expect(await second.shutdownDaemon()).toBe(0);
    await waitFor(() => !isPidAlive(res.pid!), "terminal stopped by shutdown");
    await waitFor(() => !isPidAlive(pid), "daemon exit after shutdown");
    // A deliberate shutdown reports exits; a deliberate close() would not.
    expect(exits).toEqual(["t1"]);
  });

  test("a truncated ring is replayed with the terminal modes that left it", async () => {
    const first = backend({ onDisconnect: "keep" });
    await first.ensureConnected(true);
    await first.spawn({
      id: "t1",
      // Set bracketed paste and the alternate screen, then push them out of the ring.
      command: [
        "/bin/sh",
        "-c",
        "printf '\\033[?2004h\\033[?1049h'; head -c 1500000 /dev/zero | tr '\\0' 'x'; echo; echo END-MARK; cat",
      ],
      cwd: root,
      env: ENV,
      cols: 90,
      rows: 30,
    });
    await waitFor(() => text(first, "t1").includes("END-MARK"), "bulk output");
    first.close();

    const second = backend({ onDisconnect: "keep", scriptPath: null });
    await second.ensureConnected(false);
    expect(await second.syncAdopted("t1")).toEqual({ truncated: true, altScreen: true, cols: 90, rows: 30 });
    const replay = text(second, "t1");
    expect(replay.startsWith("\x1b[?1049h\x1b[?2004h")).toBeTrue();
    expect(replay).toContain("END-MARK");
  });

  test("shutdown also stops background children of a terminal", async () => {
    const b = backend();
    await b.ensureConnected(true);
    await b.spawn({
      id: "t1",
      command: ["/bin/sh", "-c", "trap '' HUP; (trap '' HUP; sleep 300) & echo child=$!; wait"],
      cwd: root,
      env: ENV,
      cols: 80,
      rows: 24,
    });
    await waitFor(() => /child=\d+/.test(text(b, "t1")), "child pid");
    const childPid = Number(/child=(\d+)/.exec(text(b, "t1"))![1]);
    expect(isPidAlive(childPid)).toBeTrue();

    expect(await b.shutdownDaemon()).toBe(0);
    await waitFor(() => !isPidAlive(childPid), "background child stopped");
  }, 10_000);

  test("hook events are relayed live and journaled for a client that arrives later", async () => {
    const hookScript = resolve(import.meta.dir, "../bun/hooks/tempest-hook.ts");
    const sendHook = async (socketPath: string, eventType: string, body: object) => {
      // The real hook command, exactly as an agent runs it.
      const proc = Bun.spawn([process.execPath, hookScript, eventType, socketPath], {
        stdin: new TextEncoder().encode(JSON.stringify(body)),
        stdout: "ignore",
        stderr: "ignore",
      });
      const started = performance.now();
      expect(await proc.exited).toBe(0);
      return performance.now() - started;
    };

    const first = backend({ onDisconnect: "keep" });
    await first.ensureConnected(true);
    const spawned = await first.spawn({ id: "agent", command: ["/bin/cat"], cwd: root, env: ENV, cols: 80, rows: 24 });
    const socketPath = first.hookSocketPath;
    expect(statSync(socketPath).mode & 0o777).toBe(0o600);

    const live: Array<{ event: any; replayed: boolean }> = [];
    first.onHook((payload, replayed) => live.push({ event: JSON.parse(payload), replayed }));
    await sendHook(socketPath, "user_prompt", { session_id: "s1", cwd: root });
    await waitFor(() => live.length === 1, "live hook event");
    expect(live[0]!.replayed).toBeFalse();
    expect(live[0]!.event).toMatchObject({ event_type: "user_prompt", session_id: "s1" });
    first.close();

    // App closed: the hook must still return promptly, and be kept.
    const elapsed = await sendHook(socketPath, "stop", { session_id: "s1", cwd: root });
    expect(elapsed).toBeLessThan(2000);
    await sendHook(socketPath, "notification", { session_id: "s1", cwd: root });

    const second = backend({ onDisconnect: "keep", scriptPath: null });
    // `attended` tells the returning app which events an app was there for.
    const seen: Array<{ type: string; replayed: boolean; attended: boolean }> = [];
    second.onHook((payload, replayed, attended) =>
      seen.push({ type: JSON.parse(payload).event_type, replayed, attended }),
    );
    await second.ensureConnected(false);
    expect(seen).toEqual([
      { type: "user_prompt", replayed: true, attended: true },
      { type: "stop", replayed: true, attended: false },
      { type: "notification", replayed: true, attended: false },
    ]);

    await sendHook(socketPath, "user_prompt", { session_id: "s1", cwd: root });
    await waitFor(() => seen.length === 4, "live hook after replay");
    expect(seen[3]).toEqual({ type: "user_prompt", replayed: false, attended: true });
    expect(isPidAlive(spawned.pid!)).toBeTrue();
  });

  test("replayed hook events are news once, flag lost history, and include the app's own notes", async () => {
    // One JSON object per connection, as tempest-hook.ts sends it.
    const sendRaw = async (socketPath: string, body: object) => {
      let rest = Buffer.from(JSON.stringify(body));
      // Large payloads do not fit in one write.
      const flush = (socket: { write(data: Buffer): number; end(): void }) => {
        rest = rest.subarray(socket.write(rest));
        if (rest.length === 0) socket.end();
      };
      await new Promise<void>((done, fail) => {
        Bun.connect({
          unix: socketPath,
          socket: {
            open(socket) {
              flush(socket);
            },
            drain(socket) {
              flush(socket);
            },
            close: () => done(),
            error: (_socket, err) => fail(err),
            data() {},
          },
        }).catch(fail);
      });
    };
    type Seen = { type: string; replayed: boolean; attended: boolean; historyLost: boolean };
    const record = (b: DaemonBackend): Seen[] => {
      const seen: Seen[] = [];
      b.onHook((payload, replayed, attended, historyLost) =>
        seen.push({ type: JSON.parse(payload).event_type, replayed, attended, historyLost }),
      );
      return seen;
    };

    const first = backend({ onDisconnect: "keep" });
    await first.ensureConnected(true);
    await first.spawn({ id: "agent", command: ["/bin/cat"], cwd: root, env: ENV, cols: 80, rows: 24 });
    const socketPath = first.hookSocketPath;
    first.close();
    await Bun.sleep(50);

    // A long turn while no app is attached: more events than are kept per process.
    await sendRaw(socketPath, { event_type: "user_prompt", pid: 4242 });
    for (let i = 0; i < 205; i++) await sendRaw(socketPath, { event_type: "pre_tool_use", pid: 4242 });
    await sendRaw(socketPath, { event_type: "stop", pid: 4242 });
    await sendRaw(socketPath, { event_type: "stop", pid: 4343 });

    const second = backend({ onDisconnect: "keep", scriptPath: null });
    const seenSecond = record(second);
    await second.ensureConnected(false);
    expect(seenSecond).toHaveLength(201);
    // The user_prompt is gone, and the app is told so.
    expect(seenSecond.some((e) => e.type === "user_prompt")).toBeFalse();
    expect(seenSecond[0]).toEqual({ type: "pre_tool_use", replayed: true, attended: false, historyLost: true });
    expect(seenSecond.at(-1)).toEqual({ type: "stop", replayed: true, attended: false, historyLost: false });

    // Something only the app saw goes into the same journal, in order.
    second.noteHook(JSON.stringify({ event_type: "tempest_input_response", pid: 4343 }));
    await waitFor(() => seenSecond.length === 202, "note echoed live");
    expect(seenSecond.at(-1)).toMatchObject({ type: "tempest_input_response", replayed: false });
    second.close();
    await Bun.sleep(50);

    // That app went away without saying it had applied the replay (a crash
    // during startup), so the events are still news.
    const crashed = backend({ onDisconnect: "keep", scriptPath: null });
    const seenCrashed = record(crashed);
    await crashed.ensureConnected(false);
    expect(seenCrashed).toHaveLength(202);
    expect(seenCrashed[0]).toMatchObject({ replayed: true, attended: false });
    expect(seenCrashed.at(-2)).toMatchObject({ type: "stop", attended: false });
    crashed.confirmHooksSeen();
    await Bun.sleep(50);
    crashed.close();
    await Bun.sleep(50);

    // The next app gets the same events as history, not as news again.
    const third = backend({ onDisconnect: "keep", scriptPath: null });
    const seenThird = record(third);
    await third.ensureConnected(false);
    expect(seenThird).toHaveLength(202);
    expect(seenThird.every((e) => e.replayed && e.attended)).toBeTrue();
    expect(seenThird.slice(-2).map((e) => e.type)).toEqual(["stop", "tempest_input_response"]);
    third.close();
    await Bun.sleep(50);

    // Another process fills the journal and pushes out everything pid 5151
    // had. Its next event must still say that earlier ones are missing.
    await sendRaw(socketPath, { event_type: "user_prompt", pid: 5151 });
    const filler = "x".repeat(250 * 1024);
    for (let i = 0; i < 70; i++) await sendRaw(socketPath, { event_type: "pre_tool_use", pid: 6161, filler });
    await sendRaw(socketPath, { event_type: "pre_tool_use", pid: 5151 });
    const fourth = backend({ onDisconnect: "keep", scriptPath: null });
    const seenFourth = record(fourth);
    await fourth.ensureConnected(false);
    expect(seenFourth.some((e) => e.type === "user_prompt")).toBeFalse();
    expect(seenFourth.at(-1)).toEqual({ type: "pre_tool_use", replayed: true, attended: false, historyLost: true });
  }, 30_000);

  test("a hook fails fast when the daemon is gone", async () => {
    const b = backend();
    await b.ensureConnected(true);
    const socketPath = b.hookSocketPath;
    await b.shutdownDaemon();
    await waitFor(() => !existsSync(socketPath), "hook socket removed");

    const hookScript = resolve(import.meta.dir, "../bun/hooks/tempest-hook.ts");
    const started = performance.now();
    const proc = Bun.spawn([process.execPath, hookScript, "stop", socketPath], {
      stdin: new TextEncoder().encode("{}"),
      stdout: "ignore",
      stderr: "ignore",
    });
    expect(await proc.exited).toBe(0);
    expect(performance.now() - started).toBeLessThan(2000);
  });

  test("an agent's MCP address and token keep working across app restarts", async () => {
    const makeApp = (label: string) =>
      Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        async fetch(req) {
          const body = (await req.json()) as { id: number };
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: { content: [{ type: "text", text: `${label}:${req.headers.get("Authorization")}` }] },
          });
        },
      });
    const { deriveMcpSessionToken } = await import("../bun/mcp/mcp-http-server");

    const first = backend({ onDisconnect: "keep" });
    await first.ensureConnected(true);
    await first.spawn({ id: "agent", command: ["/bin/cat"], cwd: root, env: ENV, cols: 80, rows: 24 });
    const endpoint = first.mcpEndpoint!;
    // What the agent is given at spawn and holds for its whole life.
    const agentUrl = `http://127.0.0.1:${endpoint.port}/mcp/wskey/agent`;
    const agentToken = deriveMcpSessionToken(endpoint.secret, "wskey", "agent");
    const callTool = async () => {
      const res = await fetch(agentUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${agentToken}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {} }),
      });
      return (await res.json()) as any;
    };

    const app1 = makeApp("app1");
    first.setMcpUpstream(app1.port!, "token-1");
    await waitFor(() => first.connected, "connected");
    await Bun.sleep(50);
    expect((await callTool()).result.content[0].text).toBe(
      `app1:Bearer ${deriveMcpSessionToken("token-1", "wskey", "agent")}`,
    );

    // App quits: same address, prompt and well-formed failure.
    first.close();
    app1.stop(true);
    await Bun.sleep(50);
    const closed = await callTool();
    expect(closed.result.isError).toBeTrue();

    // A new app instance, with a different port and token of its own.
    const app2 = makeApp("app2");
    const second = backend({ onDisconnect: "keep", scriptPath: null });
    second.setMcpUpstream(app2.port!, "token-2");
    await second.ensureConnected(false);
    expect(second.mcpEndpoint).toEqual(endpoint);
    await Bun.sleep(50);
    expect((await callTool()).result.content[0].text).toBe(
      `app2:Bearer ${deriveMcpSessionToken("token-2", "wskey", "agent")}`,
    );
    app2.stop(true);
  });

  test("reports terminals as exited when the daemon dies", async () => {
    const b = backend();
    await b.ensureConnected(true);
    await b.spawn({ id: "t1", command: ["/bin/cat"], cwd: root, env: ENV, cols: 80, rows: 24 });
    const exits: Array<{ id: string; code: number }> = [];
    b.onExit((id, code) => exits.push({ id, code }));

    process.kill(daemonPid(), "SIGKILL");
    await waitFor(() => exits.length === 1, "exit after daemon death");
    expect(exits[0]).toEqual({ id: "t1", code: -1 });
    expect(b.connected).toBeFalse();
  });

  test("rejects a client with the wrong token", async () => {
    const b = backend();
    await b.ensureConnected(true);
    const paths = daemonPaths(dir, BUILD);

    const messages: any[] = [];
    let closed = false;
    const decoder = new FrameDecoder();
    const socket = await Bun.connect({
      unix: paths.socketPath,
      socket: {
        data(_s, data) {
          for (const frame of decoder.push(data)) messages.push(frame);
        },
        close() {
          closed = true;
        },
      },
    });
    socket.write(encodeJsonFrame({ t: "req", rid: 1, op: "list" }));
    await waitFor(() => closed, "unauthenticated list rejected");
    expect(messages[0].message).toMatchObject({ ok: false, error: "unauthorized" });

    messages.length = 0;
    closed = false;
    const second = await Bun.connect({
      unix: paths.socketPath,
      socket: {
        data(_s, data) {
          for (const frame of decoder.push(data)) messages.push(frame);
        },
        close() {
          closed = true;
        },
      },
    });
    second.write(
      encodeJsonFrame({ t: "req", rid: 2, op: "hello", protocol: PROTOCOL_VERSION, token: "wrong" }),
    );
    await waitFor(() => closed, "bad token rejected");
    expect(messages[0].message).toMatchObject({ ok: false, error: "unauthorized" });
  });

  test("only one daemon serves a directory and build", async () => {
    const b = backend();
    await b.ensureConnected(true);
    const rival = new PtyDaemon({ dir, build: BUILD });
    expect(await rival.start()).toBeFalse();
    // The rival must not have disturbed the running daemon's files.
    expect(isPidAlive(daemonPid())).toBeTrue();
    expect(await backend({ scriptPath: null }).ensureConnected(false)).toBeTrue();
  });

  test("a stale lock from a dead daemon is taken over", async () => {
    const b = backend({ onDisconnect: "keep" });
    await b.ensureConnected(true);
    const pid = daemonPid();
    b.close();
    process.kill(pid, "SIGKILL");
    await waitFor(() => !isPidAlive(pid), "daemon killed");
    expect(existsSync(daemonPaths(dir, BUILD).lockPath)).toBeTrue();

    const next = backend();
    expect(await next.ensureConnected(true)).toBeTrue();
    expect(daemonPid()).not.toBe(pid);
  });
});

describe("tempest-ptyd lock and frozen core", () => {
  let root: string;
  let dir: string;

  beforeEach(() => {
    root = mkdtempSync("/tmp/tptyd-");
    dir = daemonDir(root, "test");
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const infoPid = (): number => {
    try {
      return JSON.parse(readFileSync(daemonPaths(dir, BUILD).infoPath, "utf-8")).pid;
    } catch {
      return 0;
    }
  };

  test("daemons racing for a stale lock leave exactly one, and it is reachable", async () => {
    const paths = daemonPaths(dir, BUILD);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    // A lock left by a daemon that was killed (a pid that cannot exist).
    writeFileSync(paths.lockPath, String(2 ** 22 + 4321));

    const procs = Array.from({ length: 4 }, () =>
      Bun.spawn([process.execPath, SCRIPT, "--dir", dir, "--build", BUILD, "--idle-ms", "60000"], {
        stdio: ["ignore", "ignore", "ignore"],
      }),
    );
    try {
      await waitFor(
        () => procs.filter((p) => p.exitCode === null).length === 1 && infoPid() > 0,
        `one survivor (alive: ${procs.filter((p) => p.exitCode === null).length}, info pid ${infoPid()})`,
        10_000,
      );
      await Bun.sleep(300);
      const alive = procs.filter((p) => p.exitCode === null);
      expect(alive).toHaveLength(1);
      // The survivor is the one the files point at.
      expect(infoPid()).toBe(alive[0]!.pid);
      expect(Number(readFileSync(paths.lockPath, "utf-8"))).toBe(alive[0]!.pid);
      const client = new DaemonBackend({ dir, build: BUILD, scriptPath: null });
      expect(await client.ensureConnected(false)).toBeTrue();
      expect(await client.shutdownDaemon()).toBe(0);
      client.close();
      await alive[0]!.exited;
    } finally {
      for (const p of procs) if (p.exitCode === null) p.kill("SIGKILL");
    }
  }, 15_000);

  test("a daemon whose lock was taken over leaves the new owner's files alone", async () => {
    const daemon = new PtyDaemon({ dir, build: BUILD });
    expect(await daemon.start()).toBeTrue();
    const paths = daemonPaths(dir, BUILD);
    // Another daemon judged this one dead and took the lock.
    writeFileSync(paths.lockPath, "999999");
    daemon.stop();
    expect(existsSync(paths.infoPath)).toBeTrue();
    expect(readFileSync(paths.lockPath, "utf-8")).toBe("999999");
  });

  test("the frozen core: what any future Tempest relies on to list and stop this daemon", async () => {
    const daemon = new PtyDaemon({ dir, build: BUILD, idleExitMs: 60_000 });
    expect(await daemon.start()).toBeTrue();
    const paths = daemonPaths(dir, BUILD);
    try {
      // On disk: where to find it and how to authenticate.
      expect(paths.infoPath).toBe(join(dir, `ptyd-${BUILD}.json`));
      const info = JSON.parse(readFileSync(paths.infoPath, "utf-8"));
      expect(info.pid).toBe(process.pid);
      expect(typeof info.token).toBe("string");
      expect(info.socketPath).toBe(paths.socketPath);

      // Raw frames, written out by hand: u32 BE length | u8 1 | JSON.
      const responses: any[] = [];
      const decoder = new FrameDecoder();
      const socket = await Bun.connect({
        unix: info.socketPath,
        socket: {
          data(_s, data) {
            for (const frame of decoder.push(data)) responses.push((frame as any).message);
          },
        },
      });
      const send = (message: object) => {
        const body = new TextEncoder().encode(JSON.stringify(message));
        const frame = new Uint8Array(5 + body.byteLength);
        new DataView(frame.buffer).setUint32(0, 1 + body.byteLength);
        frame[4] = 1;
        frame.set(body, 5);
        socket.write(frame);
      };
      const answer = async (rid: number) => {
        await waitFor(() => responses.some((r) => r.rid === rid), `response ${rid}`);
        return responses.find((r) => r.rid === rid);
      };

      send({ t: "req", rid: 1, op: "hello", protocol: PROTOCOL_VERSION, token: info.token, onDisconnect: "keep" });
      const hello = await answer(1);
      expect(hello).toMatchObject({ t: "res", ok: true, protocol: PROTOCOL_VERSION, terminals: [] });

      const meta = { kind: "claude", label: "Agent", workspacePath: "/w" };
      send({ t: "req", rid: 2, op: "spawn", id: "t1", command: ["/bin/cat"], cwd: root, env: ENV, cols: 80, rows: 24, meta });
      expect((await answer(2)).ok).toBeTrue();

      send({ t: "req", rid: 3, op: "list" });
      const list = await answer(3);
      expect(list.ok).toBeTrue();
      expect(list.terminals).toHaveLength(1);
      expect(list.terminals[0]).toMatchObject({ id: "t1", meta });
      expect(typeof list.terminals[0].pid).toBe("number");
      expect(Number.isNaN(Date.parse(list.terminals[0].startedAt))).toBeFalse();

      send({ t: "req", rid: 4, op: "kill", id: "t1" });
      expect((await answer(4)).ok).toBeTrue();

      send({ t: "req", rid: 5, op: "nonsense" });
      expect(await answer(5)).toMatchObject({ ok: false });
      expect(typeof (await answer(5)).error).toBe("string");

      send({ t: "req", rid: 6, op: "shutdown", killAll: true });
      expect(await answer(6)).toMatchObject({ ok: true, remaining: 0 });
      socket.end();
    } finally {
      daemon.stop();
    }
  });
});

describe("PtyManager with a daemon backend", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync("/tmp/tptyd-");
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test("routes terminals to the daemon and base64-encodes output", async () => {
    const dir = daemonDir(root, "test");
    const daemon = new DaemonBackend({ dir, build: BUILD, scriptPath: SCRIPT, idleExitMs: 200 });
    const manager = new PtyManager();
    manager.setDaemonBackend(daemon);

    const chunks: Array<{ data: string; seq: number }> = [];
    const exits: number[] = [];
    manager.onOutput((_id, data, seq) => chunks.push({ data, seq }));
    manager.onExit((_id, code) => exits.push(code));

    try {
      const res = await manager.create({
        id: "m1",
        command: ["/bin/sh", "-c", "echo via-$TERM_PROGRAM; read x; exit 3"],
        cwd: root,
        cols: 80,
        rows: 24,
      });
      expect(res.success).toBeTrue();
      expect(daemon.owns("m1")).toBeTrue();
      expect(manager.isRunning("m1")).toBeTrue();
      expect(manager.findTerminalByPid(manager.getPid("m1")!)).toBe("m1");

      const dup = await manager.create({ id: "m1", command: ["/bin/cat"], cwd: root, cols: 80, rows: 24 });
      expect(dup.success).toBeFalse();
      expect(dup.error).toContain("already exists");

      await waitFor(
        () => chunks.map((c) => atob(c.data)).join("").includes("via-tempest"),
        "output through manager",
      );
      expect(chunks[0]!.seq).toBe(1);
      expect(new TextDecoder().decode(manager.getBufferedOutput("m1")!.data)).toContain("via-tempest");

      manager.write("m1", "\n");
      await waitFor(() => exits.length === 1, "exit through manager");
      expect(exits).toEqual([3]);
      expect(manager.getExitCode("m1")).toBe(3);
    } finally {
      await daemon.shutdownDaemon();
      daemon.close();
    }
  });

  test("terminals held by an earlier build's daemon reattach while new ones go to the current build", async () => {
    const dir = daemonDir(root, "test");
    const old = new DaemonBackend({ dir, build: "old", scriptPath: SCRIPT, idleExitMs: 200, onDisconnect: "keep" });
    await old.ensureConnected(true);
    const spawned = await old.spawn({
      id: "from-old",
      command: ["/bin/sh", "-c", 'echo old-build; while read l; do echo "echo:$l"; done'],
      cwd: root,
      env: ENV,
      cols: 80,
      rows: 24,
    });
    await waitFor(() => text(old, "from-old").includes("old-build"), "old terminal output");
    const oldHookSocket = old.hookSocketPath;
    old.close();

    // The agent reports something while no app is connected.
    await new Promise<void>((done) => {
      void Bun.connect({
        unix: oldHookSocket,
        socket: {
          open(sock) {
            sock.write(JSON.stringify({ event_type: "stop", pid: spawned.pid }));
            sock.end();
          },
          close: () => done(),
          data() {},
        },
      });
    });

    // A daemon that died without cleaning up must not get in the way.
    const deadPaths = daemonPaths(dir, "dead");
    await Bun.write(deadPaths.infoPath, JSON.stringify({ pid: 2 ** 22 + 12345, token: "x", socketPath: deadPaths.socketPath }));

    const options = { dir, build: "new", scriptPath: SCRIPT, idleExitMs: 200, onDisconnect: "keep" as const };
    const manager = new PtyManager();
    manager.setDaemonBackend(new DaemonBackend(options), options);
    const hooks: Array<{ type: string; replayed: boolean }> = [];
    manager.onHook((payload, replayed) => hooks.push({ type: JSON.parse(payload).event_type, replayed }));
    try {
      expect(await manager.adoptRunningTerminals()).toEqual(["from-old"]);
      // What the earlier build's daemon journaled reaches this app too.
      expect(hooks).toEqual([{ type: "stop", replayed: true }]);
      expect(existsSync(deadPaths.infoPath)).toBeFalse();
      expect(manager.isRunning("from-old")).toBeTrue();
      expect(manager.getPid("from-old")).toBe(spawned.pid!);
      expect(await manager.syncAdopted("from-old")).toMatchObject({ truncated: false });
      expect(new TextDecoder().decode(manager.getBufferedOutput("from-old")!.data)).toContain("old-build");

      manager.write("from-old", "ping\n");
      await waitFor(
        () => new TextDecoder().decode(manager.getBufferedOutput("from-old")!.data).includes("echo:ping"),
        "input reaches the old daemon",
      );

      const created = await manager.create({ id: "from-new", command: ["/bin/cat"], cwd: root, cols: 80, rows: 24 });
      expect(created.success).toBeTrue();
      expect(existsSync(daemonPaths(dir, "new").infoPath)).toBeTrue();
      // Same id cannot be started again while the old daemon still runs it.
      const dup = await manager.create({ id: "from-old", command: ["/bin/cat"], cwd: root, cols: 80, rows: 24 });
      expect(dup.success).toBeFalse();
    } finally {
      expect(await manager.stopAll()).toBe(0);
      manager.detach();
    }
    await waitFor(() => !isPidAlive(spawned.pid!), "old terminal stopped by stopAll");
  });

  test("falls back to an in-process terminal when no daemon can be started", async () => {
    const daemon = new DaemonBackend({ dir: daemonDir(root, "test"), build: BUILD, scriptPath: null });
    const manager = new PtyManager();
    manager.setDaemonBackend(daemon);

    const exits: number[] = [];
    manager.onExit((_id, code) => exits.push(code));
    const res = await manager.create({
      id: "local-1",
      command: ["/bin/sh", "-c", "exit 5"],
      cwd: root,
      cols: 80,
      rows: 24,
    });
    expect(res.success).toBeTrue();
    expect(daemon.owns("local-1")).toBeFalse();
    await waitFor(() => exits.length === 1, "in-process exit");
    expect(exits).toEqual([5]);
  });
});

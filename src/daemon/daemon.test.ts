import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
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
    expect(second.getBufferedOutput("t1")!.seq).toBe(seqBefore);

    const live: number[] = [];
    second.onOutput((_id, _data, seq) => live.push(seq));
    second.write("t1", "again\n");
    await waitFor(() => text(second, "t1").includes("echo:again"), "live output after reattach");
    expect(live[0]).toBe(seqBefore + 1);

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

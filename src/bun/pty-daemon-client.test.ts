import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { daemonPaths } from "../daemon/paths";
import {
  FRAME_JSON,
  FrameDecoder,
  PROTOCOL_VERSION,
  encodeJsonFrame,
  encodeOutputFrame,
  encodeReplayFrame,
  type TerminalDescriptor,
} from "../daemon/protocol";
import { DaemonBackend } from "./pty-daemon-client";
import { PtyManager } from "./pty-manager";

// DaemonBackend against a scripted daemon, for orderings a real daemon only
// produces under load: several frames arriving in one read, a connection
// dropped at a particular moment, a daemon replaced by a new one.

const BUILD = "fake";
const bytes = (s: string) => new TextEncoder().encode(s);
const str = (b: Uint8Array) => new TextDecoder().decode(b);

async function waitFor(check: () => boolean, what: string, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await Bun.sleep(10);
  }
}

function concat(frames: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(frames.reduce((n, f) => n + f.byteLength, 0));
  let offset = 0;
  for (const frame of frames) {
    out.set(frame, offset);
    offset += frame.byteLength;
  }
  return out;
}

function descriptor(id: string, seq: number): TerminalDescriptor {
  return { id, pid: 4242, cols: 80, rows: 24, seq, startedAt: new Date().toISOString() };
}

type Reply = (...frames: Uint8Array[]) => void;
type FakeSocket = { write(data: Uint8Array): number; end(): void };

/** A daemon whose every response is scripted. `reply` sends its frames in a single write. */
class FakeDaemon {
  private server: ReturnType<typeof Bun.listen> | null = null;
  terminals: TerminalDescriptor[] = [];
  hookEvents: Array<{ n: number; payload: string }> = [];
  sockets: FakeSocket[] = [];
  requests: any[] = [];
  /** Handles everything except `hello`, `hooks` and `list`. */
  onRequest: (req: any, reply: Reply, socket: FakeSocket) => void = () => {};

  constructor(
    private readonly dir: string,
    private readonly pid: number,
  ) {}

  start(): void {
    const paths = daemonPaths(this.dir, BUILD);
    const self = this;
    this.server = Bun.listen<{ decoder: FrameDecoder }>({
      unix: paths.socketPath,
      socket: {
        open(socket) {
          socket.data = { decoder: new FrameDecoder() };
          self.sockets.push(socket);
        },
        data(socket, data) {
          for (const frame of socket.data.decoder.push(data)) {
            if (frame.type !== FRAME_JSON) continue;
            const req = frame.message as any;
            self.requests.push(req);
            const reply: Reply = (...frames) => void socket.write(concat(frames));
            const ok = (body: object = {}) => encodeJsonFrame({ t: "res", rid: req.rid, ok: true, ...body });
            if (req.op === "hello") {
              reply(ok({ protocol: PROTOCOL_VERSION, terminals: self.terminals }));
            } else if (req.op === "hooks") {
              reply(ok({ events: self.hookEvents.filter((e) => e.n > (req.after ?? 0)) }));
            } else if (req.op === "list") {
              reply(ok({ terminals: self.terminals }));
            } else {
              self.onRequest(req, reply, socket);
            }
          }
        },
        close(socket) {
          self.sockets = self.sockets.filter((s) => s !== socket);
        },
        error() {},
      },
    });
    writeFileSync(
      paths.infoPath,
      JSON.stringify({
        pid: this.pid,
        protocol: PROTOCOL_VERSION,
        build: BUILD,
        token: "t",
        socketPath: paths.socketPath,
        startedAt: new Date().toISOString(),
      }),
    );
  }

  sendHook(n: number): void {
    const event = { n, payload: JSON.stringify({ pid: 1, n }) };
    this.hookEvents.push(event);
    for (const socket of this.sockets) socket.write(encodeJsonFrame({ t: "ev", ev: "hook", ...event }));
  }

  stop(): void {
    for (const socket of this.sockets) socket.end();
    this.server?.stop(true);
    this.server = null;
  }
}

const SPAWN = { command: ["/bin/cat"], cwd: "/", env: {}, cols: 80, rows: 24 };

describe("DaemonBackend against a scripted daemon", () => {
  let dir: string;
  let daemon: FakeDaemon;
  let backend: DaemonBackend;

  beforeEach(() => {
    dir = mkdtempSync("/tmp/tptc-");
    mkdirSync(dir, { recursive: true });
    daemon = new FakeDaemon(dir, 111);
    daemon.start();
    backend = new DaemonBackend({ dir, build: BUILD, scriptPath: null, onDisconnect: "keep" });
  });

  afterEach(() => {
    backend.close();
    daemon.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  test("output and exit that share a read with the spawn response are not lost", async () => {
    daemon.onRequest = (req, reply) => {
      if (req.op !== "spawn") return;
      reply(
        encodeJsonFrame({ t: "res", rid: req.rid, ok: true, pid: 4242 }),
        encodeOutputFrame(req.id, 1, bytes("first")),
        encodeJsonFrame({ t: "ev", ev: "exit", id: req.id, code: 3 }),
      );
    };
    const output: Array<{ data: string; seq: number }> = [];
    const exits: number[] = [];
    backend.onOutput((_id, data, seq) => output.push({ data: str(data), seq }));
    backend.onExit((_id, code) => exits.push(code));
    await backend.ensureConnected(false);

    expect(await backend.spawn({ id: "t1", ...SPAWN })).toMatchObject({ success: true, pid: 4242 });
    expect(output).toEqual([{ data: "first", seq: 1 }]);
    expect(exits).toEqual([3]);
    expect(backend.isRunning("t1")).toBeFalse();
    expect(str(backend.getBufferedOutput("t1")!.data)).toBe("first");
  });

  test("a live frame that shares a read with the attach response does not discard the replay", async () => {
    daemon.terminals = [descriptor("t1", 10)];
    daemon.onRequest = (req, reply) => {
      if (req.op !== "attach") return;
      reply(
        encodeReplayFrame(req.rid, 10, bytes("history")),
        encodeJsonFrame({ t: "res", rid: req.rid, ok: true, seq: 10, cols: 80, rows: 24 }),
        encodeOutputFrame("t1", 11, bytes("<live>")),
      );
    };
    await backend.ensureConnected(false);

    // Two callers at once: the second must wait and then read the whole ring.
    const [first, second] = await Promise.all([backend.syncAdopted("t1"), backend.syncAdopted("t1")]);
    expect(first).toMatchObject({ truncated: false, cols: 80, rows: 24 });
    expect(second).toBeNull();
    expect(daemon.requests.filter((r) => r.op === "attach")).toHaveLength(1);
    expect(str(backend.getBufferedOutput("t1")!.data)).toBe("history<live>");
    // One chunk has been forwarded since this app connected.
    expect(backend.getBufferedOutput("t1")!.seq).toBe(1);
  });

  test("hook events from a daemon that replaced the first one are delivered", async () => {
    const seen: number[] = [];
    backend.onHook((payload) => seen.push(JSON.parse(payload).n));
    await backend.ensureConnected(false);
    for (let n = 1; n <= 5; n++) daemon.sendHook(n);
    await waitFor(() => seen.length === 5, "hooks from the first daemon");

    daemon.stop();
    await waitFor(() => !backend.connected, "disconnect");
    daemon = new FakeDaemon(dir, 222);
    daemon.start();
    expect(await backend.ensureConnected(false)).toBeTrue();
    // The new daemon numbers its events from 1 again.
    for (let n = 1; n <= 3; n++) daemon.sendHook(n);
    await waitFor(() => seen.length === 8, "hooks from the second daemon");
    expect(seen).toEqual([1, 2, 3, 4, 5, 1, 2, 3]);
  });

  test("a dropped connection to a live daemon is resumed without reporting exits", async () => {
    daemon.onRequest = (req, reply) => {
      if (req.op === "spawn") reply(encodeJsonFrame({ t: "res", rid: req.rid, ok: true, pid: 4242 }));
      if (req.op === "attach") {
        const seq = req.id === "busy" ? 9 : 1;
        reply(
          encodeReplayFrame(req.rid, seq, bytes(req.id === "busy" ? "one..nine" : "one")),
          encodeJsonFrame({ t: "res", rid: req.rid, ok: true, seq, cols: 80, rows: 24 }),
        );
      }
    };
    const output: Array<{ id: string; data: string; seq: number }> = [];
    const exits: Array<{ id: string; code: number }> = [];
    backend.onOutput((id, data, seq) => output.push({ id, data: str(data), seq }));
    backend.onExit((id, code) => exits.push({ id, code }));
    await backend.ensureConnected(false);
    for (const id of ["busy", "quiet", "gone"]) await backend.spawn({ id, ...SPAWN });
    for (const id of ["busy", "quiet", "gone"]) {
      daemon.sockets[0]!.write(encodeOutputFrame(id, 1, bytes("one")));
    }
    await waitFor(() => output.length === 3, "first output");

    // The daemon drops the client (it fell behind). Meanwhile "busy" printed
    // more, "quiet" printed nothing and "gone" exited.
    daemon.terminals = [descriptor("busy", 9), descriptor("quiet", 1)];
    daemon.sockets[0]!.end();
    await waitFor(() => exits.length === 1 && output.length === 4, "resync after reconnect");

    expect(exits).toEqual([{ id: "gone", code: -1 }]);
    expect(backend.connected).toBeTrue();
    expect(backend.isRunning("busy")).toBeTrue();
    expect(backend.isRunning("quiet")).toBeTrue();
    // What was missed arrives as a reset plus the daemon's ring, numbered
    // straight after the last chunk the webview saw.
    expect(output[3]).toEqual({ id: "busy", data: "\x1bcone..nine", seq: 2 });
    expect(str(backend.getBufferedOutput("busy")!.data)).toBe("one..nine");

    daemon.sockets[0]!.write(encodeOutputFrame("busy", 10, bytes("ten")));
    await waitFor(() => output.length === 5, "live output after resync");
    expect(output[4]).toEqual({ id: "busy", data: "ten", seq: 3 });
  });

  test("terminals are reported as exited when the daemon cannot be reached again", async () => {
    daemon.onRequest = (req, reply) => {
      if (req.op === "spawn") reply(encodeJsonFrame({ t: "res", rid: req.rid, ok: true, pid: 4242 }));
    };
    const exits: number[] = [];
    backend.onExit((_id, code) => exits.push(code));
    await backend.ensureConnected(false);
    await backend.spawn({ id: "t1", ...SPAWN });

    daemon.stop();
    await waitFor(() => exits.length === 1, "exit after the daemon went away");
    expect(exits).toEqual([-1]);
    expect(backend.connected).toBeFalse();
  });

  test("a spawn whose reply was lost is taken over from the daemon, not started twice", async () => {
    daemon.onRequest = (req, reply, socket) => {
      if (req.op === "spawn") {
        // The daemon started it, then the connection died before the reply.
        daemon.terminals = [descriptor(req.id, 2)];
        socket.end();
      }
      if (req.op === "attach") {
        reply(
          encodeReplayFrame(req.rid, 2, bytes("started")),
          encodeJsonFrame({ t: "res", rid: req.rid, ok: true, seq: 2, cols: 80, rows: 24 }),
        );
      }
    };
    const options = { dir, build: BUILD, scriptPath: null, onDisconnect: "keep" as const };
    const manager = new PtyManager();
    manager.setDaemonBackend(backend, options);
    const output: string[] = [];
    manager.onOutput((_id, data) => output.push(Buffer.from(data, "base64").toString()));
    await manager.adoptRunningTerminals();

    const created = await manager.create({ id: "t1", command: ["/bin/sh", "-c", "sleep 30"], cwd: "/", cols: 80, rows: 24 });
    expect(created.success).toBeTrue();
    // Hosted by the daemon (its pid), not started again in-process.
    expect(manager.getPid("t1")).toBe(4242);
    expect(daemon.requests.filter((r) => r.op === "spawn")).toHaveLength(1);
    expect(output.join("")).toContain("started");
  });
});

describe("DaemonBackend when the daemon will not start", () => {
  test("only the first attempt waits for it", async () => {
    const dir = mkdtempSync("/tmp/tptc-");
    const script = `${dir}/exits.ts`;
    writeFileSync(script, "process.exit(1);\n");
    const backend = new DaemonBackend({ dir, build: BUILD, scriptPath: script });
    try {
      expect(await backend.ensureConnected(true)).toBeFalse();
      const started = performance.now();
      expect(await backend.ensureConnected(true)).toBeFalse();
      expect(performance.now() - started).toBeLessThan(1000);
    } finally {
      backend.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);
});

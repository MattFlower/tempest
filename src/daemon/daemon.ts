import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  chmodSync,
  existsSync,
  linkSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { PtyHost } from "../bun/pty-host";
import { McpFrontDoor } from "./mcp-front-door";
import { ModeTracker } from "./mode-tracker";
import {
  daemonPaths,
  ensurePrivateDir,
  isPidAlive,
  type DaemonInfo,
  type DaemonPaths,
} from "./paths";
import {
  FRAME_INPUT,
  FRAME_JSON,
  FrameDecoder,
  FrameWriter,
  PROTOCOL_VERSION,
  encodeJsonFrame,
  encodeOutputFrame,
  encodeReplayFrame,
  type DaemonRequestEnvelope,
  type DisconnectPolicy,
  type TerminalDescriptor,
} from "./protocol";

// tempest-ptyd: holds PTYs so they can outlive the Tempest app.
//
// The daemon is deliberately dumb. It spawns what it is told to spawn with
// exactly the environment it is given, relays bytes, and keeps a bounded ring
// of recent output per terminal. All Tempest logic stays in the app.

/** A client this far behind is dropped; it re-attaches from the ring. */
const MAX_CLIENT_BACKLOG_BYTES = 64 * 1024 * 1024;
const DEFAULT_IDLE_EXIT_MS = 30_000;
const KILL_GRACE_MS = 3_000;
/** Hook events retained per agent process, and in total, for replay to a returning app. */
const MAX_HOOK_EVENTS_PER_PID = 200;
/** Processes remembered as having lost early hook events. */
const MAX_HOOK_HISTORY_LOST_PIDS = 4096;
const MAX_HOOK_EVENTS = 4_000;
const MAX_HOOK_PAYLOAD_BYTES = 256 * 1024;
/** Cap on the journal's total payload size; the oldest events go first. */
const MAX_HOOK_JOURNAL_BYTES = 16 * 1024 * 1024;
/** A connection that has not authenticated by then is closed, so it cannot keep the daemon alive. */
const HELLO_DEADLINE_MS = 10_000;

export interface PtyDaemonOptions {
  dir: string;
  build: string;
  /** How long to linger with no terminals and no client before exiting. */
  idleExitMs?: number;
  /** Called once the daemon has released its files and should exit. */
  onStopped?: () => void;
}

interface Client {
  writer: FrameWriter;
  decoder: FrameDecoder;
  authed: boolean;
  socket: { end(): void };
  helloTimer?: ReturnType<typeof setTimeout>;
  /** Has asked for the hook journal, i.e. it is an app that shows hook events (not `tempest sessions`). */
  wantsHooks?: boolean;
}

interface TerminalRecord {
  startedAt: string;
  meta?: unknown;
  /** Modes set by output that may already have left the ring. */
  modes: ModeTracker;
  pid?: number;
}

function safeTokenEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.byteLength === bb.byteLength && timingSafeEqual(ab, bb);
}

/** True when something accepts connections on `socketPath`. */
export async function canConnect(socketPath: string, timeoutMs = 500): Promise<boolean> {
  if (!existsSync(socketPath)) return false;
  return await new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (value: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    Bun.connect({
      unix: socketPath,
      socket: {
        open(sock) {
          finish(true);
          sock.end();
        },
        data() {},
        error() {
          finish(false);
        },
        connectError() {
          finish(false);
        },
      },
    }).catch(() => finish(false));
  });
}

export class PtyDaemon {
  private readonly paths: DaemonPaths;
  private readonly build: string;
  private readonly idleExitMs: number;
  private readonly onStopped?: () => void;
  private readonly host = new PtyHost();
  private readonly clients = new Set<Client>();
  private readonly records = new Map<string, TerminalRecord>();
  private readonly token = randomBytes(32).toString("hex");
  private server: ReturnType<typeof Bun.listen> | null = null;
  private hookServer: ReturnType<typeof Bun.listen> | null = null;
  private readonly mcp = new McpFrontDoor();
  /** The client whose MCP server the front door currently forwards to. */
  private mcpUpstreamClient: Client | null = null;
  /** Hook events in arrival order. Kept while the app is away so it can catch up. */
  private hookJournal: Array<{ n: number; pid: number; payload: string; attended: boolean }> = [];
  private hookCounter = 0;
  private hookJournalBytes = 0;
  /** Processes whose oldest events were dropped while later ones remain. */
  private hookHistoryLost = new Set<number>();
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private disconnectPolicy: DisconnectPolicy = "kill";
  private holdsLock = false;
  private stopped = false;

  constructor(options: PtyDaemonOptions) {
    this.paths = daemonPaths(options.dir, options.build);
    this.build = options.build;
    this.idleExitMs = options.idleExitMs ?? DEFAULT_IDLE_EXIT_MS;
    this.onStopped = options.onStopped;

    this.host.onOutput((id, data, seq) => {
      this.records.get(id)?.modes.feed(data);
      if (this.clients.size === 0) return;
      const frame = encodeOutputFrame(id, seq, data);
      for (const client of this.clients) {
        if (client.authed) this.sendTo(client, frame);
      }
    });
    this.host.onExit((id, code) => {
      const record = this.records.get(id);
      if (record?.pid) {
        // The agent is gone; its history can no longer affect anything.
        this.hookJournal = this.hookJournal.filter((e) => e.pid !== record.pid);
        this.hookJournalBytes = this.hookJournal.reduce((sum, e) => sum + e.payload.length, 0);
        this.hookHistoryLost.delete(record.pid);
      }
      this.records.delete(id);
      this.broadcast(encodeJsonFrame({ t: "ev", ev: "exit", id, code }));
      this.updateIdleTimer();
    });
  }

  getPaths(): DaemonPaths {
    return this.paths;
  }

  /**
   * Take the lock, bind the socket and publish the info file.
   * Returns false when another live daemon already serves this build.
   */
  async start(): Promise<boolean> {
    ensurePrivateDir(this.paths.dir);
    ensurePrivateDir(dirname(this.paths.socketPath));

    if (!(await this.acquireLock())) return false;

    try {
      unlinkSync(this.paths.socketPath);
    } catch {
      // No stale socket
    }

    const self = this;
    this.server = Bun.listen<{ client: Client }>({
      unix: this.paths.socketPath,
      socket: {
        open(socket) {
          const client: Client = {
            writer: new FrameWriter(socket),
            decoder: new FrameDecoder(),
            authed: false,
            socket,
          };
          socket.data = { client };
          client.helloTimer = setTimeout(() => {
            if (client.authed) return;
            self.handleClose(client);
            try {
              socket.end();
            } catch {
              // Already closed
            }
          }, HELLO_DEADLINE_MS);
          self.clients.add(client);
          self.updateIdleTimer();
        },
        data(socket, data) {
          self.handleData(socket.data.client, data);
        },
        drain(socket) {
          socket.data.client.writer.drain();
        },
        close(socket) {
          self.handleClose(socket.data?.client);
        },
        error(socket, error) {
          console.log(`[ptyd] client socket error: ${error}`);
          self.handleClose(socket.data?.client);
        },
      },
    });
    chmodSync(this.paths.socketPath, 0o600);
    this.startHookServer();
    try {
      this.mcp.start();
    } catch (err) {
      // Agents started by this daemon simply get no Tempest MCP tools.
      console.error("[ptyd] MCP front door failed to start:", err);
    }

    const info: DaemonInfo = {
      pid: process.pid,
      protocol: PROTOCOL_VERSION,
      build: this.build,
      token: this.token,
      socketPath: this.paths.socketPath,
      startedAt: new Date().toISOString(),
    };
    const tmp = `${this.paths.infoPath}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify(info, null, 2) + "\n", { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.paths.infoPath);

    console.log(`[ptyd] pid ${process.pid} build ${this.build} listening on ${this.paths.socketPath}`);
    this.updateIdleTimer();
    return true;
  }

  /**
   * Agents' hook commands connect here, send one JSON object and disconnect
   * (the format tempest-hook.ts has always used). Accepting immediately,
   * whether or not the app is connected, is what keeps a hook from stalling
   * its agent while Tempest is closed.
   */
  private startHookServer(): void {
    try {
      unlinkSync(this.paths.hookSocketPath);
    } catch {
      // No stale socket
    }
    const self = this;
    this.hookServer = Bun.listen<{ chunks: Uint8Array[]; bytes: number }>({
      unix: this.paths.hookSocketPath,
      socket: {
        open(socket) {
          socket.data = { chunks: [], bytes: 0 };
        },
        data(socket, data) {
          const state = socket.data;
          state.bytes += data.byteLength;
          if (state.bytes > MAX_HOOK_PAYLOAD_BYTES) {
            state.chunks = [];
            socket.end();
            return;
          }
          state.chunks.push(new Uint8Array(data));
        },
        close(socket) {
          const state = socket.data;
          if (!state || state.chunks.length === 0 || state.bytes > MAX_HOOK_PAYLOAD_BYTES) return;
          self.recordHookEvent(Buffer.concat(state.chunks).toString("utf-8"));
        },
        error() {},
      },
    });
    chmodSync(this.paths.hookSocketPath, 0o600);
  }

  private noteHookHistoryLost(pid: number): void {
    this.hookHistoryLost.add(pid);
    // Bounded: forget the oldest flags rather than grow for the daemon's life.
    while (this.hookHistoryLost.size > MAX_HOOK_HISTORY_LOST_PIDS) {
      this.hookHistoryLost.delete(this.hookHistoryLost.values().next().value!);
    }
  }

  private recordHookEvent(payload: string): void {
    let pid = 0;
    try {
      pid = Number((JSON.parse(payload) as { pid?: unknown }).pid) || 0;
    } catch {
      return; // Not JSON: nothing the app could use.
    }
    const n = ++this.hookCounter;
    // Whether an app is there to show this event now. The daemon does not
    // interpret it; a returning app uses it to tell news from history.
    let attended = false;
    for (const client of this.clients) if (client.wantsHooks) attended = true;
    this.hookJournal.push({ n, pid, payload, attended });
    this.hookJournalBytes += payload.length;

    let forPid = 0;
    for (const entry of this.hookJournal) if (entry.pid === pid) forPid++;
    if (forPid > MAX_HOOK_EVENTS_PER_PID) {
      const index = this.hookJournal.findIndex((e) => e.pid === pid);
      this.hookJournalBytes -= this.hookJournal[index]!.payload.length;
      this.hookJournal.splice(index, 1);
      this.noteHookHistoryLost(pid);
    }
    while (
      this.hookJournal.length > 1 &&
      (this.hookJournal.length > MAX_HOOK_EVENTS || this.hookJournalBytes > MAX_HOOK_JOURNAL_BYTES)
    ) {
      const dropped = this.hookJournal.shift()!;
      this.hookJournalBytes -= dropped.payload.length;
      // Kept even when nothing of the process is left in the journal: its
      // next event still has to say that earlier ones are missing.
      this.noteHookHistoryLost(dropped.pid);
    }

    this.broadcast(encodeJsonFrame({ t: "ev", ev: "hook", n, payload }));
  }

  /**
   * One daemon per (dir, build). The lock file holds the owner's pid. A lock
   * whose owner is dead, or alive but not answering on the socket, is stale.
   */
  private async acquireLock(): Promise<boolean> {
    for (let attempt = 0; attempt < 3; attempt++) {
      // Written elsewhere and linked into place, so the lock never exists
      // without its owner's pid in it.
      const mine = `${this.paths.lockPath}.new-${process.pid}`;
      writeFileSync(mine, String(process.pid), { mode: 0o600 });
      try {
        linkSync(mine, this.paths.lockPath);
        this.holdsLock = true;
        return true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") throw err;
      } finally {
        try {
          unlinkSync(mine);
        } catch {
          // Already removed
        }
      }

      let ownerPid = 0;
      try {
        ownerPid = Number(readFileSync(this.paths.lockPath, "utf-8").trim());
      } catch {
        // Lock vanished between the two calls; retry.
        continue;
      }

      if (isPidAlive(ownerPid)) {
        // The owner may still be between taking the lock and listening.
        for (let i = 0; i < 10; i++) {
          if (await canConnect(this.paths.socketPath, 200)) return false;
          if (!isPidAlive(ownerPid)) break;
          await Bun.sleep(100);
        }
        if (await canConnect(this.paths.socketPath, 200)) return false;
      }

      // Take the stale lock over atomically. Renaming it aside succeeds for
      // exactly one contender; removing it would let a second contender, who
      // read the same dead pid, delete the lock the first had just created.
      console.log(`[ptyd] taking over stale lock held by pid ${ownerPid}`);
      const aside = `${this.paths.lockPath}.stale-${process.pid}`;
      try {
        renameSync(this.paths.lockPath, aside);
      } catch {
        // Someone else took it over first; look again.
        continue;
      }
      let asidePid = -1;
      try {
        asidePid = Number(readFileSync(aside, "utf-8").trim());
      } catch {
        // Unreadable: treat as not the lock we examined.
      }
      if (asidePid !== ownerPid) {
        // The lock changed hands between reading and renaming: what we moved
        // belongs to a live daemon. Put it back unless a new one appeared.
        try {
          linkSync(aside, this.paths.lockPath);
        } catch {
          // A new lock exists already
        }
      }
      try {
        unlinkSync(aside);
      } catch {
        // Already removed
      }
    }
    return false;
  }

  /** Whether the lock file still names this process. */
  private ownsLock(): boolean {
    try {
      return Number(readFileSync(this.paths.lockPath, "utf-8").trim()) === process.pid;
    } catch {
      return false;
    }
  }

  private sendTo(client: Client, frame: Uint8Array): void {
    client.writer.send(frame);
    if (client.writer.backlog > MAX_CLIENT_BACKLOG_BYTES) {
      console.log("[ptyd] dropping client that fell too far behind");
      this.handleClose(client);
      try {
        client.socket.end();
      } catch {
        // Already closed
      }
    }
  }

  private broadcast(frame: Uint8Array): void {
    for (const client of this.clients) {
      if (client.authed) this.sendTo(client, frame);
    }
  }

  private handleData(client: Client, data: Uint8Array): void {
    let frames;
    try {
      frames = client.decoder.push(data);
    } catch (err) {
      console.log(`[ptyd] malformed stream from client: ${err}`);
      client.socket.end();
      return;
    }
    for (const frame of frames) {
      if (frame.type === FRAME_INPUT) {
        if (client.authed) this.host.write(frame.id, frame.data);
        continue;
      }
      if (frame.type !== FRAME_JSON) continue;
      const message = frame.message;
      if (message.t !== "req") continue;
      try {
        this.handleRequest(client, message);
      } catch (err) {
        this.respond(client, message.rid, { ok: false, error: String(err) });
      }
    }
  }

  private respond(
    client: Client,
    rid: number | undefined,
    body: { ok: boolean; error?: string; [key: string]: unknown },
  ): void {
    if (rid === undefined) return;
    this.sendTo(client, encodeJsonFrame({ t: "res", rid, ...body }));
  }

  private handleRequest(client: Client, req: DaemonRequestEnvelope): void {
    if (req.op === "hello") {
      if (typeof req.token !== "string" || !safeTokenEqual(req.token, this.token)) {
        this.respond(client, req.rid, { ok: false, error: "unauthorized" });
        client.socket.end();
        return;
      }
      client.authed = true;
      if (client.helloTimer) clearTimeout(client.helloTimer);
      if (req.onDisconnect === "keep" || req.onDisconnect === "kill") {
        this.disconnectPolicy = req.onDisconnect;
      }
      this.respond(client, req.rid, {
        ok: true,
        protocol: PROTOCOL_VERSION,
        daemon: { pid: process.pid, build: this.build },
        terminals: this.describeTerminals(),
        mcp: this.mcp.port > 0 ? { port: this.mcp.port, secret: this.mcp.secret } : undefined,
      });
      return;
    }

    if (!client.authed) {
      this.respond(client, req.rid, { ok: false, error: "unauthorized" });
      client.socket.end();
      return;
    }

    switch (req.op) {
      case "list":
        this.respond(client, req.rid, { ok: true, terminals: this.describeTerminals() });
        return;

      case "spawn": {
        const result = this.host.spawn({
          id: req.id,
          command: req.command,
          cwd: req.cwd,
          env: req.env,
          cols: req.cols,
          rows: req.rows,
        });
        if (result.success) {
          this.records.set(req.id, {
            startedAt: new Date().toISOString(),
            meta: req.meta,
            modes: new ModeTracker(),
            pid: result.pid,
          });
          this.updateIdleTimer();
        }
        this.respond(client, req.rid, { ok: result.success, error: result.error, pid: result.pid });
        return;
      }

      case "attach": {
        const buffered = this.host.getBufferedOutput(req.id);
        const exitCode = this.host.getExitCode(req.id);
        if (!buffered && exitCode === undefined) {
          this.respond(client, req.rid, { ok: false, error: `Terminal ${req.id} is not running` });
          return;
        }
        const modes = this.records.get(req.id)?.modes;
        const truncated = buffered?.truncated === true;
        if (req.rid !== undefined && buffered) {
          // A ring that has dropped its beginning no longer contains the
          // sequences that set the terminal's modes, so put them back first.
          let data = buffered.data;
          if (truncated && modes) {
            const preamble = modes.preamble();
            if (preamble.byteLength > 0) {
              data = new Uint8Array(preamble.byteLength + buffered.data.byteLength);
              data.set(preamble, 0);
              data.set(buffered.data, preamble.byteLength);
            }
          }
          this.sendTo(client, encodeReplayFrame(req.rid, buffered.seq, data));
        }
        const live = this.host.list().find((t) => t.id === req.id);
        this.respond(client, req.rid, {
          ok: true,
          seq: buffered?.seq ?? 0,
          running: !!live,
          exitCode,
          truncated,
          altScreen: modes?.altScreen === true,
          cols: live?.cols,
          rows: live?.rows,
        });
        return;
      }

      case "resize":
        this.host.resize(req.id, req.cols, req.rows);
        this.respond(client, req.rid, { ok: true });
        return;

      case "kill":
        this.host.kill(req.id);
        this.respond(client, req.rid, { ok: true });
        return;

      case "setMeta": {
        const record = this.records.get(req.id);
        if (record) record.meta = req.meta;
        this.respond(client, req.rid, { ok: !!record });
        return;
      }

      case "mcpUpstream":
        this.mcp.setUpstream({ port: req.port, token: req.token });
        this.mcpUpstreamClient = client;
        this.respond(client, req.rid, { ok: true });
        return;

      case "hooks": {
        const after = typeof req.after === "number" ? req.after : 0;
        client.wantsHooks = true;
        const pending = this.hookJournal.filter((e) => e.n > after);
        this.respond(client, req.rid, {
          ok: true,
          last: this.hookCounter,
          events: pending.map((e) => ({
            n: e.n,
            payload: e.payload,
            attended: e.attended,
            ...(this.hookHistoryLost.has(e.pid) ? { historyLost: true } : {}),
          })),
        });
        return;
      }

      case "hooksSeen": {
        const upTo = typeof req.upTo === "number" ? req.upTo : 0;
        for (const e of this.hookJournal) if (e.n <= upTo) e.attended = true;
        this.respond(client, req.rid, { ok: true });
        return;
      }

      case "hookNote":
        if (typeof req.payload === "string" && req.payload.length <= MAX_HOOK_PAYLOAD_BYTES) {
          this.recordHookEvent(req.payload);
        }
        this.respond(client, req.rid, { ok: true });
        return;

      case "shutdown":
        if (req.killAll) {
          void this.killAllAndWait().then((remaining) => {
            this.respond(client, req.rid, { ok: true, remaining });
            this.stop();
          });
        } else {
          this.respond(client, req.rid, { ok: true, remaining: this.host.size });
          if (this.host.size === 0) this.stop();
        }
        return;

      default:
        this.respond(client, (req as { rid?: number }).rid, {
          ok: false,
          error: `unknown op ${(req as { op?: string }).op}`,
        });
    }
  }

  private describeTerminals(): TerminalDescriptor[] {
    return this.host.list().map((t) => {
      const record = this.records.get(t.id);
      return {
        ...t,
        startedAt: record?.startedAt ?? "",
        meta: record?.meta,
      };
    });
  }

  /**
   * Hang up every terminal, then SIGKILL whatever is still alive after a
   * grace period. Each PTY child leads its own session, so signalling the
   * negative pid reaches everything it started in that process group.
   * Resolves with the number of terminals that would not die.
   */
  private async killAllAndWait(): Promise<number> {
    const targets = this.host.list().map((t) => ({ id: t.id, pid: t.pid }));
    this.host.killAll();
    const deadline = Date.now() + KILL_GRACE_MS;
    while (this.host.size > 0 && Date.now() < deadline) {
      await Bun.sleep(25);
    }
    const alive = new Set(this.host.list().map((t) => t.id));
    for (const { id, pid } of targets) {
      // The process group outlives its leader while anything is left in it,
      // and its id cannot be reused meanwhile, so the group is always safe
      // to signal. The bare pid of a terminal that already exited is not: it
      // may belong to an unrelated process by now.
      for (const target of alive.has(id) ? [-pid, pid] : [-pid]) {
        try {
          process.kill(target, "SIGKILL");
        } catch {
          // Already gone
        }
      }
    }
    const hardDeadline = Date.now() + 1_000;
    while (this.host.size > 0 && Date.now() < hardDeadline) {
      await Bun.sleep(25);
    }
    return this.host.size;
  }

  private handleClose(client: Client | undefined): void {
    if (!client || !this.clients.delete(client)) return;
    if (client.helloTimer) clearTimeout(client.helloTimer);
    if (this.mcpUpstreamClient === client) {
      this.mcpUpstreamClient = null;
      this.mcp.setUpstream(null);
    }
    const hasAuthedClient = Array.from(this.clients).some((c) => c.authed);
    if (client.authed && !hasAuthedClient && this.disconnectPolicy === "kill" && this.host.size > 0) {
      console.log(`[ptyd] last client left; stopping ${this.host.size} terminal(s)`);
      void this.killAllAndWait().then(() => this.updateIdleTimer());
    }
    this.updateIdleTimer();
  }

  private updateIdleTimer(): void {
    if (this.stopped) return;
    const idle = this.clients.size === 0 && this.host.size === 0;
    if (!idle) {
      if (this.idleTimer) {
        clearTimeout(this.idleTimer);
        this.idleTimer = null;
      }
      return;
    }
    if (this.idleTimer) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.clients.size === 0 && this.host.size === 0) {
        console.log("[ptyd] idle; exiting");
        this.stop();
      }
    }, this.idleExitMs);
  }

  /** Stop every terminal and exit. Used for SIGTERM. */
  async terminate(): Promise<void> {
    await this.killAllAndWait();
    this.stop();
  }

  /** Release the socket, info file and lock. Does not touch terminals. */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    for (const client of this.clients) {
      try {
        client.socket.end();
      } catch {
        // Already closed
      }
    }
    this.clients.clear();
    try {
      this.server?.stop(true);
    } catch {
      // Already stopped
    }
    this.server = null;
    try {
      this.hookServer?.stop(true);
    } catch {
      // Already stopped
    }
    this.hookServer = null;
    this.mcp.stop();

    // If another daemon took the lock over (it judged this one dead), the
    // files at these paths are now its own.
    if (this.holdsLock && this.ownsLock()) {
      for (const file of [
        this.paths.socketPath,
        this.paths.hookSocketPath,
        this.paths.infoPath,
        this.paths.lockPath,
      ]) {
        try {
          unlinkSync(file);
        } catch {
          // Already removed
        }
      }
    }
    this.holdsLock = false;
    this.onStopped?.();
  }
}

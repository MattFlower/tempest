import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  readdirSync,
  statSync,
  truncateSync,
  unlinkSync,
} from "node:fs";
import { join, resolve } from "node:path";
import {
  daemonPaths,
  ensurePrivateDir,
  isPidAlive,
  type DaemonInfo,
  type DaemonPaths,
} from "../daemon/paths";
import {
  FRAME_JSON,
  FRAME_OUTPUT,
  FRAME_REPLAY,
  FrameDecoder,
  FrameWriter,
  PROTOCOL_VERSION,
  encodeInputFrame,
  encodeJsonFrame,
  type DaemonRequest,
  type DaemonResponse,
  type JournaledHookEvent,
  type DisconnectPolicy,
  type TerminalDescriptor,
} from "../daemon/protocol";
import {
  OutputRing,
  type ExitCallback,
  type PtySpawnParams,
  type PtySpawnResult,
  type RawOutputCallback,
} from "./pty-host";

// App-side client for tempest-ptyd. It mirrors each daemon terminal's pid,
// sequence number, recent output and exit code locally, so PtyManager's
// synchronous queries never wait on the socket.

const REQUEST_TIMEOUT_MS = 10_000;
const DAEMON_START_TIMEOUT_MS = 5_000;
/** A daemon that accepts the connection but never answers must not hold up launch for long. */
const HELLO_TIMEOUT_MS = 3_000;
/** After a daemon failed to come up, how long before another start is attempted. */
const START_RETRY_AFTER_MS = 60_000;
/** RIS: full terminal reset, sent ahead of a replay that replaces what the webview already drew. */
const TERMINAL_RESET = new Uint8Array([0x1b, 0x63]);
const MAX_LOG_BYTES = 5 * 1024 * 1024;
const MAX_EXITED_MIRRORS = 32;

/**
 * Locate the daemon script: the bundled single file in a packaged build, or
 * the built dist artifact / TypeScript entry when running from source.
 */
export function resolveDaemonScriptPath(baseDir: string = import.meta.dir): string | null {
  const candidates = [
    // Packaged Electrobun build: index.js and tempest-ptyd.js both live in Resources/app/bun/
    join(baseDir, "tempest-ptyd.js"),
    // Running from src/bun/ after `bun run build:daemon`
    resolve(baseDir, "../daemon/dist/tempest-ptyd.js"),
    // Running from src/bun/ directly (tests)
    resolve(baseDir, "../daemon/main.ts"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * Identify a daemon generation by protocol version and script contents, so
 * an app never talks to a daemon running different code under the same name.
 */
export function computeDaemonBuild(scriptPath: string): string {
  const hash = createHash("sha256").update(readFileSync(scriptPath)).digest("hex").slice(0, 12);
  return `p${PROTOCOL_VERSION}-${hash}`;
}

/**
 * Builds of the daemon that have published an info file in `dir`, other than
 * `currentBuild`. These are daemons started by an earlier version of the app
 * that may still hold terminals.
 */
export function discoverOtherDaemonBuilds(dir: string, currentBuild: string): string[] {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  const builds: string[] = [];
  for (const entry of entries) {
    const match = /^ptyd-(.+)\.json$/.exec(entry);
    if (match && match[1] !== currentBuild) builds.push(match[1]!);
  }
  return builds;
}

/**
 * Remove the files of a daemon that died without cleaning up (crash,
 * SIGKILL). Does nothing while the recorded pid is alive.
 */
export function pruneDeadDaemonFiles(dir: string, build: string): boolean {
  const paths = daemonPaths(dir, build);
  let pid = 0;
  try {
    pid = Number((JSON.parse(readFileSync(paths.infoPath, "utf-8")) as Partial<DaemonInfo>).pid);
  } catch {
    // Unreadable info file: treat as dead.
  }
  if (isPidAlive(pid)) return false;
  for (const file of [paths.infoPath, paths.socketPath, paths.hookSocketPath, paths.lockPath]) {
    try {
      unlinkSync(file);
    } catch {
      // Already removed
    }
  }
  return true;
}

export interface DaemonBackendOptions {
  /** Daemon state directory (already namespaced by channel). */
  dir: string;
  build: string;
  /** Script to run when the daemon has to be started. Null disables starting one. */
  scriptPath: string | null;
  /** Bun executable used to run the script. Defaults to this process's. */
  bunPath?: string;
  onDisconnect?: DisconnectPolicy;
  /** Passed to a daemon we start; mainly for tests. */
  idleExitMs?: number;
}

/**
 * `replayed`: the event comes from the daemon's journal, not live.
 * `attended`: an app was connected when it happened, or it has been replayed
 * to one since, so it has been shown before. Live events are attended.
 * `historyLost`: the journal no longer has this process's earliest events.
 */
export type HookCallback = (
  payload: string,
  replayed: boolean,
  attended: boolean,
  historyLost: boolean,
) => void;

interface Mirror {
  pid: number;
  ring: OutputRing;
  running: boolean;
  exitCode?: number;
  /** Adopted from a running daemon; the ring has not been fetched yet. */
  needsSync?: boolean;
  /**
   * Number of the newest chunk handed to output callbacks. The app numbers
   * what it forwards itself (always contiguous), independent of the daemon's
   * sequence, so a reconnect that skips output cannot leave a gap.
   */
  emitSeq: number;
  /** When the terminal was started (ms since the epoch). */
  startedAt: number;
  /** The connection was lost; live frames are ignored until a fresh replay arrives. */
  resync?: boolean;
}

/** What the app needs to know to repaint a terminal it found already running. */
export interface AdoptedTerminalState {
  /** The ring had dropped its oldest output; the replay starts mid-stream. */
  truncated: boolean;
  /** The program was on the alternate screen (a full-screen UI). */
  altScreen: boolean;
  /** Size the PTY had before the app attached. */
  cols?: number;
  rows?: number;
}

interface PendingRequest {
  resolve: (res: DaemonResponse) => void;
  timer: ReturnType<typeof setTimeout>;
  replay?: { seq: number; data: Uint8Array };
  /**
   * Runs synchronously when the response frame is decoded, before any later
   * frame in the same read. State that later frames depend on (a new
   * terminal's mirror, a replay) must be applied here, not after `await`.
   */
  apply?: (res: DaemonResponse) => void;
}

interface RequestOptions {
  apply?: (res: DaemonResponse) => void;
  timeoutMs?: number;
}

type DaemonSocket = { write(data: Uint8Array): number; end(): void };

export class DaemonBackend {
  private readonly paths: DaemonPaths;
  private readonly options: DaemonBackendOptions;
  private readonly mirrors = new Map<string, Mirror>();
  private exitedOrder: string[] = [];
  private outputCallbacks: RawOutputCallback[] = [];
  private exitCallbacks: ExitCallback[] = [];
  private hookCallbacks: HookCallback[] = [];
  /** Number of the newest hook event handed to callbacks. */
  private lastHookEvent = 0;
  /** The app has applied the first replay; later ones are confirmed on arrival. */
  private hooksConfirmed = false;
  /** Which daemon process `lastHookEvent` counts for; a new daemon numbers from 1 again. */
  private daemonIdentity: string | null = null;
  /** The handshake completed on the current socket. */
  private established = false;
  /** Ids the daemon reported in the latest handshake. */
  private helloTerminalIds = new Set<string>();
  /** Do not try to start a daemon again before this time. */
  private noStartUntil = 0;
  private syncs = new Map<string, Promise<AdoptedTerminalState | null>>();
  /** App-owned metadata of terminals found running at connect, as the daemon stored it. */
  private adoptedMeta = new Map<string, unknown>();
  /** The daemon's MCP front door: what agents it hosts are told to connect to. */
  private mcp: { port: number; secret: string } | null = null;
  /** The app's MCP server, re-announced to the daemon on every connect. */
  private mcpUpstream: { port: number; token: string } | null = null;
  /** Live hook events held back until the journal replay has been delivered. */
  private heldHookEvents: JournaledHookEvent[] | null = null;

  private socket: DaemonSocket | null = null;
  private writer: FrameWriter | null = null;
  private decoder = new FrameDecoder();
  private connecting: Promise<boolean> | null = null;
  private nextRid = 1;
  private pending = new Map<number, PendingRequest>();
  private closing = false;
  private readonly textEncoder = new TextEncoder();
  /**
   * Set when the daemon speaks a protocol this app does not. Its terminals
   * cannot be attached, only listed and stopped (the frozen core).
   */
  private incompatible: { protocol: number; terminals: TerminalDescriptor[] } | null = null;

  constructor(options: DaemonBackendOptions) {
    this.options = options;
    this.paths = daemonPaths(options.dir, options.build);
  }

  onOutput(cb: RawOutputCallback) {
    this.outputCallbacks.push(cb);
  }

  onExit(cb: ExitCallback) {
    this.exitCallbacks.push(cb);
  }

  /**
   * Hook events agents sent to the daemon. `replayed` is true for events
   * that happened before this connection (while the app was closed).
   */
  onHook(cb: HookCallback) {
    this.hookCallbacks.push(cb);
  }

  /**
   * MCP address and master secret to derive agents' tokens from, or null
   * when this daemon has no front door.
   */
  get mcpEndpoint(): { port: number; secret: string } | null {
    return this.connected && !this.incompatible ? this.mcp : null;
  }

  /**
   * Store app-owned metadata with a terminal. The daemon never reads it; it
   * hands it back to whichever app instance next connects.
   */
  setMeta(id: string, meta: unknown): void {
    if (!this.mirrors.get(id)?.running) return;
    this.post({ op: "setMeta", id, meta });
  }

  /** Add an app-side event to the daemon's hook journal (see `hookNote`). */
  noteHook(payload: string): void {
    this.post({ op: "hookNote", payload });
  }

  /**
   * Tell the daemon the replayed hook events have been applied, so the next
   * app to connect gets them as history. Call once the app has acted on the
   * replay; later replays (after a reconnect) are confirmed as they arrive.
   */
  confirmHooksSeen(): void {
    this.hooksConfirmed = true;
    if (this.connected && this.lastHookEvent > 0) {
      this.post({ op: "hooksSeen", upTo: this.lastHookEvent });
    }
  }

  /** Metadata of terminals that were already running when this client connected. */
  adoptedTerminalMeta(): Array<{ id: string; meta: unknown }> {
    return Array.from(this.adoptedMeta, ([id, meta]) => ({ id, meta })).filter((t) =>
      this.isRunning(t.id),
    );
  }

  /** Point the daemon's MCP front door at the app's MCP server. */
  setMcpUpstream(port: number, token: string): void {
    this.mcpUpstream = { port, token };
    if (this.connected && !this.incompatible) this.post({ op: "mcpUpstream", port, token });
  }

  /** Socket path to hand to agents hosted by this daemon. */
  get hookSocketPath(): string {
    return this.paths.hookSocketPath;
  }

  get connected(): boolean {
    return this.established;
  }

  /**
   * Connect to the daemon for this build, starting it first when
   * `startIfMissing` is set. Never throws; false means "use the in-process
   * fallback".
   */
  async ensureConnected(startIfMissing: boolean): Promise<boolean> {
    if (this.established) return true;
    if (this.closing) return false;
    if (this.connecting) {
      // An attempt in flight may be one that does not start a daemon (a
      // reconnect, or adoption at launch); if it fails, make our own.
      if (await this.connecting) return true;
      if (!startIfMissing || this.closing) return false;
      return this.ensureConnected(startIfMissing);
    }
    return this.track(this.connect(startIfMissing));
  }

  private track(attempt: Promise<boolean>): Promise<boolean> {
    const tracked: Promise<boolean> = attempt
      .catch((err) => {
        console.warn("[pty-daemon] connect failed:", err);
        return false;
      })
      .finally(() => {
        if (this.connecting === tracked) this.connecting = null;
      });
    this.connecting = tracked;
    return tracked;
  }

  private async connect(startIfMissing: boolean): Promise<boolean> {
    if (await this.tryConnect()) return true;
    if (!startIfMissing || !this.options.scriptPath) return false;
    // A daemon that would not start a moment ago will not start now either;
    // do not make every new terminal wait for it.
    if (Date.now() < this.noStartUntil) return false;

    this.startDaemon();
    const deadline = Date.now() + DAEMON_START_TIMEOUT_MS;
    while (Date.now() < deadline) {
      await Bun.sleep(50);
      if (await this.tryConnect()) return true;
    }
    this.noStartUntil = Date.now() + START_RETRY_AFTER_MS;
    console.warn(`[pty-daemon] daemon did not come up; see ${this.paths.logPath}`);
    return false;
  }

  private readInfo(): DaemonInfo | null {
    try {
      const info = JSON.parse(readFileSync(this.paths.infoPath, "utf-8")) as Partial<DaemonInfo>;
      if (typeof info.token !== "string" || typeof info.socketPath !== "string") return null;
      return info as DaemonInfo;
    } catch {
      return null;
    }
  }

  private async tryConnect(): Promise<boolean> {
    const info = this.readInfo();
    if (!info) return false;

    const self = this;
    let socket: DaemonSocket;
    try {
      socket = await Bun.connect({
        unix: info.socketPath,
        socket: {
          data(_socket, data) {
            self.handleData(data);
          },
          drain() {
            self.writer?.drain();
          },
          close(sock) {
            self.handleClose(sock);
          },
          error(sock, error) {
            console.warn("[pty-daemon] socket error:", error);
            self.handleClose(sock);
          },
        },
      });
    } catch {
      return false;
    }

    this.socket = socket;
    this.writer = new FrameWriter(socket);
    this.decoder = new FrameDecoder();

    this.incompatible = null;
    const hello = await this.request(
      {
        op: "hello",
        protocol: PROTOCOL_VERSION,
        token: info.token,
        client: { pid: process.pid },
        onDisconnect: this.options.onDisconnect ?? "kill",
      },
      { timeoutMs: HELLO_TIMEOUT_MS },
    );
    if (this.socket !== socket) return false;
    if (!hello.ok) {
      console.warn(`[pty-daemon] handshake rejected: ${hello.error}`);
      this.dropSocket(socket);
      return false;
    }
    if (hello.protocol !== PROTOCOL_VERSION) {
      // Stay connected: `list`, `kill` and `shutdown` never change, so these
      // terminals can still be shown and stopped. They are not adopted.
      const terminals = (hello.terminals as TerminalDescriptor[] | undefined) ?? [];
      this.incompatible = { protocol: Number(hello.protocol), terminals };
      this.established = true;
      console.warn(
        `[pty-daemon] daemon ${this.options.build} speaks protocol ${String(hello.protocol)}; ` +
          `${terminals.length} terminal(s) can be stopped but not attached`,
      );
      return true;
    }

    // A different daemon process numbers its hook events from 1 again.
    const identity = `${info.pid}:${info.startedAt}`;
    if (identity !== this.daemonIdentity) {
      this.daemonIdentity = identity;
      this.lastHookEvent = 0;
    }
    const held = (hello.terminals as TerminalDescriptor[] | undefined) ?? [];
    this.helloTerminalIds = new Set(held.map((t) => t.id));
    for (const terminal of held) this.adopt(terminal);
    const mcp = hello.mcp as { port?: unknown; secret?: unknown } | undefined;
    this.mcp =
      typeof mcp?.port === "number" && typeof mcp.secret === "string"
        ? { port: mcp.port, secret: mcp.secret }
        : null;
    if (this.mcpUpstream) this.post({ op: "mcpUpstream", ...this.mcpUpstream });
    await this.replayHookJournal();
    if (this.socket !== socket) return false;
    this.established = true;
    console.log(`[pty-daemon] connected to daemon pid ${info.pid} (${this.options.build})`);
    return true;
  }

  /**
   * Deliver, in order, the hook events the daemon retained that this client
   * has not seen, then any that arrived meanwhile.
   */
  private async replayHookJournal(): Promise<void> {
    this.heldHookEvents = [];
    const res = await this.request({ op: "hooks", after: this.lastHookEvent });
    const held = this.heldHookEvents;
    this.heldHookEvents = null;
    if (res.ok) {
      for (const event of (res.events as JournaledHookEvent[] | undefined) ?? []) {
        this.deliverHook(event, true);
      }
    }
    for (const event of held) this.deliverHook(event, false);
    if (this.hooksConfirmed && this.lastHookEvent > 0) {
      this.post({ op: "hooksSeen", upTo: this.lastHookEvent });
    }
  }

  private deliverHook(event: JournaledHookEvent, replayed: boolean): void {
    if (event.n <= this.lastHookEvent) return;
    this.lastHookEvent = event.n;
    for (const cb of this.hookCallbacks) {
      try {
        cb(event.payload, replayed, replayed ? event.attended !== false : true, event.historyLost === true);
      } catch (err) {
        console.warn("[pty-daemon] hook callback failed:", err);
      }
    }
  }

  private startDaemon(): void {
    ensurePrivateDir(this.paths.dir);
    try {
      if (statSync(this.paths.logPath).size > MAX_LOG_BYTES) truncateSync(this.paths.logPath, 0);
    } catch {
      // No log yet
    }
    const logFd = openSync(this.paths.logPath, "a", 0o600);
    try {
      const args = [
        this.options.bunPath ?? process.execPath,
        this.options.scriptPath!,
        "--dir",
        this.options.dir,
        "--build",
        this.options.build,
      ];
      if (this.options.idleExitMs !== undefined) {
        args.push("--idle-ms", String(this.options.idleExitMs));
      }
      // `detached` puts the daemon in its own process group and session so it
      // is not signalled with the app and is reparented to launchd when the
      // app exits. It runs under the app's bundled Bun.
      const proc = Bun.spawn(args, {
        detached: true,
        stdio: ["ignore", logFd, logFd],
        env: process.env,
      });
      proc.unref();
      console.log(`[pty-daemon] started daemon pid ${proc.pid}`);
    } finally {
      closeSync(logFd);
    }
  }

  get build(): string {
    return this.options.build;
  }

  /** Terminals held by a daemon whose protocol this app cannot speak. */
  incompatibleTerminals(): TerminalDescriptor[] {
    return this.incompatible?.terminals ?? [];
  }

  get isIncompatible(): boolean {
    return this.incompatible !== null;
  }

  /** Start mirroring a terminal the daemon already holds. */
  private adopt(terminal: TerminalDescriptor): void {
    if (this.mirrors.get(terminal.id)?.running) return;
    const ring = new OutputRing();
    ring.seq = terminal.seq;
    this.forgetExited(terminal.id);
    this.mirrors.set(terminal.id, {
      pid: terminal.pid,
      ring,
      running: true,
      needsSync: true,
      emitSeq: 0,
      startedAt: Date.parse(terminal.startedAt) || Date.now(),
    });
    if (terminal.meta !== undefined) this.adoptedMeta.set(terminal.id, terminal.meta);
  }

  private request(req: DaemonRequest, options: RequestOptions = {}): Promise<DaemonResponse> {
    return new Promise<DaemonResponse>((resolvePromise) => {
      const writer = this.writer;
      if (!writer) {
        resolvePromise({ t: "res", rid: 0, ok: false, error: "not connected", transport: true });
        return;
      }
      const rid = this.nextRid++;
      const timer = setTimeout(() => {
        this.pending.delete(rid);
        resolvePromise({ t: "res", rid, ok: false, error: "daemon request timed out", transport: true });
      }, options.timeoutMs ?? REQUEST_TIMEOUT_MS);
      this.pending.set(rid, { resolve: resolvePromise, timer, apply: options.apply });
      writer.send(encodeJsonFrame({ t: "req", rid, ...req }));
    });
  }

  private post(req: DaemonRequest): void {
    this.writer?.send(encodeJsonFrame({ t: "req", ...req }));
  }

  private handleData(data: Uint8Array): void {
    let frames;
    try {
      frames = this.decoder.push(data);
    } catch (err) {
      console.warn("[pty-daemon] malformed stream from daemon:", err);
      const socket = this.socket;
      if (socket) this.dropSocket(socket);
      return;
    }
    for (const frame of frames) {
      if (frame.type === FRAME_OUTPUT) {
        const mirror = this.mirrors.get(frame.id);
        if (!mirror || mirror.resync) continue;
        // A replay may already cover this chunk.
        if (frame.seq <= mirror.ring.seq) continue;
        mirror.ring.append(frame.data, frame.seq);
        this.emit(frame.id, mirror, frame.data);
      } else if (frame.type === FRAME_REPLAY) {
        const pending = this.pending.get(frame.rid);
        if (pending) pending.replay = { seq: frame.seq, data: frame.data };
      } else if (frame.type === FRAME_JSON) {
        const message = frame.message;
        if (message.t === "res") {
          const pending = this.pending.get(message.rid);
          if (!pending) continue;
          this.pending.delete(message.rid);
          clearTimeout(pending.timer);
          if (pending.replay) message.replay = pending.replay;
          try {
            pending.apply?.(message);
          } catch (err) {
            console.warn("[pty-daemon] failed to apply daemon response:", err);
          }
          pending.resolve(message);
        } else if (message.t === "ev" && message.ev === "exit") {
          this.markExited(message.id, message.code);
        } else if (message.t === "ev" && message.ev === "hook") {
          const event = { n: message.n, payload: message.payload };
          if (this.heldHookEvents) this.heldHookEvents.push(event);
          else this.deliverHook(event, false);
        }
      }
    }
  }

  private emit(id: string, mirror: Mirror, data: Uint8Array): void {
    const seq = ++mirror.emitSeq;
    for (const cb of this.outputCallbacks) cb(id, data, seq);
  }

  private markExited(id: string, code: number): void {
    const mirror = this.mirrors.get(id);
    if (!mirror || !mirror.running) return;
    mirror.running = false;
    mirror.exitCode = code;
    this.exitedOrder.push(id);
    while (this.exitedOrder.length > MAX_EXITED_MIRRORS) {
      const oldest = this.exitedOrder.shift();
      if (oldest && !this.mirrors.get(oldest)?.running) this.mirrors.delete(oldest);
    }
    for (const cb of this.exitCallbacks) cb(id, code);
  }

  private forgetExited(id: string): void {
    this.exitedOrder = this.exitedOrder.filter((x) => x !== id);
  }

  private dropSocket(socket: DaemonSocket): void {
    try {
      socket.end();
    } catch {
      // Already closed
    }
    this.handleClose(socket);
  }

  private handleClose(socket: DaemonSocket): void {
    if (this.socket !== socket) return;
    this.socket = null;
    this.writer = null;
    for (const [rid, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.resolve({ t: "res", rid, ok: false, error: "daemon connection closed", transport: true });
    }
    this.pending.clear();
    const wasEstablished = this.established;
    this.established = false;
    // A socket that never finished its handshake is the business of whoever
    // was connecting it.
    if (this.closing || !wasEstablished) return;

    // The daemon may well be alive (it drops a client that falls too far
    // behind) and still hold every terminal, so try once to get back to it
    // before reporting anything as exited.
    console.warn("[pty-daemon] lost connection to daemon; reconnecting");
    for (const mirror of this.mirrors.values()) {
      if (mirror.running) mirror.resync = true;
    }
    void this.track(this.reconnect());
  }

  private async reconnect(): Promise<boolean> {
    const ok = (await this.tryConnect().catch(() => false)) && !this.incompatible;
    for (const [id, mirror] of this.mirrors) {
      if (!mirror.running || !mirror.resync) continue;
      if (!ok || !this.helloTerminalIds.has(id)) {
        // The daemon is gone, or the terminal ended while we were away.
        mirror.resync = false;
        this.markExited(id, -1);
        continue;
      }
      void this.fetchReplay(id, mirror, "ifMissed");
    }
    if (!ok) console.warn("[pty-daemon] daemon is gone; its terminals are reported as exited");
    return ok;
  }

  /**
   * Fetch the daemon's ring for a terminal into its mirror. `emit` says
   * whether the replay is also pushed to output callbacks (after a terminal
   * reset): never, when output was missed, or always.
   */
  private async fetchReplay(
    id: string,
    mirror: Mirror,
    emit: "never" | "ifMissed" | "always",
  ): Promise<AdoptedTerminalState | null> {
    let state: AdoptedTerminalState | null = null;
    await this.request(
      { op: "attach", id },
      {
        apply: (res) => {
          mirror.resync = false;
          if (!res.ok) return;
          const replay = res.replay as { seq: number; data: Uint8Array } | undefined;
          const truncated = res.truncated === true;
          const missed = !!replay && replay.seq > mirror.ring.seq;
          // Live frames may have raced ahead of the snapshot; keep whichever is newer.
          if (replay && replay.seq >= mirror.ring.seq) {
            mirror.ring.reset(replay.data, replay.seq, truncated);
          }
          state = {
            truncated,
            altScreen: res.altScreen === true,
            cols: typeof res.cols === "number" ? res.cols : undefined,
            rows: typeof res.rows === "number" ? res.rows : undefined,
          };
          if (!replay || emit === "never" || (emit === "ifMissed" && !missed)) return;
          const data = new Uint8Array(TERMINAL_RESET.byteLength + replay.data.byteLength);
          data.set(TERMINAL_RESET, 0);
          data.set(replay.data, TERMINAL_RESET.byteLength);
          this.emit(id, mirror, data);
          // A full-screen program whose earlier output is gone only repaints
          // when its size changes.
          if (state.altScreen && truncated && state.cols && state.rows && state.rows > 1) {
            this.post({ op: "resize", id, cols: state.cols, rows: state.rows - 1 });
            this.post({ op: "resize", id, cols: state.cols, rows: state.rows });
          }
        },
      },
    );
    mirror.resync = false;
    return state;
  }

  /**
   * `sent` on a transport failure means the request may have reached the
   * daemon: the terminal could be running there (see `recoverSpawn`).
   */
  async spawn(
    params: PtySpawnParams,
  ): Promise<PtySpawnResult & { transport?: boolean; sent?: boolean }> {
    if (this.incompatible) {
      return { success: false, error: "daemon protocol mismatch", transport: true };
    }
    const sent = this.writer !== null;
    const res = await this.request(
      { op: "spawn", ...params },
      {
        // The terminal's first output, even its exit, can follow the
        // response in the same read.
        apply: (r) => {
          if (!r.ok) return;
          this.forgetExited(params.id);
          this.mirrors.set(params.id, {
            pid: Number(r.pid),
            ring: new OutputRing(),
            running: true,
            emitSeq: 0,
            startedAt: Date.now(),
          });
        },
      },
    );
    if (!res.ok) {
      const transport = res.transport === true;
      return { success: false, error: res.error ?? "spawn failed", transport, sent: transport && sent };
    }
    return { success: true, pid: Number(res.pid) };
  }

  /**
   * After a spawn whose outcome is unknown (the connection dropped or the
   * request timed out), find out whether the daemon started the terminal. If
   * it did, take it over and push what it has printed so far; null means the
   * daemon does not have it (or cannot be reached).
   */
  async recoverSpawn(id: string): Promise<PtySpawnResult | null> {
    if (!(await this.ensureConnected(false)) || this.incompatible) return null;
    let mirror = this.mirrors.get(id);
    if (!mirror?.running) {
      const terminal = (await this.listTerminals()).find((t) => t.id === id);
      if (!terminal) return null;
      this.adopt(terminal);
      mirror = this.mirrors.get(id);
      if (!mirror?.running) return null;
    }
    mirror.needsSync = false;
    await this.fetchReplay(id, mirror, "always");
    return { success: true, pid: mirror.pid };
  }

  /**
   * Fetch the daemon's ring for a terminal that was already running when we
   * connected, so the local mirror can serve a replay. Resolves with the
   * terminal's state the first time, and null when there was nothing to do.
   */
  async syncAdopted(id: string): Promise<AdoptedTerminalState | null> {
    const inFlight = this.syncs.get(id);
    if (inFlight) {
      // Someone else is fetching the ring; wait so the caller reads it whole.
      await inFlight;
      return null;
    }
    const mirror = this.mirrors.get(id);
    if (!mirror?.needsSync) return null;
    mirror.needsSync = false;
    const sync = this.fetchReplay(id, mirror, "never");
    this.syncs.set(id, sync);
    try {
      return await sync;
    } finally {
      this.syncs.delete(id);
    }
  }

  write(id: string, data: string): void {
    if (!this.writer || !this.mirrors.get(id)?.running) return;
    this.writer.send(encodeInputFrame(id, this.textEncoder.encode(data)));
  }

  resize(id: string, cols: number, rows: number): void {
    if (!this.mirrors.get(id)?.running) return;
    this.post({ op: "resize", id, cols, rows });
  }

  kill(id: string): void {
    if (!this.mirrors.get(id)?.running) return;
    this.post({ op: "kill", id });
  }

  killAll(): void {
    for (const [id, mirror] of this.mirrors) {
      if (mirror.running) this.post({ op: "kill", id });
    }
  }

  /** Whether this backend knows the terminal, running or recently exited. */
  owns(id: string): boolean {
    return this.mirrors.has(id);
  }

  isRunning(id: string): boolean {
    return this.mirrors.get(id)?.running === true;
  }

  getPid(id: string): number | undefined {
    const mirror = this.mirrors.get(id);
    return mirror?.running ? mirror.pid : undefined;
  }

  getStartedAt(id: string): number | undefined {
    return this.mirrors.get(id)?.startedAt;
  }

  findTerminalByPid(pid: number): string | undefined {
    for (const [id, mirror] of this.mirrors) {
      if (mirror.running && mirror.pid === pid) return id;
    }
    return undefined;
  }

  getExitCode(id: string): number | undefined {
    return this.mirrors.get(id)?.exitCode;
  }

  getBufferedOutput(id: string): { data: Uint8Array; seq: number } | null {
    const mirror = this.mirrors.get(id);
    if (!mirror) return null;
    return { data: mirror.ring.snapshot(), seq: mirror.emitSeq };
  }

  runningIds(): string[] {
    return Array.from(this.mirrors)
      .filter(([, mirror]) => mirror.running)
      .map(([id]) => id);
  }

  /**
   * Ask the daemon what it is hosting. Uses only the protocol's frozen core,
   * so it works against a daemon of any version.
   */
  async listTerminals(): Promise<TerminalDescriptor[]> {
    const res = await this.request({ op: "list" });
    return res.ok ? ((res.terminals as TerminalDescriptor[] | undefined) ?? []) : [];
  }

  /** Stop one terminal by id, whether or not this client mirrors it (frozen core). */
  async stopTerminal(id: string): Promise<boolean> {
    const res = await this.request({ op: "kill", id });
    return res.ok;
  }

  /**
   * Ask the daemon to stop every terminal and exit. Resolves once it has
   * confirmed, with the number of terminals it could not stop.
   */
  async shutdownDaemon(): Promise<number> {
    if (!this.writer) return 0;
    const res = await this.request({ op: "shutdown", killAll: true });
    return res.ok ? Number(res.remaining ?? 0) : -1;
  }

  /** Drop the connection without reporting terminals as exited. */
  close(): void {
    this.closing = true;
    const socket = this.socket;
    if (socket) this.dropSocket(socket);
  }
}

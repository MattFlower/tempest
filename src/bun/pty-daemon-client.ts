import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  statSync,
  truncateSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { daemonPaths, ensurePrivateDir, type DaemonInfo, type DaemonPaths } from "../daemon/paths";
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

interface Mirror {
  pid: number;
  ring: OutputRing;
  running: boolean;
  exitCode?: number;
  /** Adopted from a running daemon; the ring has not been fetched yet. */
  needsSync?: boolean;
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
}

type DaemonSocket = { write(data: Uint8Array): number; end(): void };

export class DaemonBackend {
  private readonly paths: DaemonPaths;
  private readonly options: DaemonBackendOptions;
  private readonly mirrors = new Map<string, Mirror>();
  private exitedOrder: string[] = [];
  private outputCallbacks: RawOutputCallback[] = [];
  private exitCallbacks: ExitCallback[] = [];

  private socket: DaemonSocket | null = null;
  private writer: FrameWriter | null = null;
  private decoder = new FrameDecoder();
  private connecting: Promise<boolean> | null = null;
  private nextRid = 1;
  private pending = new Map<number, PendingRequest>();
  private closing = false;
  private readonly textEncoder = new TextEncoder();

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

  get connected(): boolean {
    return this.socket !== null;
  }

  /**
   * Connect to the daemon for this build, starting it first when
   * `startIfMissing` is set. Never throws; false means "use the in-process
   * fallback".
   */
  ensureConnected(startIfMissing: boolean): Promise<boolean> {
    if (this.socket) return Promise.resolve(true);
    if (this.closing) return Promise.resolve(false);
    if (!this.connecting) {
      this.connecting = this.connect(startIfMissing)
        .catch((err) => {
          console.warn("[pty-daemon] connect failed:", err);
          return false;
        })
        .finally(() => {
          this.connecting = null;
        });
    }
    return this.connecting;
  }

  private async connect(startIfMissing: boolean): Promise<boolean> {
    if (await this.tryConnect()) return true;
    if (!startIfMissing || !this.options.scriptPath) return false;

    this.startDaemon();
    const deadline = Date.now() + DAEMON_START_TIMEOUT_MS;
    while (Date.now() < deadline) {
      await Bun.sleep(50);
      if (await this.tryConnect()) return true;
    }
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

    const hello = await this.request({
      op: "hello",
      protocol: PROTOCOL_VERSION,
      token: info.token,
      client: { pid: process.pid },
      onDisconnect: this.options.onDisconnect ?? "kill",
    });
    if (!hello.ok || hello.protocol !== PROTOCOL_VERSION) {
      console.warn(
        `[pty-daemon] handshake rejected: ${hello.error ?? `protocol ${String(hello.protocol)}`}`,
      );
      this.dropSocket(socket);
      return false;
    }

    for (const terminal of (hello.terminals as TerminalDescriptor[] | undefined) ?? []) {
      this.adopt(terminal);
    }
    console.log(`[pty-daemon] connected to daemon pid ${info.pid} (${this.options.build})`);
    return true;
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

  /** Start mirroring a terminal the daemon already holds. */
  private adopt(terminal: TerminalDescriptor): void {
    if (this.mirrors.get(terminal.id)?.running) return;
    const ring = new OutputRing();
    ring.seq = terminal.seq;
    this.forgetExited(terminal.id);
    this.mirrors.set(terminal.id, { pid: terminal.pid, ring, running: true, needsSync: true });
  }

  private request(req: DaemonRequest): Promise<DaemonResponse> {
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
      }, REQUEST_TIMEOUT_MS);
      this.pending.set(rid, { resolve: resolvePromise, timer });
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
        if (!mirror) continue;
        // A replay may already cover this chunk.
        if (frame.seq <= mirror.ring.seq) continue;
        mirror.ring.append(frame.data, frame.seq);
        for (const cb of this.outputCallbacks) cb(frame.id, frame.data, frame.seq);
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
          pending.resolve(message);
        } else if (message.t === "ev" && message.ev === "exit") {
          this.markExited(message.id, message.code);
        }
      }
    }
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
    if (this.closing) return;

    // The daemon held the PTY masters; with the connection gone we can no
    // longer reach those terminals, so report them as exited.
    console.warn("[pty-daemon] lost connection to daemon");
    for (const [id, mirror] of this.mirrors) {
      if (mirror.running) this.markExited(id, -1);
    }
  }

  async spawn(params: PtySpawnParams): Promise<PtySpawnResult & { transport?: boolean }> {
    const res = await this.request({ op: "spawn", ...params });
    if (!res.ok) {
      return { success: false, error: res.error ?? "spawn failed", transport: res.transport === true };
    }
    const pid = Number(res.pid);
    this.forgetExited(params.id);
    this.mirrors.set(params.id, { pid, ring: new OutputRing(), running: true });
    return { success: true, pid };
  }

  /**
   * Fetch the daemon's ring for a terminal that was already running when we
   * connected, so the local mirror can serve a replay. Resolves with the
   * terminal's state the first time, and null when there was nothing to do.
   */
  async syncAdopted(id: string): Promise<AdoptedTerminalState | null> {
    const mirror = this.mirrors.get(id);
    if (!mirror?.needsSync) return null;
    mirror.needsSync = false;
    const res = await this.request({ op: "attach", id });
    if (!res.ok) return null;
    const replay = res.replay as { seq: number; data: Uint8Array } | undefined;
    const truncated = res.truncated === true;
    // Live frames may have raced ahead of the snapshot; keep whichever is newer.
    if (replay && replay.seq >= mirror.ring.seq) mirror.ring.reset(replay.data, replay.seq, truncated);
    return {
      truncated,
      altScreen: res.altScreen === true,
      cols: typeof res.cols === "number" ? res.cols : undefined,
      rows: typeof res.rows === "number" ? res.rows : undefined,
    };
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
    return { data: mirror.ring.snapshot(), seq: mirror.ring.seq };
  }

  runningIds(): string[] {
    return Array.from(this.mirrors)
      .filter(([, mirror]) => mirror.running)
      .map(([id]) => id);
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

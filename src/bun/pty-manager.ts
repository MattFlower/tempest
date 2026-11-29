import { statSync } from "node:fs";

interface PtyInstance {
  id: string;
  proc: ReturnType<typeof Bun.spawn>;
}

interface OutputRingBuffer {
  chunks: Uint8Array[];
  totalBytes: number;
  seq: number;
}

const MAX_RING_BUFFER_BYTES = 512 * 1024;
const MAX_EXITED_RING_BUFFERS = 32;

type OutputCallback = (id: string, data: string, seq: number) => void;
type ExitCallback = (id: string, exitCode: number) => void;

function prependPathDir(currentPath: string | undefined, dir: string): string {
  const base = currentPath && currentPath.length > 0
    ? currentPath
    : "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";
  const parts = base.split(":").filter(Boolean);
  if (parts.includes(dir)) return base;
  return `${dir}:${base}`;
}

export class PtyManager {
  private terminals = new Map<string, PtyInstance>();
  private outputCallbacks: OutputCallback[] = [];
  private exitCallbacks: ExitCallback[] = [];

  // Microtask-based coalescing: batch all synchronous PTY output within
  // a single event loop tick (~0ms added latency).
  private outputBuffers = new Map<string, Uint8Array[]>();
  private pendingFlush = new Set<string>();

  // Sequence counter per terminal for ordered delivery
  private seqCounters = new Map<string, number>();
  // Terminals that have been asked to terminate but haven't emitted onExit yet.
  private terminating = new Set<string>();

  // Bounded raw output ring buffer per terminal so backend-started PTYs can
  // replay early bytes on webview attach and serve fallback reads.
  private ringBuffers = new Map<string, OutputRingBuffer>();
  private exitedCodes = new Map<string, number>();
  private exitedBufferOrder: string[] = [];

  private extraPathDir: string | null = null;
  private defaultEnvProvider: (() => Record<string, string>) | null = null;

  setExtraPathDir(dir: string | null): void {
    this.extraPathDir = dir;
  }

  setDefaultEnvProvider(provider: (() => Record<string, string>) | null): void {
    this.defaultEnvProvider = provider;
  }

  onOutput(cb: OutputCallback) {
    this.outputCallbacks.push(cb);
  }

  onExit(cb: ExitCallback) {
    this.exitCallbacks.push(cb);
  }

  private appendRingBuffer(id: string, data: Uint8Array, seq: number): void {
    let ring = this.ringBuffers.get(id);
    if (!ring) {
      ring = { chunks: [], totalBytes: 0, seq };
      this.ringBuffers.set(id, ring);
    }
    ring.chunks.push(data);
    ring.totalBytes += data.byteLength;
    ring.seq = seq;

    while (ring.totalBytes > MAX_RING_BUFFER_BYTES && ring.chunks.length > 1) {
      const removed = ring.chunks.shift()!;
      ring.totalBytes -= removed.byteLength;
    }
    if (ring.totalBytes > MAX_RING_BUFFER_BYTES && ring.chunks.length === 1) {
      const only = ring.chunks[0]!;
      ring.chunks[0] = only.slice(only.byteLength - MAX_RING_BUFFER_BYTES);
      ring.totalBytes = ring.chunks[0]!.byteLength;
    }
  }

  /** Return the exit code of a recently exited terminal (if still retained). */
  getExitCode(id: string): number | undefined {
    return this.exitedCodes.get(id);
  }

  /** Return all buffered raw PTY bytes + the latest sequence number for a terminal. */
  getBufferedOutput(id: string): { data: Uint8Array; seq: number } | null {
    // Flush any queued microtask output first so replay + seq are exact.
    if (this.pendingFlush.has(id)) {
      this.flushOutput(id);
    }
    const ring = this.ringBuffers.get(id);
    if (!ring) {
      if (this.terminals.has(id)) {
        return { data: new Uint8Array(0), seq: this.seqCounters.get(id) ?? 0 };
      }
      return null;
    }
    const merged = new Uint8Array(ring.totalBytes);
    let offset = 0;
    for (const chunk of ring.chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return { data: merged, seq: ring.seq };
  }

  private emitOutput(id: string, data: Uint8Array | string) {
    const chunk =
      typeof data === "string" ? new TextEncoder().encode(data) : data;
    const existing = this.outputBuffers.get(id) || [];
    existing.push(chunk);
    this.outputBuffers.set(id, existing);

    if (!this.pendingFlush.has(id)) {
      this.pendingFlush.add(id);
      queueMicrotask(() => {
        this.flushOutput(id);
      });
    }
  }

  private flushOutput(id: string) {
    this.pendingFlush.delete(id);
    const chunks = this.outputBuffers.get(id);
    if (chunks && chunks.length > 0) {
      this.outputBuffers.delete(id);

      const totalLen = chunks.reduce((sum, c) => sum + c.byteLength, 0);
      const merged = new Uint8Array(totalLen);
      let offset = 0;
      for (const c of chunks) {
        merged.set(c, offset);
        offset += c.byteLength;
      }

      const b64 = Buffer.from(merged).toString("base64");

      const seq = (this.seqCounters.get(id) ?? 0) + 1;
      this.seqCounters.set(id, seq);
      this.appendRingBuffer(id, merged, seq);

      for (const cb of this.outputCallbacks) {
        cb(id, b64, seq);
      }
    }
  }

  create(params: {
    id: string;
    command: string[];
    cwd: string;
    env?: Record<string, string | undefined>;
    cols: number;
    rows: number;
  }): { success: boolean; error?: string } {
    if (this.terminating.has(params.id)) {
      return { success: false, error: `Terminal ${params.id} is shutting down` };
    }
    if (this.terminals.has(params.id)) {
      return { success: false, error: `Terminal ${params.id} already exists` };
    }

    try {
      try {
        const stat = statSync(params.cwd);
        if (!stat.isDirectory()) {
          return { success: false, error: `cwd is not a directory: ${params.cwd}` };
        }
      } catch {
        return { success: false, error: `cwd does not exist: ${params.cwd}` };
      }
      const id = params.id;
      this.seqCounters.set(id, 0);
      this.ringBuffers.delete(id);
      this.exitedCodes.delete(id);
      this.exitedBufferOrder = this.exitedBufferOrder.filter((x) => x !== id);

      const defaultEnv = this.defaultEnvProvider ? this.defaultEnvProvider() : {};
      const mergedEnv: Record<string, string | undefined> = {
        ...process.env,
        TERM: "xterm-256color",
        COLORTERM: "truecolor",
        TERM_PROGRAM: "tempest",
        TERM_PROGRAM_VERSION: "0.24.0",
        // Clear terminal-specific env vars so shells and CLI tools don't
        // activate integrations for features xterm.js doesn't support.
        // These cause OSC/DCS sequences that leak as stray characters.
        GHOSTTY_RESOURCES_DIR: "",
        GHOSTTY_SHELL_INTEGRATION_NO_SUDO: "",
        GHOSTTY_BIN_DIR: "",
        ITERM_SESSION_ID: "",
        ITERM_PROFILE: "",
        TERM_SESSION_ID: "",
        LC_TERMINAL: "",
        LC_TERMINAL_VERSION: "",
        VTE_VERSION: "",
        WT_SESSION: "",
        WT_PROFILE_ID: "",
        KONSOLE_DBUS_SESSION: "",
        KONSOLE_VERSION: "",
        ...defaultEnv,
        ...params.env,
      };
      for (const [k, v] of Object.entries(mergedEnv)) {
        if (v === undefined) delete mergedEnv[k];
      }
      if (this.extraPathDir) {
        mergedEnv.PATH = prependPathDir(mergedEnv.PATH, this.extraPathDir);
      }

      // `let` + `!` so the onExit closure can reference proc for identity checks.
      let proc!: ReturnType<typeof Bun.spawn>;
      proc = Bun.spawn(params.command, {
        cwd: params.cwd,
        env: mergedEnv,
        terminal: {
          cols: params.cols,
          rows: params.rows,
          data: (_terminal: any, data: any) => {
            if (typeof data === "string") {
              this.emitOutput(id, data);
            } else {
              this.emitOutput(id, new Uint8Array(data));
            }
          },
        },
        onExit: (_proc: any, exitCode: number | null) => {
          // Ignore stale exits from an older process that previously used this id.
          const current = this.terminals.get(id);
          if (!current || current.proc !== proc) return;

          const resolvedCode = exitCode ?? -1;
          this.flushOutput(id);
          this.terminals.delete(id);
          this.seqCounters.delete(id);
          this.outputBuffers.delete(id);
          this.pendingFlush.delete(id);
          this.terminating.delete(id);
          // Retain the exited ring buffer and exit code briefly (capped LRU) so
          // callers and prestarted tabs that attach after a fast exit can still
          // inspect final output and exit status.
          this.exitedCodes.set(id, resolvedCode);
          this.exitedBufferOrder = this.exitedBufferOrder.filter((x) => x !== id);
          this.exitedBufferOrder.push(id);
          while (this.exitedBufferOrder.length > MAX_EXITED_RING_BUFFERS) {
            const oldest = this.exitedBufferOrder.shift();
            if (oldest && !this.terminals.has(oldest)) {
              this.ringBuffers.delete(oldest);
              this.exitedCodes.delete(oldest);
            }
          }
          for (const cb of this.exitCallbacks) {
            cb(id, resolvedCode);
          }
        },
      });

      this.terminals.set(id, { id, proc });
      console.log(
        `[pty] Created terminal "${id}": ${params.command.join(" ")} (${params.cols}x${params.rows})`,
      );
      return { success: true };
    } catch (e) {
      this.seqCounters.delete(params.id);
      console.error(`[pty] Failed to create terminal "${params.id}":`, e);
      return { success: false, error: String(e) };
    }
  }

  write(id: string, data: string) {
    const terminal = this.terminals.get(id);
    if (terminal?.proc.terminal) {
      terminal.proc.terminal.write(data);
    }
  }

  resize(id: string, cols: number, rows: number) {
    const terminal = this.terminals.get(id);
    if (terminal?.proc.terminal) {
      terminal.proc.terminal.resize(cols, rows);
    }
  }

  kill(id: string) {
    const terminal = this.terminals.get(id);
    if (!terminal) return;
    if (this.terminating.has(id)) return;

    console.log(`[pty] Killing terminal "${id}"`);
    this.terminating.add(id);
    this.flushOutput(id);
    terminal.proc.terminal?.close();
    terminal.proc.kill();
  }

  /** Get the PID of the process running in a terminal. */
  getPid(id: string): number | undefined {
    return this.terminals.get(id)?.proc.pid;
  }

  /** Whether a terminal with this id is currently alive. */
  isRunning(id: string): boolean {
    return this.terminals.has(id);
  }

  /** Find the terminal ID that owns a given PID (reverse lookup). */
  findTerminalByPid(pid: number): string | undefined {
    for (const [id, instance] of this.terminals) {
      if (instance.proc.pid === pid) return id;
    }
    return undefined;
  }

  killAll() {
    for (const id of this.terminals.keys()) {
      this.kill(id);
    }
  }
}

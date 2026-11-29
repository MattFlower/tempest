import { statSync } from "node:fs";

// PtyHost owns real PTYs in whichever process it is constructed in: the
// Tempest main process (in-process fallback) or the tempest-ptyd daemon.
// It deals in raw bytes and a fully resolved environment; env merging and
// base64 encoding for the webview live in PtyManager.

export const MAX_RING_BUFFER_BYTES = 1024 * 1024;
const MAX_EXITED_RING_BUFFERS = 32;

/** Bounded buffer of a terminal's most recent raw output. */
export class OutputRing {
  private chunks: Uint8Array[] = [];
  private totalBytes = 0;
  /** Sequence number of the newest chunk appended (0 when empty). */
  seq = 0;
  /** True once older output has been dropped, so a snapshot starts mid-stream. */
  truncated = false;

  constructor(private readonly maxBytes: number = MAX_RING_BUFFER_BYTES) {}

  append(data: Uint8Array, seq: number): void {
    this.chunks.push(data);
    this.totalBytes += data.byteLength;
    this.seq = seq;

    while (this.totalBytes > this.maxBytes && this.chunks.length > 1) {
      const removed = this.chunks.shift()!;
      this.totalBytes -= removed.byteLength;
      this.truncated = true;
    }
    if (this.totalBytes > this.maxBytes && this.chunks.length === 1) {
      const only = this.chunks[0]!;
      this.chunks[0] = only.slice(only.byteLength - this.maxBytes);
      this.totalBytes = this.chunks[0]!.byteLength;
      this.truncated = true;
    }
  }

  /** Replace the contents with a snapshot that covers output up to `seq`. */
  reset(data: Uint8Array, seq: number, truncated = false): void {
    this.chunks = [];
    this.totalBytes = 0;
    if (data.byteLength > 0) this.append(data, seq);
    this.seq = seq;
    this.truncated = truncated;
  }

  snapshot(): Uint8Array {
    const merged = new Uint8Array(this.totalBytes);
    let offset = 0;
    for (const chunk of this.chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return merged;
  }
}

export interface PtySpawnParams {
  id: string;
  command: string[];
  cwd: string;
  /** Complete environment for the child. Nothing is inherited implicitly. */
  env: Record<string, string>;
  cols: number;
  rows: number;
}

export interface PtySpawnResult {
  success: boolean;
  pid?: number;
  error?: string;
}

export interface PtyTerminalInfo {
  id: string;
  pid: number;
  cols: number;
  rows: number;
  seq: number;
}

export type RawOutputCallback = (id: string, data: Uint8Array, seq: number) => void;
export type ExitCallback = (id: string, exitCode: number) => void;

interface PtyInstance {
  id: string;
  proc: ReturnType<typeof Bun.spawn>;
  cols: number;
  rows: number;
}

export class PtyHost {
  private terminals = new Map<string, PtyInstance>();
  private outputCallbacks: RawOutputCallback[] = [];
  private exitCallbacks: ExitCallback[] = [];

  // Microtask-based coalescing: batch all synchronous PTY output within
  // a single event loop tick (~0ms added latency).
  private outputBuffers = new Map<string, Uint8Array[]>();
  private pendingFlush = new Set<string>();

  // Sequence counter per terminal for ordered delivery
  private seqCounters = new Map<string, number>();
  // Terminals that have been asked to terminate but haven't emitted onExit yet.
  private terminating = new Set<string>();

  // Bounded raw output ring buffer per terminal so late attachers can replay
  // recent bytes and serve fallback reads.
  private ringBuffers = new Map<string, OutputRing>();
  private exitedCodes = new Map<string, number>();
  private exitedBufferOrder: string[] = [];

  onOutput(cb: RawOutputCallback) {
    this.outputCallbacks.push(cb);
  }

  onExit(cb: ExitCallback) {
    this.exitCallbacks.push(cb);
  }

  /** Return the exit code of a recently exited terminal (if still retained). */
  getExitCode(id: string): number | undefined {
    return this.exitedCodes.get(id);
  }

  /** Return all buffered raw PTY bytes + the latest sequence number for a terminal. */
  getBufferedOutput(id: string): { data: Uint8Array; seq: number; truncated: boolean } | null {
    // Flush any queued microtask output first so replay + seq are exact.
    if (this.pendingFlush.has(id)) {
      this.flushOutput(id);
    }
    const ring = this.ringBuffers.get(id);
    if (!ring) {
      if (this.terminals.has(id)) {
        return { data: new Uint8Array(0), seq: this.seqCounters.get(id) ?? 0, truncated: false };
      }
      return null;
    }
    return { data: ring.snapshot(), seq: ring.seq, truncated: ring.truncated };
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

      const seq = (this.seqCounters.get(id) ?? 0) + 1;
      this.seqCounters.set(id, seq);
      let ring = this.ringBuffers.get(id);
      if (!ring) {
        ring = new OutputRing();
        this.ringBuffers.set(id, ring);
      }
      ring.append(merged, seq);

      for (const cb of this.outputCallbacks) {
        cb(id, merged, seq);
      }
    }
  }

  spawn(params: PtySpawnParams): PtySpawnResult {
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

      // `let` + `!` so the onExit closure can reference proc for identity checks.
      let proc!: ReturnType<typeof Bun.spawn>;
      proc = Bun.spawn(params.command, {
        cwd: params.cwd,
        env: params.env,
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

      this.terminals.set(id, { id, proc, cols: params.cols, rows: params.rows });
      // Only the executable is logged: agent command lines carry keychain
      // secrets as inline env assignments, and the daemon logs to a file.
      console.log(
        `[pty] Created terminal "${id}": ${params.command[0]} (pid ${proc.pid}, ${params.cols}x${params.rows})`,
      );
      return { success: true, pid: proc.pid };
    } catch (e) {
      this.seqCounters.delete(params.id);
      console.error(`[pty] Failed to create terminal "${params.id}":`, e);
      return { success: false, error: String(e) };
    }
  }

  write(id: string, data: string | Uint8Array) {
    const terminal = this.terminals.get(id);
    if (terminal?.proc.terminal) {
      terminal.proc.terminal.write(data);
    }
  }

  resize(id: string, cols: number, rows: number) {
    const terminal = this.terminals.get(id);
    if (terminal?.proc.terminal) {
      terminal.proc.terminal.resize(cols, rows);
      terminal.cols = cols;
      terminal.rows = rows;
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

  /** Live terminals, in creation order. */
  list(): PtyTerminalInfo[] {
    return Array.from(this.terminals.values(), (t) => ({
      id: t.id,
      pid: t.proc.pid,
      cols: t.cols,
      rows: t.rows,
      seq: this.seqCounters.get(t.id) ?? 0,
    }));
  }

  get size(): number {
    return this.terminals.size;
  }

  killAll() {
    for (const id of this.terminals.keys()) {
      this.kill(id);
    }
  }
}

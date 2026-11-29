import { DaemonBackend, type AdoptedTerminalState } from "./pty-daemon-client";
import { PtyHost } from "./pty-host";

// PtyManager is the app's single entry point for terminals. It resolves the
// child environment, then routes each terminal to one of two backends:
//
//   - the tempest-ptyd daemon (DaemonBackend), when one is configured and
//     reachable, so the terminal can outlive the app;
//   - an in-process PtyHost otherwise, which behaves as Tempest always has.
//
// Everything except `create` is synchronous: the daemon backend mirrors pid,
// sequence, recent output and exit code locally.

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
  private readonly local = new PtyHost();
  private daemon: DaemonBackend | null = null;
  private outputCallbacks: OutputCallback[] = [];
  private exitCallbacks: ExitCallback[] = [];
  /** Ids with a create in flight, so a concurrent create for the same id is refused. */
  private creating = new Set<string>();

  private extraPathDir: string | null = null;
  private defaultEnvProvider: (() => Record<string, string>) | null = null;

  constructor() {
    this.wireBackend(this.local);
  }

  private wireBackend(backend: PtyHost | DaemonBackend): void {
    backend.onOutput((id, data, seq) => {
      const b64 = Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("base64");
      for (const cb of this.outputCallbacks) {
        cb(id, b64, seq);
      }
    });
    backend.onExit((id, exitCode) => {
      for (const cb of this.exitCallbacks) {
        cb(id, exitCode);
      }
    });
  }

  /**
   * Route new terminals through a tempest-ptyd daemon. Terminals fall back
   * to the in-process host whenever the daemon cannot be reached.
   */
  setDaemonBackend(daemon: DaemonBackend): void {
    if (this.daemon) throw new Error("Daemon backend is already set");
    this.daemon = daemon;
    this.wireBackend(daemon);
  }

  /**
   * Look for a daemon that is already running, without starting one, and
   * pick up its terminals. Resolves with the ids found alive. Safe to call
   * more than once.
   */
  async adoptRunningTerminals(): Promise<string[]> {
    const daemon = this.daemon;
    if (!daemon || !(await daemon.ensureConnected(false))) return [];
    return daemon.runningIds();
  }

  /**
   * Make a terminal found running at launch ready for `getBufferedOutput`.
   * Resolves with its state the first time it is called for such a terminal,
   * and null for every other terminal.
   */
  async syncAdopted(id: string): Promise<AdoptedTerminalState | null> {
    return (await this.daemon?.syncAdopted(id)) ?? null;
  }

  /**
   * Stop every terminal, including whatever they started, and wait for the
   * daemon to confirm. Resolves with the number that could not be stopped.
   */
  async stopAll(): Promise<number> {
    this.local.killAll();
    const daemon = this.daemon;
    if (!daemon?.connected) return 0;
    return await daemon.shutdownDaemon();
  }

  /** Let go of daemon-hosted terminals without stopping them. */
  detach(): void {
    this.local.killAll();
    this.daemon?.close();
  }

  private backendFor(id: string): PtyHost | DaemonBackend {
    return this.daemon?.owns(id) ? this.daemon : this.local;
  }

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

  /** Return the exit code of a recently exited terminal (if still retained). */
  getExitCode(id: string): number | undefined {
    return this.backendFor(id).getExitCode(id);
  }

  /** Return all buffered raw PTY bytes + the latest sequence number for a terminal. */
  getBufferedOutput(id: string): { data: Uint8Array; seq: number } | null {
    return this.backendFor(id).getBufferedOutput(id);
  }

  private buildEnv(extra?: Record<string, string | undefined>): Record<string, string> {
    const defaultEnv = this.defaultEnvProvider ? this.defaultEnvProvider() : {};
    const mergedEnv: Record<string, string | undefined> = {
      ...process.env,
      TERM: "xterm-256color",
      COLORTERM: "truecolor",
      TERM_PROGRAM: "tempest",
      TERM_PROGRAM_VERSION: "0.25.0",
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
      ...extra,
    };
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(mergedEnv)) {
      if (v !== undefined) env[k] = v;
    }
    if (this.extraPathDir) {
      env.PATH = prependPathDir(env.PATH, this.extraPathDir);
    }
    return env;
  }

  async create(params: {
    id: string;
    command: string[];
    cwd: string;
    env?: Record<string, string | undefined>;
    cols: number;
    rows: number;
  }): Promise<{ success: boolean; error?: string }> {
    const id = params.id;
    if (this.creating.has(id) || this.daemon?.isRunning(id)) {
      return { success: false, error: `Terminal ${id} already exists` };
    }

    // The environment is resolved here, in the app, for both backends, so a
    // daemon-hosted terminal gets exactly what an in-process one would.
    const spawnParams = {
      id,
      command: params.command,
      cwd: params.cwd,
      env: this.buildEnv(params.env),
      cols: params.cols,
      rows: params.rows,
    };

    this.creating.add(id);
    try {
      const daemon = this.daemon;
      // An id the in-process host still holds (running or shutting down) is
      // left to it, so its own error is reported.
      if (daemon && !this.local.isRunning(id) && (await daemon.ensureConnected(true))) {
        const res = await daemon.spawn(spawnParams);
        if (res.success || !res.transport) {
          return { success: res.success, error: res.error };
        }
        console.warn(`[pty] Daemon unavailable (${res.error}); starting "${id}" in-process`);
      }
      const res = this.local.spawn(spawnParams);
      return { success: res.success, error: res.error };
    } finally {
      this.creating.delete(id);
    }
  }

  write(id: string, data: string) {
    this.backendFor(id).write(id, data);
  }

  resize(id: string, cols: number, rows: number) {
    this.backendFor(id).resize(id, cols, rows);
  }

  kill(id: string) {
    this.backendFor(id).kill(id);
  }

  /** Get the PID of the process running in a terminal. */
  getPid(id: string): number | undefined {
    return this.backendFor(id).getPid(id);
  }

  /** Whether a terminal with this id is currently alive. */
  isRunning(id: string): boolean {
    return this.local.isRunning(id) || this.daemon?.isRunning(id) === true;
  }

  /** Find the terminal ID that owns a given PID (reverse lookup). */
  findTerminalByPid(pid: number): string | undefined {
    return this.local.findTerminalByPid(pid) ?? this.daemon?.findTerminalByPid(pid);
  }

  killAll() {
    this.local.killAll();
    this.daemon?.killAll();
  }
}

import {
  DaemonBackend,
  discoverOtherDaemonBuilds,
  pruneDeadDaemonFiles,
  type AdoptedTerminalState,
  type DaemonBackendOptions,
} from "./pty-daemon-client";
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
type HookCallback = (
  payload: string,
  replayed: boolean,
  attended: boolean,
  historyLost: boolean,
) => void;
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
  /** Daemon of this app's own build: the only one new terminals go to. */
  private daemon: DaemonBackend | null = null;
  private daemonOptions: DaemonBackendOptions | null = null;
  /**
   * Daemons started by earlier builds of the app that still hold terminals.
   * Attach-only: they drain and exit when their last terminal does.
   */
  private olderDaemons: DaemonBackend[] = [];
  private outputCallbacks: OutputCallback[] = [];
  private exitCallbacks: ExitCallback[] = [];
  private hookCallbacks: HookCallback[] = [];
  private mcpUpstream: { port: number; token: string } | null = null;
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
    if (backend instanceof DaemonBackend) {
      backend.onHook((payload, replayed, attended, historyLost) => {
        for (const cb of this.hookCallbacks) cb(payload, replayed, attended, historyLost);
      });
    }
  }

  /**
   * Hook events agents sent to a daemon's hook socket, as raw JSON text.
   * `replayed` marks events from before this app connected.
   */
  onHook(cb: HookCallback) {
    this.hookCallbacks.push(cb);
  }

  /**
   * Hook socket to give agents about to be started, or null when terminals
   * are not daemon-hosted and the app's own socket should be used.
   */
  daemonHookSocketPath(): string | null {
    const daemon = this.daemon;
    return daemon?.connected && !daemon.isIncompatible ? daemon.hookSocketPath : null;
  }

  /**
   * Attach app-owned metadata to a terminal so it survives an app restart.
   * A no-op for in-process terminals, which do not.
   */
  setTerminalMeta(id: string, meta: unknown): void {
    this.allDaemons().find((d) => d.owns(id))?.setMeta(id, meta);
  }

  /**
   * Record an app-side event in the hook journal of the daemon hosting this
   * terminal, so a later launch replays it in order with the agent's hooks.
   * A no-op for in-process terminals, which do not outlive the app.
   */
  noteHookEvent(id: string, payload: object): void {
    this.allDaemons()
      .find((d) => d.owns(id) && !d.isIncompatible)
      ?.noteHook(JSON.stringify(payload));
  }

  /** The app has applied the replayed hook history (see `DaemonBackend.confirmHooksSeen`). */
  confirmHooksSeen(): void {
    for (const daemon of this.allDaemons()) {
      if (!daemon.isIncompatible) daemon.confirmHooksSeen();
    }
  }

  /** Terminals running in this process, which stop when the app does. */
  localTerminals(): Array<{ id: string; pid: number }> {
    return this.local.list().map(({ id, pid }) => ({ id, pid }));
  }

  /** Every terminal a daemon is currently hosting for this app. */
  daemonTerminals(): Array<{ id: string; pid: number; build: string; startedAt: number }> {
    return this.allDaemons().flatMap((d) =>
      d.runningIds().map((id) => ({
        id,
        pid: d.getPid(id)!,
        build: d.build,
        startedAt: d.getStartedAt(id) ?? Date.now(),
      })),
    );
  }

  /** Metadata stored with terminals that were found running at launch. */
  adoptedTerminalMeta(): Array<{ id: string; meta: unknown }> {
    return this.allDaemons().flatMap((d) => d.adoptedTerminalMeta());
  }

  /**
   * MCP port and master secret to give agents about to be started, or null
   * when the app's own MCP server should be used directly.
   */
  daemonMcpEndpoint(): { port: number; secret: string } | null {
    return this.daemon?.mcpEndpoint ?? null;
  }

  /**
   * Tell every daemon where the app's MCP server is. Each daemon's front
   * door forwards to it, so agents from any generation reach this app.
   */
  setMcpUpstream(port: number, token: string): void {
    this.mcpUpstream = { port, token };
    for (const daemon of this.allDaemons()) daemon.setMcpUpstream(port, token);
  }

  /** Start (or connect to) this build's daemon. False means terminals will run in-process. */
  async startDaemon(): Promise<boolean> {
    return (await this.daemon?.ensureConnected(true)) ?? false;
  }

  /**
   * Route new terminals through a tempest-ptyd daemon. Terminals fall back
   * to the in-process host whenever the daemon cannot be reached.
   */
  setDaemonBackend(daemon: DaemonBackend, options?: DaemonBackendOptions): void {
    if (this.daemon) throw new Error("Daemon backend is already set");
    this.daemon = daemon;
    this.daemonOptions = options ?? null;
    this.wireBackend(daemon);
  }

  private allDaemons(): DaemonBackend[] {
    return this.daemon ? [this.daemon, ...this.olderDaemons] : this.olderDaemons;
  }

  /**
   * Look for a daemon that is already running, without starting one, and
   * pick up its terminals. Resolves with the ids found alive. Safe to call
   * more than once.
   */
  async adoptRunningTerminals(): Promise<string[]> {
    const daemon = this.daemon;
    if (!daemon) return [];
    await daemon.ensureConnected(false);

    // Daemons left by earlier builds of the app keep their terminals until
    // those exit. Connect to each so its terminals reattach like any other.
    const options = this.daemonOptions;
    if (options && this.olderDaemons.length === 0) {
      for (const build of discoverOtherDaemonBuilds(options.dir, options.build)) {
        const older = new DaemonBackend({ ...options, build, scriptPath: null });
        // Wired before connecting: the hook journal is replayed during connect.
        this.wireBackend(older);
        if (!(await older.ensureConnected(false))) {
          pruneDeadDaemonFiles(options.dir, build);
          continue;
        }
        this.olderDaemons.push(older);
        if (this.mcpUpstream) older.setMcpUpstream(this.mcpUpstream.port, this.mcpUpstream.token);
        console.log(`[pty] Attached to daemon from an earlier build (${build})`);
      }
    }
    return this.allDaemons().flatMap((d) => d.runningIds());
  }

  /**
   * Terminals held by daemons whose protocol this app no longer speaks.
   * They keep running and can be stopped, but not attached.
   */
  incompatibleTerminals(): Array<{ build: string; id: string; pid: number; meta?: unknown }> {
    return this.allDaemons().flatMap((d) =>
      d.incompatibleTerminals().map((t) => ({ build: d.build, id: t.id, pid: t.pid, meta: t.meta })),
    );
  }

  /**
   * Make a terminal found running at launch ready for `getBufferedOutput`.
   * Resolves with its state the first time it is called for such a terminal,
   * and null for every other terminal.
   */
  async syncAdopted(id: string): Promise<AdoptedTerminalState | null> {
    const daemon = this.allDaemons().find((d) => d.owns(id));
    return (await daemon?.syncAdopted(id)) ?? null;
  }

  /**
   * Stop every terminal, including whatever they started, and wait for the
   * daemon to confirm. Resolves with the number that could not be stopped.
   */
  async stopAll(): Promise<number> {
    this.local.killAll();
    const results = await Promise.all(
      this.allDaemons()
        .filter((daemon) => daemon.connected)
        .map((daemon) => daemon.shutdownDaemon()),
    );
    return results.reduce((sum, left) => sum + (left < 0 ? 1 : left), 0);
  }

  /** Let go of daemon-hosted terminals without stopping them. */
  detach(): void {
    this.local.killAll();
    for (const daemon of this.allDaemons()) daemon.close();
  }

  private backendFor(id: string): PtyHost | DaemonBackend {
    return this.allDaemons().find((d) => d.owns(id)) ?? this.local;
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
    if (this.creating.has(id) || this.allDaemons().some((d) => d.isRunning(id))) {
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
        for (let attempt = 0; attempt < 2; attempt++) {
          const res = await daemon.spawn(spawnParams);
          if (res.success || !res.transport) {
            return { success: res.success, error: res.error };
          }
          if (res.sent) {
            // The daemon may have started it before the connection failed;
            // starting it again here would run the command twice.
            const recovered = await daemon.recoverSpawn(id);
            if (recovered) return { success: true };
          }
          console.warn(`[pty] Daemon spawn of "${id}" failed (${res.error})`);
          if (!(await daemon.ensureConnected(false))) break;
        }
        console.warn(`[pty] Daemon unavailable; starting "${id}" in-process`);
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
    return this.local.isRunning(id) || this.allDaemons().some((d) => d.isRunning(id));
  }

  /** Find the terminal ID that owns a given PID (reverse lookup). */
  findTerminalByPid(pid: number): string | undefined {
    const local = this.local.findTerminalByPid(pid);
    if (local) return local;
    for (const daemon of this.allDaemons()) {
      const id = daemon.findTerminalByPid(pid);
      if (id) return id;
    }
    return undefined;
  }

  killAll() {
    this.local.killAll();
    for (const daemon of this.allDaemons()) daemon.killAll();
  }
}

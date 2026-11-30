import { readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DaemonBackend } from "../bun/pty-daemon-client";
import type { TerminalDescriptor } from "../daemon/protocol";

// `tempest sessions`: see and stop what tempest-ptyd is keeping alive.
//
// Unlike every other command this does not go through the app's control API.
// It connects to each daemon directly and uses only the protocol's frozen
// core (list / kill / shutdown), so it works while Tempest is closed and
// against daemons left behind by any version of Tempest.

interface SessionsIO {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

interface FoundDaemon {
  channel: string;
  build: string;
  backend: DaemonBackend;
  terminals: TerminalDescriptor[];
}

function configDir(env: Record<string, string | undefined>): string {
  return env.TEMPEST_CONFIG_DIR?.trim() || join(homedir(), ".config", "tempest");
}

async function findDaemons(env: Record<string, string | undefined>): Promise<FoundDaemon[]> {
  const root = join(configDir(env), "daemon");
  let channels: string[];
  try {
    channels = readdirSync(root);
  } catch {
    return [];
  }

  const found: FoundDaemon[] = [];
  // The client logs its connection progress; keep the CLI's output clean.
  const { log, warn } = console;
  console.log = () => {};
  console.warn = () => {};
  try {
    for (const channel of channels) {
      const dir = join(root, channel);
      let entries: string[];
      try {
        entries = readdirSync(dir);
      } catch {
        continue;
      }
      for (const entry of entries) {
        const match = /^ptyd-(.+)\.json$/.exec(entry);
        if (!match) continue;
        const build = match[1]!;
        const backend = new DaemonBackend({ dir, build, scriptPath: null, onDisconnect: "keep" });
        if (!(await backend.ensureConnected(false))) continue;
        found.push({ channel, build, backend, terminals: await backend.listTerminals() });
      }
    }
  } finally {
    console.log = log;
    console.warn = warn;
  }
  return found;
}

function describe(meta: unknown): { kind: string; workspace: string } {
  const m = (meta ?? {}) as { kind?: unknown; workspacePath?: unknown };
  return {
    kind: typeof m.kind === "string" ? m.kind : "terminal",
    workspace: typeof m.workspacePath === "string" ? m.workspacePath : "-",
  };
}

function table(rows: string[][]): string {
  const widths = rows[0]!.map((_, col) => Math.max(...rows.map((r) => r[col]!.length)));
  return rows.map((r) => r.map((cell, col) => cell.padEnd(widths[col]!)).join("  ").trimEnd()).join("\n");
}

export async function runSessions(
  argv: string[],
  options: { io: SessionsIO; env: Record<string, string | undefined> },
): Promise<number> {
  const { io, env } = options;
  const json = argv.includes("--json");
  const args = argv.filter((a) => a !== "--json");
  const command = args[0] ?? "list";

  const daemons = await findDaemons(env);
  try {
    if (command === "list") {
      const sessions = daemons.flatMap((d) =>
        d.terminals.map((t) => ({
          id: t.id,
          pid: t.pid,
          ...describe(t.meta),
          startedAt: t.startedAt,
          channel: d.channel,
        })),
      );
      if (json) {
        io.stdout(`${JSON.stringify({ ok: true, sessions }, null, 2)}\n`);
      } else if (sessions.length === 0) {
        io.stdout("No sessions are running in the background.\n");
      } else {
        io.stdout(
          `${table([
            ["ID", "PID", "KIND", "WORKSPACE", "STARTED", "CHANNEL"],
            ...sessions.map((s) => [s.id, String(s.pid), s.kind, s.workspace, s.startedAt || "-", s.channel]),
          ])}\n`,
        );
      }
      return 0;
    }

    if (command === "stop") {
      const all = args.includes("--all");
      const id = args.slice(1).find((a) => !a.startsWith("--"));
      if (all) {
        let stopped = 0;
        let remaining = 0;
        for (const d of daemons) {
          stopped += d.terminals.length;
          const left = await d.backend.shutdownDaemon();
          remaining += left < 0 ? d.terminals.length : left;
        }
        stopped -= remaining;
        if (json) io.stdout(`${JSON.stringify({ ok: remaining === 0, stopped, remaining })}\n`);
        else if (remaining > 0) io.stderr(`Stopped ${stopped}; ${remaining} could not be stopped.\n`);
        else io.stdout(`Stopped ${stopped} session${stopped === 1 ? "" : "s"}.\n`);
        return remaining === 0 ? 0 : 1;
      }
      if (!id) {
        io.stderr("Usage: tempest sessions stop <id> | --all\n");
        return 1;
      }
      const owner = daemons.find((d) => d.terminals.some((t) => t.id === id));
      if (!owner) {
        io.stderr(`No background session with id ${id}.\n`);
        return 1;
      }
      const ok = await owner.backend.stopTerminal(id);
      if (json) io.stdout(`${JSON.stringify({ ok, id })}\n`);
      else if (ok) io.stdout(`Stopped ${id}.\n`);
      else io.stderr(`Could not stop ${id}.\n`);
      return ok ? 0 : 1;
    }

    io.stderr("Usage: tempest sessions [list] [--json] | tempest sessions stop <id> | --all\n");
    return 1;
  } finally {
    for (const d of daemons) d.backend.close();
  }
}

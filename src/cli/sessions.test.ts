import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { DaemonBackend } from "../bun/pty-daemon-client";
import { daemonDir, isPidAlive } from "../daemon/paths";
import { runSessions } from "./sessions";

const SCRIPT = resolve(import.meta.dir, "../daemon/main.ts");
const ENV = { PATH: "/usr/bin:/bin" };

async function waitFor(check: () => boolean, what: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await Bun.sleep(15);
  }
}

describe("tempest sessions", () => {
  let root: string;
  let out: string;
  let err: string;
  const io = { stdout: (t: string) => (out += t), stderr: (t: string) => (err += t) };
  const run = (...argv: string[]) => {
    out = "";
    err = "";
    return runSessions(argv, { io, env: { TEMPEST_CONFIG_DIR: root } });
  };

  beforeEach(() => {
    root = mkdtempSync("/tmp/tptd-cli-");
  });

  afterEach(async () => {
    await run("stop", "--all");
    rmSync(root, { recursive: true, force: true });
  });

  test("lists and stops sessions with no app running", async () => {
    expect(await run()).toBe(0);
    expect(out).toContain("No sessions are running");

    // Two daemons, as after an app update: different channels and builds.
    const a = new DaemonBackend({ dir: daemonDir(root, "stable"), build: "b1", scriptPath: SCRIPT, idleExitMs: 200, onDisconnect: "keep" });
    const b = new DaemonBackend({ dir: daemonDir(root, "dev"), build: "b2", scriptPath: SCRIPT, idleExitMs: 200, onDisconnect: "keep" });
    await a.ensureConnected(true);
    await b.ensureConnected(true);
    const agent = await a.spawn({ id: "agent-1", command: ["/bin/cat"], cwd: root, env: ENV, cols: 80, rows: 24 });
    a.setMeta("agent-1", { agent: true, kind: "claude", workspacePath: "/repo/ws" });
    const shell = await b.spawn({ id: "shell-1", command: ["/bin/cat"], cwd: root, env: ENV, cols: 80, rows: 24 });
    await Bun.sleep(50);
    a.close();
    b.close();

    expect(await run("list")).toBe(0);
    expect(out).toContain("agent-1");
    expect(out).toContain("claude");
    expect(out).toContain("/repo/ws");
    expect(out).toContain("shell-1");

    expect(await run("list", "--json")).toBe(0);
    const listed = JSON.parse(out).sessions as Array<{ id: string; pid: number; channel: string }>;
    expect(listed.map((s) => `${s.channel}:${s.id}`).sort()).toEqual(["dev:shell-1", "stable:agent-1"]);
    // Looking must not stop anything.
    expect(isPidAlive(agent.pid!)).toBeTrue();

    expect(await run("stop", "nope")).toBe(1);
    expect(err).toContain("No background session");

    expect(await run("stop", "shell-1")).toBe(0);
    await waitFor(() => !isPidAlive(shell.pid!), "shell stopped");
    expect(isPidAlive(agent.pid!)).toBeTrue();

    expect(await run("stop", "--all")).toBe(0);
    expect(out).toContain("Stopped 1 session.");
    await waitFor(() => !isPidAlive(agent.pid!), "agent stopped");
    expect(await run()).toBe(0);
    expect(out).toContain("No sessions are running");
  }, 20_000);
});

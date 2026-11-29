import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PtyManager } from "./pty-manager";

interface SpawnCall {
  proc: any;
  onExit?: (proc: any, exitCode: number | null) => void;
}

function makeFakeProc(pid: number) {
  const write = mock(() => {});
  const resize = mock(() => {});
  const close = mock(() => {});
  const kill = mock(() => {});

  return {
    pid,
    terminal: { write, resize, close },
    kill,
  };
}

describe("PtyManager", () => {
  let originalSpawn: typeof Bun.spawn;
  let tempDir: string;
  let manager: PtyManager;

  beforeEach(() => {
    originalSpawn = Bun.spawn;
    tempDir = mkdtempSync(join(tmpdir(), "pty-manager-test-"));
    manager = new PtyManager();
  });

  afterEach(() => {
    manager.killAll();
    (Bun as any).spawn = originalSpawn;
    rmSync(tempDir, { recursive: true, force: true });
  });

  test("ignores stale onExit callbacks from an old process after terminal id reuse", async () => {
    const spawnCalls: SpawnCall[] = [];

    let pid = 1000;
    (Bun as any).spawn = mock((_cmd: string[], options: any) => {
      const proc = makeFakeProc(pid++);
      spawnCalls.push({ proc, onExit: options?.onExit });
      return proc;
    });

    const exits: Array<{ id: string; code: number }> = [];
    manager.onExit((id, code) => exits.push({ id, code }));

    const firstCreate = await manager.create({
      id: "term-1",
      command: ["/bin/zsh", "-l"],
      cwd: tempDir,
      cols: 80,
      rows: 24,
    });
    expect(firstCreate.success).toBeTrue();
    expect(manager.isRunning("term-1")).toBeTrue();

    manager.kill("term-1");
    manager.kill("term-1"); // idempotent while terminating

    expect(spawnCalls[0]!.proc.terminal.close).toHaveBeenCalledTimes(1);
    expect(spawnCalls[0]!.proc.kill).toHaveBeenCalledTimes(1);
    expect(manager.isRunning("term-1")).toBeTrue();

    const createWhileTerminating = await manager.create({
      id: "term-1",
      command: ["/bin/zsh", "-l"],
      cwd: tempDir,
      cols: 80,
      rows: 24,
    });
    expect(createWhileTerminating.success).toBeFalse();
    expect(createWhileTerminating.error).toContain("shutting down");

    // Real exit for first process
    spawnCalls[0]!.onExit?.(spawnCalls[0]!.proc, 0);
    expect(manager.isRunning("term-1")).toBeFalse();
    expect(exits).toEqual([{ id: "term-1", code: 0 }]);

    const secondCreate = await manager.create({
      id: "term-1",
      command: ["/bin/zsh", "-l"],
      cwd: tempDir,
      cols: 80,
      rows: 24,
    });
    expect(secondCreate.success).toBeTrue();
    expect(manager.isRunning("term-1")).toBeTrue();

    // Stale duplicate callback from old process must be ignored.
    spawnCalls[0]!.onExit?.(spawnCalls[0]!.proc, 99);
    expect(manager.isRunning("term-1")).toBeTrue();
    expect(exits).toEqual([{ id: "term-1", code: 0 }]);

    // Current process exit should still be delivered.
    spawnCalls[1]!.onExit?.(spawnCalls[1]!.proc, 12);
    expect(manager.isRunning("term-1")).toBeFalse();
    expect(exits).toEqual([
      { id: "term-1", code: 0 },
      { id: "term-1", code: 12 },
    ]);
  });

  test("cleans preallocated state when spawn throws during create", async () => {
    (Bun as any).spawn = mock(() => {
      throw new Error("spawn failed");
    });

    const originalConsoleError = console.error;
    console.error = mock(() => {}) as any;

    try {
      const result = await manager.create({
        id: "fail-id",
        command: ["/bin/zsh", "-l"],
        cwd: tempDir,
        cols: 80,
        rows: 24,
      });

      expect(result.success).toBeFalse();
      expect(result.error).toContain("spawn failed");

      // White-box: verify no leaked internal state after failed spawn.
      const internal = (manager as any).local;
      expect(internal.seqCounters.has("fail-id")).toBeFalse();
    } finally {
      console.error = originalConsoleError;
    }

    const proc = makeFakeProc(2000);
    const successfulSpawn = mock((_cmd: string[]) => {
      return proc;
    });
    (Bun as any).spawn = successfulSpawn;

    const retry = await manager.create({
      id: "fail-id",
      command: ["/bin/zsh", "-l"],
      cwd: tempDir,
      cols: 80,
      rows: 24,
    });

    expect(retry.success).toBeTrue();
    expect(manager.isRunning("fail-id")).toBeTrue();
  });

  test("prepends extraPathDir to PATH, merges defaultEnvProvider, and buffers output for replay", async () => {
    let capturedEnv: Record<string, string | undefined> | undefined;
    let onData: ((terminal: any, data: Uint8Array | string) => void) | undefined;
    let onExit: ((proc: any, code: number | null) => void) | undefined;
    const proc = makeFakeProc(3000);

    (Bun as any).spawn = mock((_cmd: string[], options: any) => {
      capturedEnv = options.env;
      onData = options.terminal.data;
      onExit = options.onExit;
      return proc;
    });

    manager.setExtraPathDir("/custom/tempest/bin");
    manager.setDefaultEnvProvider(() => ({
      TEMPEST_CONTROL_INFO: "/tmp/control.json",
    }));

    const res = await manager.create({
      id: "buf-term",
      command: ["/bin/zsh", "-l"],
      cwd: tempDir,
      env: { TEMPEST_AGENT_ID: "buf-term" },
      cols: 80,
      rows: 24,
    });
    expect(res.success).toBeTrue();
    expect(capturedEnv?.PATH?.startsWith("/custom/tempest/bin:")).toBeTrue();
    expect(capturedEnv?.TEMPEST_CONTROL_INFO).toBe("/tmp/control.json");
    expect(capturedEnv?.TEMPEST_AGENT_ID).toBe("buf-term");

    onData?.(proc.terminal, "hello ");
    onData?.(proc.terminal, "world");
    await Promise.resolve(); // allow microtask flush

    const buffered = manager.getBufferedOutput("buf-term");
    expect(buffered).not.toBeNull();
    expect(new TextDecoder().decode(buffered!.data)).toBe("hello world");
    expect(buffered!.seq).toBe(1);

    // Buffered output and exit code remain readable right after exit so agent read
    // and prestarted tab attach after a fast exit still work.
    onExit?.(proc, 42);
    const afterExit = manager.getBufferedOutput("buf-term");
    expect(afterExit).not.toBeNull();
    expect(new TextDecoder().decode(afterExit!.data)).toBe("hello world");
    expect(manager.getExitCode("buf-term")).toBe(42);
  });

  test("omits env keys explicitly set to undefined so outer TEMPEST_* vars do not leak", async () => {
    let capturedEnv: Record<string, string | undefined> | undefined;
    const prevAgentId = process.env.TEMPEST_AGENT_ID;
    process.env.TEMPEST_AGENT_ID = "outer-agent";

    try {
      (Bun as any).spawn = mock((_cmd: string[], options: any) => {
        capturedEnv = options.env;
        return makeFakeProc(3001);
      });

      const res = await manager.create({
        id: "shell-clean",
        command: ["/bin/zsh", "-l"],
        cwd: tempDir,
        env: { TEMPEST_AGENT_ID: undefined, TEMPEST_TERMINAL_ID: "shell-clean" },
        cols: 80,
        rows: 24,
      });
      expect(res.success).toBeTrue();
      expect("TEMPEST_AGENT_ID" in (capturedEnv ?? {})).toBeFalse();
      expect(capturedEnv?.TEMPEST_TERMINAL_ID).toBe("shell-clean");
    } finally {
      if (prevAgentId === undefined) delete process.env.TEMPEST_AGENT_ID;
      else process.env.TEMPEST_AGENT_ID = prevAgentId;
    }
  });
});

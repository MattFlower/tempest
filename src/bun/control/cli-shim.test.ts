import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { installCliShim } from "./cli-shim";

const tmpDir = mkdtempSync(join(tmpdir(), "tempest-shim-test-"));

afterAll(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

describe("installCliShim", () => {
  it("writes an executable 0755 shim pointing at bun and the CLI script", async () => {
    const binDir = join(tmpDir, "O'Brien bin");
    const cliEntry = resolve(import.meta.dir, "../../cli/index.ts");
    const installed = installCliShim({
      binDir,
      bunPath: process.execPath,
      cliScriptPath: cliEntry,
    });

    const stat = statSync(installed.shimPath);
    expect(stat.mode & 0o777).toBe(0o755);

    const content = readFileSync(installed.shimPath, "utf-8");
    expect(content).toContain("#!/bin/sh");
    expect(content).toContain("exec ");
    expect(content).toContain('"$@"');

    // Execute the shim directly and verify --help works.
    const proc = Bun.spawn([installed.shimPath, "--help"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const stdout = await new Response(proc.stdout).text();
    const exitCode = await proc.exited;
    expect(exitCode).toBe(0);
    expect(stdout).toContain("Tempest CLI");
  });
});

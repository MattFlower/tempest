import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const LAUNCHER = join(import.meta.dir, "tempest-launcher.sh");

describe("tempest-launcher.sh", () => {
  let root: string;
  let launcher: string;
  let bunDir: string;
  let macosDir: string;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "tempest-launcher-")));
    const contents = join(root, "Applications", "Tempest.app", "Contents");
    macosDir = join(contents, "MacOS");
    bunDir = join(contents, "Resources", "app", "bun");
    mkdirSync(macosDir, { recursive: true });
    mkdirSync(bunDir, { recursive: true });

    // Stand-in for the bundled Bun: echo the arguments it was given.
    const fakeBun = join(macosDir, "bun");
    writeFileSync(fakeBun, '#!/bin/sh\nfor a in "$@"; do echo "$a"; done\n');
    chmodSync(fakeBun, 0o755);

    writeFileSync(join(bunDir, "tempest-cli.js"), "");
    launcher = join(bunDir, "tempest");
    copyFileSync(LAUNCHER, launcher);
    chmodSync(launcher, 0o755);
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function run(command: string, args: string[], cwd = root) {
    const result = Bun.spawnSync([command, ...args], { cwd, stdout: "pipe", stderr: "pipe" });
    return {
      exitCode: result.exitCode,
      lines: result.stdout.toString().trim().split("\n"),
      stderr: result.stderr.toString(),
    };
  }

  test("runs the bundled CLI on the bundled Bun, passing arguments through", () => {
    const result = run(launcher, ["agent", "send", "two words"]);
    expect(result.exitCode).toBe(0);
    expect(result.lines).toEqual([join(bunDir, "tempest-cli.js"), "agent", "send", "two words"]);
  });

  test("finds the bundle through absolute and relative symlinks", () => {
    const binDir = join(root, "homebrew", "bin");
    mkdirSync(binDir, { recursive: true });

    // Homebrew-style absolute link, reached through a second relative link.
    symlinkSync(launcher, join(binDir, "tempest"));
    symlinkSync("tempest", join(binDir, "tempest-alias"));

    for (const name of ["tempest", "tempest-alias"]) {
      const result = run(join(binDir, name), ["repo", "list"]);
      expect(result.exitCode).toBe(0);
      expect(result.lines).toEqual([join(bunDir, "tempest-cli.js"), "repo", "list"]);
    }
  });

  test("fails clearly when the bundled Bun is missing", () => {
    rmSync(join(macosDir, "bun"));
    const result = run(launcher, ["repo", "list"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("bundled Bun runtime not found");
  });
});

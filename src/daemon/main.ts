#!/usr/bin/env bun
// Entry point for tempest-ptyd.
// Usage: bun tempest-ptyd.js --dir <daemon dir> --build <build id> [--idle-ms <n>]
//
// Started detached by the Tempest app (see pty-daemon-client.ts). stdout and
// stderr are already redirected to the daemon's log file by the launcher.

import { PtyDaemon } from "./daemon";

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const dir = arg("dir");
const build = arg("build");
const idleMs = arg("idle-ms");

if (!dir || !build) {
  console.error("usage: tempest-ptyd --dir <dir> --build <build> [--idle-ms <n>]");
  process.exit(2);
}

const daemon = new PtyDaemon({
  dir,
  build,
  idleExitMs: idleMs ? Number(idleMs) : undefined,
  onStopped: () => process.exit(0),
});

// A bug in one request must not take every terminal down with it.
process.on("uncaughtException", (err) => {
  console.error("[ptyd] uncaught exception:", err);
});
process.on("unhandledRejection", (err) => {
  console.error("[ptyd] unhandled rejection:", err);
});

// The daemon has no controlling terminal; a stray SIGHUP must not end it.
process.on("SIGHUP", () => {});
process.on("SIGTERM", () => {
  void daemon.terminate();
});
process.on("SIGINT", () => {
  void daemon.terminate();
});

const started = await daemon.start();
if (!started) {
  console.log("[ptyd] another daemon already serves this build; exiting");
  process.exit(0);
}

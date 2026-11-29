#!/usr/bin/env bun
// Compares terminal throughput and keystroke-echo latency between the
// in-process PTY host and tempest-ptyd, measured at PtyManager's output
// callback (the point where frames are handed to the webview RPC).
//
//   bun scripts/pty-bench.ts [megabytes=64] [echo samples=2000]
//
// Uses a scratch daemon directory; never touches a real Tempest's daemon.

import { mkdtempSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { DaemonBackend } from "../src/bun/pty-daemon-client";
import { PtyManager } from "../src/bun/pty-manager";
import { daemonDir } from "../src/daemon/paths";

const megabytes = Number(process.argv[2] ?? 64);
const samples = Number(process.argv[3] ?? 2000);
const cwd = process.cwd();

async function throughput(manager: PtyManager, id: string): Promise<{ mbPerSec: number; chunks: number }> {
  let bytes = 0;
  let chunks = 0;
  let lastSeq = 0;
  let done!: () => void;
  const finished = new Promise<void>((r) => (done = r));
  manager.onOutput((tid, data, seq) => {
    if (tid !== id) return;
    if (seq !== lastSeq + 1) throw new Error(`out of order: ${seq} after ${lastSeq}`);
    lastSeq = seq;
    chunks++;
    bytes += Math.floor((data.length * 3) / 4);
  });
  manager.onExit((tid) => {
    if (tid === id) done();
  });
  const start = performance.now();
  const res = await manager.create({
    id,
    command: ["/bin/sh", "-c", `head -c ${megabytes * 1024 * 1024} /dev/zero | base64`],
    cwd,
    cols: 120,
    rows: 40,
  });
  if (!res.success) throw new Error(res.error);
  await finished;
  const seconds = (performance.now() - start) / 1000;
  return { mbPerSec: bytes / 1024 / 1024 / seconds, chunks };
}

async function echoLatency(manager: PtyManager, id: string): Promise<{ p50: number; p99: number; max: number }> {
  let onChunk: (() => void) | null = null;
  manager.onOutput((tid) => {
    if (tid === id) onChunk?.();
  });
  const res = await manager.create({
    id,
    command: ["/bin/sh", "-c", "stty raw -echo; exec cat"],
    cwd,
    cols: 80,
    rows: 24,
  });
  if (!res.success) throw new Error(res.error);
  await Bun.sleep(300);

  const times: number[] = [];
  for (let i = 0; i < samples + 200; i++) {
    const got = new Promise<void>((r) => (onChunk = r));
    const start = performance.now();
    manager.write(id, "x");
    await got;
    if (i >= 200) times.push(performance.now() - start);
    // Yield to the event loop between samples, as real typing does.
    await new Promise((r) => setImmediate(r));
  }
  manager.kill(id);
  times.sort((a, b) => a - b);
  return {
    p50: times[Math.floor(times.length * 0.5)]!,
    p99: times[Math.floor(times.length * 0.99)]!,
    max: times[times.length - 1]!,
  };
}

function report(label: string, t: { mbPerSec: number; chunks: number }, e: { p50: number; p99: number; max: number }) {
  console.log(
    `${label.padEnd(11)} throughput ${t.mbPerSec.toFixed(1).padStart(7)} MB/s in ${String(t.chunks).padStart(6)} chunks` +
      `   echo p50 ${(e.p50 * 1000).toFixed(0).padStart(4)} µs  p99 ${(e.p99 * 1000).toFixed(0).padStart(4)} µs  max ${(e.max * 1000).toFixed(0).padStart(5)} µs`,
  );
}

const quiet = console.log;
console.log = () => {};

const local = new PtyManager();
const localT = await throughput(local, "bench-t");
const localE = await echoLatency(local, "bench-e");

const root = mkdtempSync("/tmp/tptyd-bench-");
const daemon = new DaemonBackend({
  dir: daemonDir(root, "bench"),
  build: "bench",
  scriptPath: resolve(import.meta.dir, "../src/daemon/main.ts"),
  idleExitMs: 500,
});
const viaDaemon = new PtyManager();
viaDaemon.setDaemonBackend(daemon);
let daemonT, daemonE;
try {
  daemonT = await throughput(viaDaemon, "bench-t");
  daemonE = await echoLatency(viaDaemon, "bench-e");
} finally {
  await daemon.shutdownDaemon();
  daemon.close();
  rmSync(root, { recursive: true, force: true });
}

console.log = quiet;
console.log(`bun ${Bun.version}, ${megabytes} MB, ${samples} echo samples`);
report("in-process", localT, localE);
report("daemon", daemonT, daemonE);
process.exit(0);

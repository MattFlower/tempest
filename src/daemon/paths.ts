import { createHash } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";

// File layout for tempest-ptyd. Imported by both the app and the daemon
// bundle, so it must not pull in anything app-specific.
//
//   <tempest dir>/daemon/<channel>/ptyd-<build>.{sock,json,lock,log}
//
// `channel` (dev / canary / stable) keeps `bun run dev` and the installed app
// apart. `build` identifies the daemon code, so an updated app starts its own
// daemon generation instead of talking to stale code.

/** macOS limits sun_path to 104 bytes including the terminator. */
const MAX_SOCKET_PATH_BYTES = 100;

export interface DaemonPaths {
  dir: string;
  socketPath: string;
  /** Socket agents' hook commands connect to. Same wire format as the app's legacy hook socket. */
  hookSocketPath: string;
  infoPath: string;
  lockPath: string;
  logPath: string;
}

export interface DaemonInfo {
  pid: number;
  protocol: number;
  build: string;
  token: string;
  socketPath: string;
  startedAt: string;
}

export function daemonDir(tempestDir: string, channel: string): string {
  return join(tempestDir, "daemon", channel.replace(/[^a-zA-Z0-9_-]/g, "_") || "dev");
}

export function daemonPaths(dir: string, build: string): DaemonPaths {
  const base = `ptyd-${build}`;
  let socketPath = join(dir, `${base}.sock`);
  let hookSocketPath = join(dir, `${base}.hook.sock`);
  if (Buffer.byteLength(hookSocketPath) > MAX_SOCKET_PATH_BYTES) {
    // Deep config dirs (tests, custom TEMPEST_CONFIG_DIR) overflow sun_path.
    const dirHash = createHash("sha256").update(dir).digest("hex").slice(0, 10);
    socketPath = join(fallbackSocketDir(), `ptyd-${dirHash}-${build}.sock`);
    hookSocketPath = join(fallbackSocketDir(), `ptyd-${dirHash}-${build}.hook.sock`);
  }
  return {
    dir,
    socketPath,
    hookSocketPath,
    infoPath: join(dir, `${base}.json`),
    lockPath: join(dir, `${base}.lock`),
    logPath: join(dir, `${base}.log`),
  };
}

export function fallbackSocketDir(): string {
  return `/tmp/tempest-${process.getuid?.() ?? 501}`;
}

/**
 * Create `dirPath` (and parents) and make sure it is a real directory owned
 * by this user with mode 0700. Throws otherwise so another local user can
 * never plant a socket directory for us.
 */
export function ensurePrivateDir(dirPath: string): void {
  mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  let st = lstatSync(dirPath);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`Refusing to use non-directory or symlink path: ${dirPath}`);
  }
  const uid = process.getuid?.();
  if (uid !== undefined && st.uid !== uid) {
    throw new Error(`Refusing to use directory owned by uid ${st.uid}: ${dirPath}`);
  }
  if ((st.mode & 0o077) !== 0) {
    chmodSync(dirPath, 0o700);
    st = lstatSync(dirPath);
    if ((st.mode & 0o077) !== 0) {
      throw new Error(`Directory permissions are not 0700: ${dirPath}`);
    }
  }
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists but belongs to someone else.
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

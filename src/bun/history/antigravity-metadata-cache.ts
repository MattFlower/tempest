// ============================================================
// Antigravity History Metadata Cache
//
// Scans `~/.gemini/antigravity-cli/brain/<id>/.system_generated/logs/`
// and caches lightweight per-conversation metadata (first prompt,
// workspace, timestamps) in
// `~/.config/tempest/antigravity-history-cache.json`.
//
// Transcripts don't record the workspace. It comes from, in order:
//   1. the cwd an agy hook reported for the conversation (Tempest-launched
//      tabs; see `recordWorkspace`), which survives across scans;
//   2. the first `file://` workspace URI in the conversation's SQLite
//      metadata (`conversations/<id>.db`). Older conversations are stored
//      encrypted (`.pb`) and stay unassigned — listed under "all" only.
// ============================================================

import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, openSync, readSync, closeSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { ANTIGRAVITY_HISTORY_CACHE_FILE } from "../config/paths";
import {
  ANTIGRAVITY_BRAIN_DIR,
  ANTIGRAVITY_CONVERSATIONS_DIR,
  isAntigravityConversationId,
  transcriptPathsFor,
} from "./antigravity-paths";
import { parseLine } from "./antigravity-transcript-parser";

const HEAD_BYTES = 262144;

export interface AntigravityCachedSession {
  conversationId: string;
  /** Absolute path to the transcript (transcript_full.jsonl when present). */
  filePath: string;
  fileMtime: number;
  fileSize: number;
  workspacePath?: string;
  firstPrompt?: string;
  createdAt?: string;
  modifiedAt?: string;
}

export interface AntigravitySessionSummaryData {
  filePath: string;
  firstPrompt: string;
  createdAt?: string;
  modifiedAt?: string;
  conversationId: string;
}

interface CacheFile {
  sessions?: Record<string, AntigravityCachedSession>;
  /** conversationId → workspace path reported by agy hooks. */
  hookWorkspaces?: Record<string, string>;
}

/** Workspace dirs Tempest itself passes with --add-dir; never a user workspace. */
const INJECTION_DIR_MARKER = "/tempest-agy/";

export class AntigravityHistoryMetadataCache {
  private readonly brainDir: string;
  private readonly conversationsDir: string;
  private readonly cacheFilePath: string;
  private entries = new Map<string, AntigravityCachedSession>();
  private pathIndex = new Map<string, string>();
  private hookWorkspaces = new Map<string, string>();
  private dirty = false;

  constructor(opts: { brainDir?: string; conversationsDir?: string; cacheFilePath?: string } = {}) {
    this.brainDir = opts.brainDir ?? ANTIGRAVITY_BRAIN_DIR;
    this.conversationsDir = opts.conversationsDir ?? ANTIGRAVITY_CONVERSATIONS_DIR;
    this.cacheFilePath = opts.cacheFilePath ?? ANTIGRAVITY_HISTORY_CACHE_FILE;
  }

  get rootDir(): string {
    return this.brainDir;
  }

  async load(): Promise<void> {
    const file = Bun.file(this.cacheFilePath);
    if (!(await file.exists())) return;
    try {
      const data = (await file.json()) as CacheFile;
      this.entries = new Map(Object.entries(data.sessions ?? {}));
      this.hookWorkspaces = new Map(Object.entries(data.hookWorkspaces ?? {}));
      this.rebuildPathIndex();
    } catch {
      // Corrupt cache — start fresh
    }
  }

  async save(): Promise<void> {
    mkdirSync(join(this.cacheFilePath, ".."), { recursive: true });
    const data: CacheFile = {
      sessions: Object.fromEntries(this.entries),
      hookWorkspaces: Object.fromEntries(this.hookWorkspaces),
    };
    await Bun.write(this.cacheFilePath, JSON.stringify(data, null, 2));
    this.dirty = false;
  }

  /** True when recordWorkspace changed something not yet saved. */
  get isDirty(): boolean {
    return this.dirty;
  }

  /**
   * Remember the workspace an agy hook reported for a conversation. Returns
   * true when this changed the cache.
   */
  recordWorkspace(conversationId: string, workspacePath: string): boolean {
    const id = conversationId.toLowerCase();
    if (!isAntigravityConversationId(id) || !workspacePath) return false;
    if (this.hookWorkspaces.get(id) === workspacePath) return false;
    this.hookWorkspaces.set(id, workspacePath);
    const entry = this.entries.get(id);
    if (entry) entry.workspacePath = workspacePath;
    this.dirty = true;
    return true;
  }

  scan(): void {
    if (!existsSync(this.brainDir)) return;

    let names: string[];
    try {
      names = readdirSync(this.brainDir);
    } catch {
      return;
    }

    const newEntries = new Map<string, AntigravityCachedSession>();
    const newPathIndex = new Map<string, string>();

    for (const name of names) {
      if (!isAntigravityConversationId(name)) continue;
      const id = name.toLowerCase();
      const paths = transcriptPathsFor(name, this.brainDir);
      const filePath = existsSync(paths.full)
        ? paths.full
        : existsSync(paths.truncated)
          ? paths.truncated
          : undefined;
      if (!filePath) continue;

      let stat: ReturnType<typeof statSync>;
      try {
        stat = statSync(filePath);
      } catch {
        continue;
      }

      const hookWorkspace = this.hookWorkspaces.get(id);
      const existing = this.entries.get(id);
      if (
        existing
        && existing.filePath === filePath
        && existing.fileMtime === stat.mtimeMs
        && existing.fileSize === stat.size
      ) {
        if (hookWorkspace) existing.workspacePath = hookWorkspace;
        newEntries.set(id, existing);
        newPathIndex.set(filePath, id);
        continue;
      }

      // The truncated transcript has the same steps with shorter fields,
      // so read the prompt from it when it exists.
      const head = readHead(existsSync(paths.truncated) ? paths.truncated : filePath);
      const { firstPrompt, createdAt } = extractPromptAndTime(head);

      newEntries.set(id, {
        conversationId: id,
        filePath,
        fileMtime: stat.mtimeMs,
        fileSize: stat.size,
        workspacePath:
          hookWorkspace
          ?? existing?.workspacePath
          ?? readWorkspaceFromDb(join(this.conversationsDir, `${name}.db`)),
        firstPrompt,
        createdAt,
        modifiedAt: new Date(stat.mtimeMs).toISOString(),
      });
      newPathIndex.set(filePath, id);
    }

    this.entries = newEntries;
    this.pathIndex = newPathIndex;
  }

  sessions(scope: "all" | "project", workspacePath?: string): AntigravitySessionSummaryData[] {
    const result: AntigravitySessionSummaryData[] = [];
    for (const entry of this.entries.values()) {
      if (scope === "project" && (!workspacePath || entry.workspacePath !== workspacePath)) continue;
      result.push({
        filePath: entry.filePath,
        firstPrompt: entry.firstPrompt ?? "Untitled Session",
        createdAt: entry.createdAt,
        modifiedAt: entry.modifiedAt,
        conversationId: entry.conversationId,
      });
    }
    return result.sort((a, b) => (b.modifiedAt ?? "").localeCompare(a.modifiedAt ?? ""));
  }

  sessionByFilePath(path: string): AntigravityCachedSession | undefined {
    const id = this.pathIndex.get(path);
    return id ? this.entries.get(id) : undefined;
  }

  sessionByConversationId(conversationId: string): AntigravityCachedSession | undefined {
    return this.entries.get(conversationId.toLowerCase());
  }

  /** Conversation directories (relative to the brain dir) for `workspacePath`. */
  projectDirsForWorkspace(workspacePath: string): string[] {
    const dirs: string[] = [];
    for (const entry of this.entries.values()) {
      if (entry.workspacePath === workspacePath) dirs.push(entry.conversationId);
    }
    return dirs;
  }

  private rebuildPathIndex(): void {
    this.pathIndex.clear();
    for (const [id, entry] of this.entries) this.pathIndex.set(entry.filePath, id);
  }
}

function readHead(filePath: string): string {
  let fd: number | undefined;
  try {
    fd = openSync(filePath, "r");
    const buf = Buffer.alloc(HEAD_BYTES);
    const n = readSync(fd, buf, 0, HEAD_BYTES, 0);
    return buf.subarray(0, n).toString("utf8");
  } catch {
    return "";
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function extractPromptAndTime(text: string): { firstPrompt?: string; createdAt?: string } {
  let firstPrompt: string | undefined;
  let createdAt: string | undefined;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    if (!createdAt) {
      try {
        const obj = JSON.parse(line);
        if (typeof obj?.created_at === "string") createdAt = obj.created_at;
      } catch {
        // Partial last line of the head read.
      }
    }
    const result = parseLine(line);
    if (result.kind === "message" && result.message.type === "user" && result.message.textContent) {
      firstPrompt = result.message.textContent;
      break;
    }
  }
  return { firstPrompt, createdAt };
}

/**
 * First workspace in a conversation's SQLite metadata. The blob is an
 * undocumented protobuf; workspace roots appear in it as length-prefixed
 * `file://` URI strings, so read the length prefix in front of the first
 * one rather than decoding the whole message.
 */
export function readWorkspaceFromDb(dbPath: string): string | undefined {
  if (!existsSync(dbPath)) return undefined;
  // agy's databases are in WAL mode, and a plain read-only open of a
  // finished conversation's db fails with SQLITE_CANTOPEN in practice. Fall
  // back to an immutable open, which skips locking and the WAL; the first
  // attempt still covers live conversations whose WAL holds recent writes.
  const immutableUri = `file:${dbPath.split("/").map(encodeURIComponent).join("/")}?immutable=1`;
  for (const target of [dbPath, immutableUri]) {
    let db: Database | undefined;
    try {
      db = new Database(target, { readonly: true });
      const row = db
        .query("SELECT data FROM trajectory_metadata_blob WHERE id = 'main'")
        .get() as { data?: Uint8Array } | null;
      return row?.data ? workspaceFromMetadataBlob(row.data) : undefined;
    } catch {
      // Try the next way of opening it.
    } finally {
      try {
        db?.close();
      } catch {
        // ignore
      }
    }
  }
  return undefined;
}

const FILE_URI = new TextEncoder().encode("file://");

export function workspaceFromMetadataBlob(blob: Uint8Array): string | undefined {
  for (let i = indexOf(blob, FILE_URI, 0); i >= 0; i = indexOf(blob, FILE_URI, i + 1)) {
    const length = varintBefore(blob, i);
    if (length === undefined || length <= FILE_URI.length || i + length > blob.length) continue;
    const uri = new TextDecoder().decode(blob.subarray(i, i + length));
    let path: string;
    try {
      path = decodeURIComponent(new URL(uri).pathname);
    } catch {
      continue;
    }
    if (!path.startsWith("/") || path.includes(INJECTION_DIR_MARKER)) continue;
    return path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path;
  }
  return undefined;
}

/** Length of a protobuf string field ending at `end`, from its 1–2 byte varint prefix. */
function varintBefore(buf: Uint8Array, end: number): number | undefined {
  if (end < 1) return undefined;
  const last = buf[end - 1]!;
  if (last >= 0x80) return undefined;
  if (end >= 2 && buf[end - 2]! >= 0x80) {
    if (end >= 3 && buf[end - 3]! >= 0x80) return undefined; // >2-byte lengths: not a path
    return (buf[end - 2]! & 0x7f) | (last << 7);
  }
  return last;
}

function indexOf(haystack: Uint8Array, needle: Uint8Array, from: number): number {
  outer: for (let i = from; i <= haystack.length - needle.length; i++) {
    for (let j = 0; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) continue outer;
    }
    return i;
  }
  return -1;
}

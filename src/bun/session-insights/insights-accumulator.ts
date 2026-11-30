// ============================================================
// InsightsAccumulator — agent-agnostic state built up while walking a
// coding-agent transcript, for the right toolbar's session panel.
//
// The per-agent readers (claude-insights.ts, codex-insights.ts and the
// generic SessionMessage fallback) translate their record shapes into
// the calls below. Everything here is incremental: a reader can feed
// records appended since the last poll and the state stays correct.
// ============================================================

import { basename, isAbsolute, resolve } from "node:path";
import type {
  SessionArtifact,
  SessionChangedFile,
  SessionContextCategory,
  SessionPullRequest,
  SessionSource,
} from "../../shared/ipc-types";

export type ContextCategoryKey = SessionContextCategory["key"];

export const CONTEXT_CATEGORY_LABELS: Record<ContextCategoryKey, string> = {
  system: "System prompt & tools",
  attachments: "Memory & reminders",
  user: "User messages",
  assistant: "Assistant messages",
  toolCalls: "Tool calls",
  toolResults: "Tool results",
};

const PR_URL = /https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/g;
const HTTP_URL = /https?:\/\/[^\s"'`<>\\)\]}]+/g;
const ARTIFACT_ID = /\b(?:page_id|diagram_id|markdown_id)\W+([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;
const PUBLISHED_URL = /https:\/\/claude\.ai\/(?:code\/)?artifact\/[\w-]+/;
const PATCH_FILE =/^\*\*\* (Add|Update|Delete) File: (.+)$/;

export interface ReplaceEdit {
  oldText: string;
  newText: string;
  all: boolean;
}

/** One recorded change to a file, enough to undo it against the current text. */
export type FileEditOp =
  | { kind: "replace"; edits: ReplaceEdit[] }
  /** Whole-file write; `created` comes from the tool result when it says so. */
  | { kind: "write"; created?: boolean }
  /** The edit created the file (Codex "Add File"). */
  | { kind: "create" }
  /** An edit that can't be undone textually (notebook edits, deletes). */
  | { kind: "opaque" };

interface PendingCall {
  name: string;
  input: unknown;
  artifactKey?: string;
  writeOp?: Extract<FileEditOp, { kind: "write" }>;
  createsPR: boolean;
}

export class InsightsAccumulator {
  cwd?: string;
  gitBranch?: string;
  isWorktree?: boolean;
  title?: string;
  model?: string;
  usedTokens?: number;
  windowTokens?: number;
  compactions = 0;
  turns = 0;
  toolCalls = 0;

  readonly additionalDirs = new Set<string>();
  readonly files = new Map<string, SessionChangedFile>();
  readonly artifacts = new Map<string, SessionArtifact>();
  readonly pullRequests = new Map<string, SessionPullRequest>();
  readonly sources = new Map<string, SessionSource>();
  /** Every recorded edit per file, in order, for reconstructing the pre-session version. */
  readonly editOps = new Map<string, FileEditOp[]>();
  /** Claude Code file-history backups (lowest version seen per file). */
  readonly fileBackups = new Map<string, { version: number; backupFileName: string | null }>();

  /** Characters currently in context, per category. Reset by compaction. */
  readonly chars: Record<ContextCategoryKey, number> = emptyChars();

  private readonly pending = new Map<string, PendingCall>();
  private provisionalArtifacts = 0;

  addChars(key: ContextCategoryKey, n: number): void {
    if (n > 0) this.chars[key] += n;
  }

  /** A compaction replaces the conversation with a summary. */
  compacted(): void {
    this.compactions += 1;
    for (const key of Object.keys(this.chars) as ContextCategoryKey[]) {
      // The system prompt survives compaction; the conversation does not.
      if (key !== "system") this.chars[key] = 0;
    }
  }

  addDirectory(dir: string): void {
    const trimmed = dir.trim();
    if (!trimmed || trimmed === this.cwd) return;
    this.additionalDirs.add(trimmed);
  }

  /** Record a tool invocation. `id` links it to a later `toolResult`. */
  toolCall(id: string | undefined, name: string, input: unknown, timestamp?: string): void {
    this.toolCalls += 1;
    const obj = asObject(input);
    const lower = name.toLowerCase();
    const command = commandText(input);

    const writeOp = this.recordFileEdits(lower, obj, command ?? (typeof input === "string" ? input : undefined), timestamp);
    this.recordSources(name, lower, input, obj, timestamp);
    const artifactKey = this.recordArtifact(lower, obj, id, timestamp);

    const createsPR =
      /create_pull_request/.test(lower) || (command !== undefined && /\bgh\s+pr\s+create\b/.test(command));
    if (id) this.pending.set(id, { name, input, artifactKey, createsPR, writeOp });
  }

  toolResult(id: string | undefined, text: string, _timestamp?: string): void {
    if (!id) return;
    const call = this.pending.get(id);
    if (!call) return;
    this.pending.delete(id);

    if (call.createsPR) this.scanPullRequests(text);
    if (call.writeOp) {
      if (/^File created successfully/.test(text)) call.writeOp.created = true;
      else if (/has been (updated|overwritten)/.test(text)) call.writeOp.created = false;
    }

    const artifact = call.artifactKey ? this.artifacts.get(call.artifactKey) : undefined;
    if (call.artifactKey && artifact?.kind === "published") {
      const match = PUBLISHED_URL.exec(text);
      this.artifacts.delete(call.artifactKey);
      if (!match) return; // publish failed or was refused
      const url = match[0];
      const existing = this.artifacts.get(url);
      if (existing) {
        existing.updates += 1;
        existing.lastAt = artifact.lastAt ?? existing.lastAt;
        existing.filePath = artifact.filePath ?? existing.filePath;
      } else {
        this.artifacts.set(url, { ...artifact, url });
      }
    } else if (call.artifactKey) {
      const match = ARTIFACT_ID.exec(text);
      if (match && artifact && !artifact.id) {
        const realId = match[1]!.toLowerCase();
        this.artifacts.delete(call.artifactKey);
        const existing = this.artifacts.get(realId);
        if (existing) {
          existing.updates += 1;
          existing.title = artifact.title;
          existing.lastAt = artifact.lastAt ?? existing.lastAt;
        } else {
          this.artifacts.set(realId, { ...artifact, id: realId });
        }
      }
    }
  }

  /** Agents whose transcripts carry no tool results: take PR links from what the agent said. */
  scanPullRequests(text: string): void {
    for (const m of text.matchAll(PR_URL)) {
      const url = m[0];
      if (!this.pullRequests.has(url)) {
        this.pullRequests.set(url, { url, repo: m[1]!, number: Number(m[2]) });
      }
    }
  }

  private resolvePath(p: string): string {
    if (isAbsolute(p) || !this.cwd) return p;
    return resolve(this.cwd, p);
  }

  private touchFile(path: string, added: number, removed: number, timestamp?: string, op?: FileEditOp): string {
    const abs = this.resolvePath(path.trim());
    const existing = this.files.get(abs);
    if (existing) {
      existing.edits += 1;
      existing.added += added;
      existing.removed += removed;
      if (timestamp) existing.lastAt = timestamp;
    } else {
      this.files.set(abs, { path: abs, edits: 1, added, removed, lastAt: timestamp });
    }
    if (op) {
      const ops = this.editOps.get(abs);
      if (ops) ops.push(op);
      else this.editOps.set(abs, [op]);
    }
    return abs;
  }

  /** Claude file-history snapshot entry; the lowest version per file wins. */
  recordFileBackup(path: string, version: number, backupFileName: string | null): void {
    const abs = this.resolvePath(path);
    const existing = this.fileBackups.get(abs);
    if (!existing || version < existing.version) this.fileBackups.set(abs, { version, backupFileName });
  }

  /** Returns the Write op so its tool result can say whether the file was created. */
  private recordFileEdits(
    lower: string,
    obj: Record<string, unknown> | null,
    text: string | undefined,
    timestamp?: string,
  ): Extract<FileEditOp, { kind: "write" }> | undefined {
    const path = obj ? stringField(obj, "file_path", "path", "notebook_path") : undefined;
    if (path && (lower === "edit" || lower === "str_replace" || lower === "str_replace_based_edit_tool")) {
      const oldText = str(obj!.old_string ?? obj!.old_str);
      const newText = str(obj!.new_string ?? obj!.new_str);
      this.touchFile(path, lineCount(newText), lineCount(oldText), timestamp, {
        kind: "replace",
        edits: [{ oldText, newText, all: obj!.replace_all === true }],
      });
      return undefined;
    }
    if (path && lower === "multiedit" && Array.isArray(obj!.edits)) {
      let added = 0;
      let removed = 0;
      const edits: ReplaceEdit[] = [];
      for (const e of obj!.edits) {
        const edit = asObject(e);
        if (!edit) continue;
        const oldText = str(edit.old_string);
        const newText = str(edit.new_string);
        added += lineCount(newText);
        removed += lineCount(oldText);
        edits.push({ oldText, newText, all: edit.replace_all === true });
      }
      this.touchFile(path, added, removed, timestamp, { kind: "replace", edits });
      return undefined;
    }
    if (path && (lower === "write" || lower === "create")) {
      const op: Extract<FileEditOp, { kind: "write" }> = { kind: "write" };
      this.touchFile(path, lineCount(obj!.content ?? obj!.file_text), 0, timestamp, op);
      return op;
    }
    if (path && lower === "notebookedit") {
      this.touchFile(path, lineCount(obj!.new_source), 0, timestamp, { kind: "opaque" });
      return undefined;
    }
    // Codex: apply_patch as its own tool, or as a heredoc inside a shell call.
    const patch = lower === "apply_patch" ? (text ?? (obj ? stringField(obj, "input", "patch") : undefined)) : text;
    if (patch && patch.includes("*** Begin Patch")) this.recordPatch(patch, timestamp);
    return undefined;
  }

  private recordPatch(patch: string, timestamp?: string): void {
    let current: { path: string; action: string } | null = null;
    let added = 0;
    let removed = 0;
    let hunks: ReplaceEdit[] = [];
    let oldLines: string[] = [];
    let newLines: string[] = [];
    const endHunk = () => {
      if (oldLines.length || newLines.length) {
        hunks.push({ oldText: oldLines.join("\n"), newText: newLines.join("\n"), all: false });
      }
      oldLines = [];
      newLines = [];
    };
    const flush = () => {
      endHunk();
      if (current) {
        const op: FileEditOp =
          current.action === "Add" ? { kind: "create" } : current.action === "Delete" ? { kind: "opaque" } : { kind: "replace", edits: hunks };
        this.touchFile(current.path, added, removed, timestamp, op);
      }
      current = null;
      added = 0;
      removed = 0;
      hunks = [];
    };
    for (const line of patch.split("\n")) {
      const header = PATCH_FILE.exec(line);
      if (header) {
        flush();
        current = { action: header[1]!, path: header[2]! };
        continue;
      }
      if (!current) continue;
      if (line.startsWith("*** End of File")) continue;
      if (line.startsWith("*** ")) {
        // "*** Move to:" — the old path's history can't follow the file.
        if (line.startsWith("*** Move to:")) hunks = [];
        continue;
      }
      if (line.startsWith("@@")) {
        endHunk();
        continue;
      }
      if (line.startsWith("+")) {
        added += 1;
        newLines.push(line.slice(1));
      } else if (line.startsWith("-")) {
        removed += 1;
        oldLines.push(line.slice(1));
      } else {
        const ctx = line.startsWith(" ") ? line.slice(1) : line;
        oldLines.push(ctx);
        newLines.push(ctx);
      }
    }
    flush();
  }

  private addSource(target: string, kind: SessionSource["kind"], timestamp?: string): void {
    const cleaned = kind === "fetch" ? target.replace(/[.,;:]+$/, "") : target.trim();
    if (!cleaned) return;
    const key = `${kind}:${cleaned}`;
    const existing = this.sources.get(key);
    if (existing) {
      existing.count += 1;
      if (timestamp) existing.lastAt = timestamp;
    } else {
      this.sources.set(key, { target: cleaned, kind, count: 1, lastAt: timestamp });
    }
  }

  private recordSources(
    name: string,
    lower: string,
    input: unknown,
    obj: Record<string, unknown> | null,
    timestamp?: string,
  ): void {
    if (name === "WebSearch" || lower === "web_search" || lower === "google_web_search") {
      const query = obj ? stringField(obj, "query", "q") : undefined;
      if (query) this.addSource(query, "search", timestamp);
      return;
    }
    if (name === "WebFetch" || lower === "web_fetch") {
      const url = obj ? stringField(obj, "url") : undefined;
      if (url) this.addSource(url, "fetch", timestamp);
      return;
    }
    // Codex code-mode `exec` calling `tools.web__run({search_query, open})`.
    const raw = typeof input === "string" ? input : undefined;
    if (raw && /web__run|web\.run/.test(raw)) {
      for (const m of raw.matchAll(/\bq\\?"?\s*:\s*\\?"((?:[^"\\]|\\.)*)\\?"/g)) {
        this.addSource(unescapeJson(m[1]!), "search", timestamp);
      }
      for (const m of raw.matchAll(HTTP_URL)) this.addSource(m[0], "fetch", timestamp);
      return;
    }
    // Browser-automation tools (navigate, open_url, fetch, …).
    if (/navigate|fetch|browse|open_url|open_page|goto/.test(lower)) {
      const url = obj ? stringField(obj, "url", "uri") : undefined;
      if (url && /^https?:\/\//.test(url)) this.addSource(url, "fetch", timestamp);
    }
  }

  private recordArtifact(
    lower: string,
    obj: Record<string, unknown> | null,
    callId: string | undefined,
    timestamp?: string,
  ): string | undefined {
    // Claude Code's Artifact tool: a publish carries a local file and returns a claude.ai URL.
    if (lower === "artifact" && obj) {
      const filePath = stringField(obj, "file_path");
      const action = stringField(obj, "action") ?? "publish";
      if (!filePath || action !== "publish" || obj.asset === true) return undefined;
      const title = stringField(obj, "title") ?? basename(filePath).replace(/\.[^.]+$/, "");
      const key = `call:${callId ?? this.provisionalArtifacts++}`;
      this.artifacts.set(key, { kind: "published", title, filePath, updates: 1, lastAt: timestamp });
      return callId ? key : undefined;
    }
    const kind: SessionArtifact["kind"] | null = lower.endsWith("show_webpage")
      ? "webpage"
      : lower.endsWith("show_markdown")
        ? "markdown"
        : lower.endsWith("show_mermaid_diagram")
          ? "mermaid"
          : null;
    if (!kind) return undefined;
    const title = (obj && stringField(obj, "title")) || defaultArtifactTitle(kind);
    const explicitId = obj ? stringField(obj, "page_id", "diagram_id", "markdown_id") : undefined;
    if (explicitId) {
      const id = explicitId.toLowerCase();
      const existing = this.artifacts.get(id);
      if (existing) {
        existing.updates += 1;
        existing.title = title;
        if (timestamp) existing.lastAt = timestamp;
      } else {
        this.artifacts.set(id, { id, kind, title, updates: 1, lastAt: timestamp });
      }
      return undefined;
    }
    const key = `call:${callId ?? this.provisionalArtifacts++}`;
    this.artifacts.set(key, { kind, title, updates: 1, lastAt: timestamp });
    return key;
  }
}

function emptyChars(): Record<ContextCategoryKey, number> {
  return { system: 0, attachments: 0, user: 0, assistant: 0, toolCalls: 0, toolResults: 0 };
}

function defaultArtifactTitle(kind: SessionArtifact["kind"]): string {
  if (kind === "webpage") return "Webpage";
  if (kind === "mermaid") return "Diagram";
  return "Document";
}

export function asObject(value: unknown): Record<string, unknown> | null {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  if (typeof value === "string" && value.startsWith("{")) {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch {
      /* not JSON */
    }
  }
  return null;
}

function stringField(obj: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const v = obj[key];
    if (typeof v === "string" && v) return v;
  }
  return undefined;
}

/** Shell command text from Claude `Bash` / Codex `shell` / `exec_command` inputs. */
export function commandText(input: unknown): string | undefined {
  const obj = asObject(input);
  if (!obj) return undefined;
  const cmd = obj.command ?? obj.cmd;
  if (typeof cmd === "string") return cmd;
  if (Array.isArray(cmd)) return cmd.filter((c) => typeof c === "string").join(" ");
  return undefined;
}

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function lineCount(value: unknown): number {
  if (typeof value !== "string" || value.length === 0) return 0;
  const lines = value.split("\n");
  return lines[lines.length - 1] === "" ? lines.length - 1 : lines.length;
}

function unescapeJson(s: string): string {
  try {
    return JSON.parse(`"${s}"`);
  } catch {
    return s;
  }
}

/** Flatten a tool-result payload (string, content blocks, `{content}`) to text. */
export function flattenText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(flattenText).join("\n");
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    if (typeof obj.text === "string") return obj.text;
    if ("content" in obj) return flattenText(obj.content);
    if ("output" in obj) return flattenText(obj.output);
  }
  return "";
}

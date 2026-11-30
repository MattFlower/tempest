// ============================================================
// SessionInsightsService — answers the right toolbar's "what is this
// session doing?" query for one coding-agent tab.
//
// Claude and Codex transcripts are read incrementally: each poll reads
// only the bytes appended since the last one, so a long session costs
// one full parse and then small deltas. Pi and Antigravity go through
// their HistoryAggregator parsers (no token usage available) and are
// re-parsed only when the file changes.
// ============================================================

import { closeSync, existsSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { homedir, hostname, release, userInfo } from "node:os";
import { join } from "node:path";
import type {
  SessionArtifact,
  SessionContextCategory,
  SessionFileBaseline,
  SessionFileBaselineRequest,
  SessionInsights,
  SessionInsightsAgentKind,
  SessionInsightsRequest,
} from "../../shared/ipc-types";
import { committedVersion, undoEdits } from "./file-baseline";
import type { HistoryAggregator } from "../history/history-aggregator";
import { isCompressedRollout, isRolloutFile, readRolloutText } from "../history/codex-rollout-file";
import { transcriptPathsFor } from "../history/antigravity-paths";
import { CONTEXT_CATEGORY_LABELS, InsightsAccumulator, asObject, type ContextCategoryKey } from "./insights-accumulator";
import { claudeContextWindow, ingestClaudeRecord } from "./claude-insights";
import { ingestCodexRecord } from "./codex-insights";

const CHARS_PER_TOKEN = 4;
const MAX_CACHED = 24;
const NEWLINE = 0x0a;
/** How long a failed transcript lookup is remembered (a new session writes its file shortly). */
const MISS_TTL_MS = 10_000;

interface CachedParse {
  kind: SessionInsightsAgentKind;
  acc: InsightsAccumulator;
  /** Bytes consumed (through the last complete line). */
  offset: number;
  size: number;
  mtimeMs: number;
}

export interface SessionInsightsServiceOptions {
  claudeDir?: string;
  codexDir?: string;
  /** Map a show_* artifact id to its rendered HTML file, if it still exists. */
  artifactFile?: (kind: SessionArtifact["kind"], id: string) => string | undefined;
}

export class SessionInsightsService {
  private readonly cache = new Map<string, CachedParse>();
  private readonly transcriptPaths = new Map<string, string>();
  private readonly misses = new Map<string, number>();
  private readonly claudeDir: string;
  private readonly codexDir: string;
  private readonly artifactFile?: SessionInsightsServiceOptions["artifactFile"];

  constructor(
    private readonly aggregator: HistoryAggregator,
    options: SessionInsightsServiceOptions = {},
  ) {
    this.claudeDir = options.claudeDir ?? join(homedir(), ".claude");
    this.codexDir = options.codexDir ?? join(homedir(), ".codex");
    this.artifactFile = options.artifactFile;
  }

  async getInsights(req: SessionInsightsRequest): Promise<SessionInsights> {
    const transcriptPath =
      req.agentKind && req.sessionId ? this.resolveTranscript(req.agentKind, req.sessionId, req.workspacePath) : undefined;
    let acc: InsightsAccumulator | undefined;
    if (transcriptPath && req.agentKind) {
      try {
        acc = await this.parse(req.agentKind, transcriptPath);
      } catch (err) {
        console.warn(`[session-insights] Failed to read ${transcriptPath}:`, err);
      }
    }
    return this.build(req, transcriptPath, acc);
  }

  /** The file as it was before this session changed it (see file-baseline.ts). */
  async getFileBaseline(req: SessionFileBaselineRequest): Promise<SessionFileBaseline> {
    const transcriptPath =
      req.agentKind && req.sessionId ? this.resolveTranscript(req.agentKind, req.sessionId, req.workspacePath) : undefined;
    if (transcriptPath && req.agentKind) {
      try {
        const acc = await this.parse(req.agentKind, transcriptPath);
        const backup = acc.fileBackups.get(req.filePath);
        if (backup?.version === 1 && req.agentKind === "claude" && req.sessionId) {
          if (backup.backupFileName === null) return { content: "", source: "session-start" };
          const file = Bun.file(join(this.claudeDir, "file-history", req.sessionId, backup.backupFileName));
          if (await file.exists()) return { content: await file.text(), source: "session-start" };
        }
        const ops = acc.editOps.get(req.filePath);
        if (ops?.length) {
          const current = Bun.file(req.filePath);
          const text = (await current.exists()) ? await current.text() : "";
          const undone = undoEdits(text, ops);
          if (undone !== null) return { content: undone, source: "session-start" };
        }
      } catch (err) {
        console.warn(`[session-insights] Baseline for ${req.filePath} failed:`, err);
      }
    }
    const committed = await committedVersion(req.filePath);
    return committed !== null ? { content: committed, source: "commit" } : { content: null, source: "none" };
  }

  // --- Transcript lookup ---

  resolveTranscript(kind: SessionInsightsAgentKind, sessionId: string, workspacePath: string): string | undefined {
    const key = `${kind}:${sessionId}`;
    const cached = this.transcriptPaths.get(key);
    if (cached && existsSync(cached)) return cached;
    const missedAt = this.misses.get(key);
    if (missedAt !== undefined && Date.now() - missedAt < MISS_TTL_MS) return undefined;

    let found: string | undefined;
    if (kind === "pi") found = existsSync(sessionId) ? sessionId : undefined;
    else if (kind === "claude") found = this.findClaudeTranscript(sessionId, workspacePath);
    else if (kind === "codex") found = this.findCodexRollout(sessionId);
    else if (kind === "antigravity") {
      const paths = transcriptPathsFor(sessionId);
      found = existsSync(paths.full) ? paths.full : existsSync(paths.truncated) ? paths.truncated : undefined;
    }
    if (found) {
      this.transcriptPaths.set(key, found);
      this.misses.delete(key);
    } else {
      this.misses.set(key, Date.now());
    }
    return found;
  }

  private findClaudeTranscript(sessionId: string, workspacePath: string): string | undefined {
    if (!/^[\w-]+$/.test(sessionId)) return undefined;
    const projects = join(this.claudeDir, "projects");
    const file = `${sessionId}.jsonl`;
    for (const encoded of [workspacePath.replace(/[^a-zA-Z0-9]/g, "-"), workspacePath.replace(/\//g, "-")]) {
      const candidate = join(projects, encoded, file);
      if (existsSync(candidate)) return candidate;
    }
    // The agent may have been started in (or cd'd to) a different directory.
    try {
      for (const dir of readdirSync(projects)) {
        const candidate = join(projects, dir, file);
        if (existsSync(candidate)) return candidate;
      }
    } catch {
      /* no projects dir */
    }
    return undefined;
  }

  private findCodexRollout(sessionId: string): string | undefined {
    const root = join(this.codexDir, "sessions");
    const desc = (dir: string) => {
      try {
        return readdirSync(dir).sort().reverse();
      } catch {
        return [];
      }
    };
    for (const y of desc(root)) {
      for (const m of desc(join(root, y))) {
        for (const d of desc(join(root, y, m))) {
          const dayDir = join(root, y, m, d);
          const hits = desc(dayDir).filter((f) => isRolloutFile(f) && f.includes(sessionId));
          // Prefer the plain file: it is the one still being appended to.
          const plain = hits.find((f) => !isCompressedRollout(f));
          if (plain || hits[0]) return join(dayDir, plain ?? hits[0]!);
        }
      }
    }
    return undefined;
  }

  // --- Parsing ---

  private async parse(kind: SessionInsightsAgentKind, path: string): Promise<InsightsAccumulator> {
    const stat = statSync(path);
    let entry = this.cache.get(path);
    if (entry && entry.kind === kind && entry.size === stat.size && entry.mtimeMs === stat.mtimeMs) {
      this.touch(path, entry);
      return entry.acc;
    }

    const incremental = (kind === "claude" || kind === "codex") && !isCompressedRollout(path);
    if (!entry || entry.kind !== kind || !incremental || stat.size < entry.offset) {
      entry = { kind, acc: new InsightsAccumulator(), offset: 0, size: 0, mtimeMs: 0 };
    }

    if (incremental) {
      const ingest = kind === "claude" ? ingestClaudeRecord : ingestCodexRecord;
      entry.offset = readAppendedLines(path, entry.offset, stat.size, (line) => {
        try {
          ingest(entry!.acc, JSON.parse(line));
        } catch {
          /* partial or malformed line */
        }
      });
    } else if (kind === "codex") {
      const text = await readRolloutText(path);
      for (const line of text.split("\n")) {
        if (!line) continue;
        try {
          ingestCodexRecord(entry.acc, JSON.parse(line));
        } catch {
          /* malformed line */
        }
      }
      entry.offset = stat.size;
    } else {
      await this.ingestGeneric(entry.acc, path);
      entry.offset = stat.size;
    }

    entry.size = stat.size;
    entry.mtimeMs = stat.mtimeMs;
    this.touch(path, entry);
    return entry.acc;
  }

  /** Pi / Antigravity: the history parsers' normalized messages (no tool results, no usage). */
  private async ingestGeneric(acc: InsightsAccumulator, path: string): Promise<void> {
    const messages = await this.aggregator.getMessages(path);
    for (const msg of messages) {
      if (msg.type === "user") {
        acc.turns += 1;
        acc.addChars("user", msg.text.length);
        continue;
      }
      if (msg.type !== "assistant") continue;
      acc.addChars("assistant", msg.text.length);
      acc.scanPullRequests(msg.text);
      for (const tc of msg.toolCalls ?? []) {
        acc.toolCall(undefined, tc.tool, asObject(tc.input) ?? tc.input, msg.timestamp);
      }
    }
  }

  private touch(path: string, entry: CachedParse): void {
    this.cache.delete(path);
    this.cache.set(path, entry);
    while (this.cache.size > MAX_CACHED) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }
  }

  // --- Result ---

  private build(req: SessionInsightsRequest, transcriptPath: string | undefined, acc?: InsightsAccumulator): SessionInsights {
    const byRecent = <T extends { lastAt?: string }>(a: T, b: T) => (b.lastAt ?? "").localeCompare(a.lastAt ?? "");
    const artifacts = acc
      ? [...acc.artifacts.values()]
          // A show_* call whose result never arrived (still running, or failed).
          .filter((a) => a.kind === "published" || a.id)
          .map((a) =>
            a.kind === "published" ? a : { ...a, filePath: this.artifactFile?.(a.kind, a.id!) },
          )
      : [];

    return {
      agentKind: req.agentKind,
      sessionId: req.sessionId,
      transcriptPath,
      title: acc?.title,
      machine: machineInfo(),
      cwd: acc?.cwd ?? req.workspacePath,
      gitBranch: acc?.gitBranch,
      isWorktree: acc?.isWorktree,
      additionalDirectories: acc ? [...acc.additionalDirs].filter((d) => d !== acc.cwd) : [],
      model: acc?.model,
      context: acc ? contextUsage(req.agentKind, acc) : undefined,
      files: acc ? [...acc.files.values()].sort(byRecent) : [],
      artifacts: artifacts.sort(byRecent),
      pullRequests: acc ? [...acc.pullRequests.values()] : [],
      sources: acc ? [...acc.sources.values()].sort(byRecent) : [],
      turns: acc?.turns ?? 0,
      toolCalls: acc?.toolCalls ?? 0,
    };
  }
}

/** Read complete lines in [offset, size); returns the offset after the last newline consumed. */
function readAppendedLines(path: string, offset: number, size: number, onLine: (line: string) => void): number {
  if (size <= offset) return offset;
  const fd = openSync(path, "r");
  try {
    const length = size - offset;
    const buf = Buffer.allocUnsafe(length);
    let read = 0;
    while (read < length) {
      const n = readSync(fd, buf, read, length - read, offset + read);
      if (n <= 0) break;
      read += n;
    }
    const end = buf.lastIndexOf(NEWLINE, read - 1);
    if (end < 0) return offset;
    let start = 0;
    while (start <= end) {
      const nl = buf.indexOf(NEWLINE, start);
      const stop = nl < 0 || nl > end ? end : nl;
      if (stop > start) onLine(buf.toString("utf8", start, stop));
      start = stop + 1;
    }
    return offset + end + 1;
  } finally {
    closeSync(fd);
  }
}

/**
 * Split the known context size across categories. Category sizes are
 * estimated from characters; whatever the estimate doesn't explain is the
 * system prompt + tool definitions. If the estimate overshoots, scale it down.
 */
export function contextUsage(kind: SessionInsightsAgentKind | undefined, acc: InsightsAccumulator) {
  const estimated = Object.fromEntries(
    (Object.keys(acc.chars) as ContextCategoryKey[]).map((k) => [k, Math.round(acc.chars[k] / CHARS_PER_TOKEN)]),
  ) as Record<ContextCategoryKey, number>;
  const used = acc.usedTokens;
  if (!used) return undefined;

  const conversationKeys: ContextCategoryKey[] = ["attachments", "user", "assistant", "toolCalls", "toolResults"];
  const conversation = conversationKeys.reduce((s, k) => s + estimated[k], 0) + estimated.system;
  const scale = conversation > used ? used / conversation : 1;
  const tokens = { ...estimated };
  for (const k of Object.keys(tokens) as ContextCategoryKey[]) tokens[k] = Math.round(tokens[k] * scale);
  const explained = conversationKeys.reduce((s, k) => s + tokens[k], 0);
  tokens.system = Math.max(0, used - explained);

  const categories: SessionContextCategory[] = (["system", ...conversationKeys] as ContextCategoryKey[])
    .map((key) => ({ key, label: CONTEXT_CATEGORY_LABELS[key], tokens: tokens[key] }))
    .filter((c) => c.tokens > 0);

  const windowTokens = acc.windowTokens ?? (kind === "claude" ? claudeContextWindow(acc.model, used) : undefined);
  if (!windowTokens) return undefined;
  return { usedTokens: used, windowTokens, categories, compactions: acc.compactions };
}

let cachedMachine: SessionInsights["machine"] | null = null;
function machineInfo(): SessionInsights["machine"] {
  if (cachedMachine) return cachedMachine;
  let user = "";
  try {
    user = userInfo().username;
  } catch {
    user = process.env.USER ?? "";
  }
  const platform = process.platform === "darwin" ? `macOS (Darwin ${release()})` : `${process.platform} ${release()}`;
  cachedMachine = { hostname: hostname().replace(/\.local$/, ""), user, platform: `${platform} · ${process.arch}` };
  return cachedMachine;
}

// ============================================================
// Antigravity History Store
//
// Coordinates the Antigravity metadata cache and a ripgrep searcher,
// implementing SessionHistoryProvider so the History Viewer and the VCS
// AI Context panel treat agy conversations like the other agents'.
// ============================================================

import { existsSync } from "node:fs";
import { join } from "node:path";
import type {
  ToolCallInfo as IPCToolCall,
  SessionMessage,
  SessionSummary,
} from "../../shared/ipc-types";
import { PathResolver } from "../config/path-resolver";
import { perfTrace } from "../perf-trace";
import { conversationIdFromTranscriptPath } from "./antigravity-paths";
import {
  AntigravityHistoryMetadataCache,
  type AntigravitySessionSummaryData,
} from "./antigravity-metadata-cache";
import { parseFile } from "./antigravity-transcript-parser";
import type { ParsedMessage } from "./jsonl-parser";
import { parseRipgrepJSON } from "./ripgrep-searcher";
import type { SessionHistoryProvider } from "./session-history-provider";

interface AntigravitySearchProvider {
  readonly isAvailable: boolean;
  /** Returns matching transcript file paths. */
  search(query: string, searchRoots: string[]): Promise<string[]>;
}

export class AntigravityHistoryStore implements SessionHistoryProvider {
  readonly providerId = "antigravity" as const;

  private readonly cache: AntigravityHistoryMetadataCache;
  private readonly searcher: AntigravitySearchProvider;
  private refreshTimer: ReturnType<typeof setInterval> | null = null;
  private initialized = false;

  get isSearchAvailable(): boolean {
    return this.searcher.isAvailable;
  }

  constructor(
    cache: AntigravityHistoryMetadataCache = new AntigravityHistoryMetadataCache(),
    searcher: AntigravitySearchProvider = new AntigravityRipgrepSearcher(),
  ) {
    this.cache = cache;
    this.searcher = searcher;
  }

  async initialize(): Promise<void> {
    if (this.initialized) return;
    await this.cache.load();
    this.cache.scan();
    await this.cache.save();
    this.initialized = true;
  }

  async getSessions(scope: "all" | "project", workspacePath?: string): Promise<SessionSummary[]> {
    if (!this.initialized) await this.initialize();
    return this.cache.sessions(scope, workspacePath).map(toSessionSummary);
  }

  async searchSessions(
    query: string,
    scope: "all" | "project",
    workspacePath?: string,
  ): Promise<SessionSummary[]> {
    if (!this.initialized) await this.initialize();

    const candidates = this.cache.sessions(scope, workspacePath);
    if (!this.searcher.isAvailable) {
      const needle = query.toLowerCase();
      return candidates
        .filter((s) => s.firstPrompt.toLowerCase().includes(needle))
        .map(toSessionSummary);
    }

    const roots =
      scope === "project"
        ? candidates.map((s) => join(this.cache.rootDir, s.conversationId))
        : [this.cache.rootDir];
    if (roots.length === 0) return [];

    const allowed = new Set(candidates.map((s) => s.conversationId));
    const seen = new Set<string>();
    const summaries: SessionSummary[] = [];
    for (const path of await this.searcher.search(query, roots)) {
      const id = conversationIdFromTranscriptPath(path, this.cache.rootDir);
      if (!id || seen.has(id) || !allowed.has(id)) continue;
      seen.add(id);
      const cached = this.cache.sessionByConversationId(id);
      if (!cached) continue;
      summaries.push({
        filePath: cached.filePath,
        firstPrompt: cached.firstPrompt ?? "Untitled Session",
        createdAt: cached.createdAt,
        modifiedAt: cached.modifiedAt,
        gitBranch: undefined,
      });
    }
    return summaries.sort((a, b) => (b.modifiedAt ?? "").localeCompare(a.modifiedAt ?? ""));
  }

  async getMessages(sessionFilePath: string): Promise<SessionMessage[]> {
    try {
      return (await parseFile(sessionFilePath)).map(toSessionMessage);
    } catch {
      return [];
    }
  }

  ownsSessionFile(sessionFilePath: string): boolean {
    return conversationIdFromTranscriptPath(sessionFilePath, this.cache.rootDir) !== undefined;
  }

  async sessionsWithToolCallsForFile(
    filePath: string,
    scope: "all" | "project",
    workspacePath?: string,
  ): Promise<SessionSummary[]> {
    if (!this.initialized) await this.initialize();

    const fileName = filePath.split("/").pop() ?? filePath;
    const matching: SessionSummary[] = [];
    for (const session of this.cache.sessions(scope, workspacePath)) {
      try {
        const messages = await parseFile(session.filePath);
        const hasEdit = messages.some(
          (msg: ParsedMessage) =>
            msg.type === "assistant"
            && msg.toolCalls.some(
              (tc) =>
                (tc.name === "Edit" || tc.name === "Write")
                && (tc.inputSummary.includes(filePath)
                  || tc.inputSummary.includes(fileName)
                  || (tc.fullInput != null && tc.fullInput.includes(filePath))),
            ),
        );
        if (hasEdit) matching.push(toSessionSummary(session));
      } catch {
        // Skip unreadable sessions
      }
    }
    return matching;
  }

  async refresh(): Promise<void> {
    this.cache.scan();
    await this.cache.save();
  }

  startRefreshTimer(): void {
    this.stopRefreshTimer();
    this.refreshTimer = setInterval(async () => {
      try {
        await perfTrace.measure("history.refresh", { provider: this.providerId }, () =>
          this.refresh(),
        );
      } catch (err) {
        console.error("[AntigravityHistoryStore] refresh error:", err);
      }
    }, 30_000);
  }

  stopRefreshTimer(): void {
    if (this.refreshTimer) {
      clearInterval(this.refreshTimer);
      this.refreshTimer = null;
    }
  }

  /**
   * Record the workspace an agy hook reported for a conversation, so
   * project-scoped history and AI Context find it. Persisted on the next
   * refresh.
   */
  recordWorkspace(conversationId: string, workspacePath: string): void {
    this.cache.recordWorkspace(conversationId, workspacePath);
  }

  /** Conversation id for a transcript path, for `agy --conversation <id>`. */
  resolveConversationId(filePath: string): string | undefined {
    return (
      this.cache.sessionByFilePath(filePath)?.conversationId
      ?? conversationIdFromTranscriptPath(filePath, this.cache.rootDir)
    );
  }
}

/** Full-text search over agy transcripts with ripgrep. */
export class AntigravityRipgrepSearcher implements AntigravitySearchProvider {
  private rgPath: string | null = null;

  constructor() {
    try {
      this.rgPath = new PathResolver().resolve("rg");
    } catch {
      this.rgPath = null;
    }
  }

  get isAvailable(): boolean {
    return this.rgPath !== null;
  }

  async search(query: string, searchRoots: string[]): Promise<string[]> {
    if (!this.rgPath) return [];
    const existing = searchRoots.filter((p) => existsSync(p));
    if (existing.length === 0) return [];
    try {
      const proc = Bun.spawn(
        [
          this.rgPath,
          "--json",
          "-i",
          "--max-count",
          "3",
          // Transcripts live under `.system_generated/`, which rg skips by default.
          "--hidden",
          "--glob",
          "transcript_full.jsonl",
          "--glob",
          "transcript.jsonl",
          "--",
          query,
          ...existing,
        ],
        { stdout: "pipe", stderr: "ignore" },
      );
      const stdout = await new Response(proc.stdout).text();
      await proc.exited;
      return parseRipgrepJSON(stdout);
    } catch {
      return [];
    }
  }
}

function toSessionSummary(data: AntigravitySessionSummaryData): SessionSummary {
  return {
    filePath: data.filePath,
    firstPrompt: data.firstPrompt,
    createdAt: data.createdAt,
    modifiedAt: data.modifiedAt,
    gitBranch: undefined,
  };
}

function toSessionMessage(msg: ParsedMessage): SessionMessage {
  return {
    type: msg.type as "user" | "assistant" | "system",
    text: msg.textContent ?? "",
    toolCalls: msg.toolCalls.map(
      (tc): IPCToolCall => ({
        tool: tc.name,
        summary: tc.inputSummary,
        input: tc.fullInput,
        inputParamCount: tc.inputParamCount,
      }),
    ),
    timestamp: msg.timestamp,
  };
}

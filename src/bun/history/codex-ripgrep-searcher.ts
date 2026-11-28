// ============================================================
// Codex Ripgrep Searcher
//
// Full-text search over Codex rollout JSONL files using ripgrep.
// Mirrors PiRipgrepSearcher but targets `~/.codex/sessions/`.
// When scoping to a project, callers pass the set of date-nested
// subdirs produced by CodexHistoryMetadataCache.projectDirsForWorkspace.
// ============================================================

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { PathResolver } from "../config/path-resolver";
import { parseRipgrepJSON } from "./ripgrep-searcher";
import { ROLLOUT_GLOB } from "./codex-rollout-file";

/** PATH for the rg child: rg's own directory and the usual tool dirs first. */
function searchPath(rgPath: string): string {
  const dirs = [
    dirname(rgPath),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/opt/local/bin",
    ...(process.env.PATH ?? "").split(delimiter),
  ].filter(Boolean);
  return [...new Set(dirs)].join(delimiter);
}

export class CodexRipgrepSearcher {
  private readonly sessionsDir: string;
  private rgPath: string | null = null;

  constructor(sessionsDir?: string) {
    this.sessionsDir =
      sessionsDir ?? join(homedir(), ".codex", "sessions");
    try {
      const resolver = new PathResolver();
      this.rgPath = resolver.resolve("rg");
    } catch {
      this.rgPath = null;
    }
  }

  get isAvailable(): boolean {
    return this.rgPath !== null;
  }

  async search(
    query: string,
    scope: "all" | "project",
    projectDirs?: string[],
  ): Promise<string[]> {
    if (!this.rgPath) return [];

    const searchPaths: string[] = [];
    if (scope === "project") {
      if (!projectDirs || projectDirs.length === 0) return [];
      for (const dir of projectDirs) {
        searchPaths.push(join(this.sessionsDir, dir));
      }
    } else {
      searchPaths.push(this.sessionsDir);
    }

    const existing = searchPaths.filter((p) => existsSync(p));
    if (existing.length === 0) return [];

    try {
      const proc = Bun.spawn(
        [
          this.rgPath,
          "--json",
          "-i",
          "--max-count",
          "3",
          // Newer Codex zstd-compresses rollouts; --search-zip has rg
          // decompress them by running the `zstd` binary from PATH.
          "--search-zip",
          "--glob",
          ROLLOUT_GLOB,
          "--",
          query,
          ...existing,
        ],
        {
          stdout: "pipe",
          stderr: "ignore",
          // A Finder-launched app has a minimal PATH; make sure rg can
          // find a Homebrew/MacPorts `zstd` next to itself.
          env: { ...process.env, PATH: searchPath(this.rgPath) },
        },
      );

      const stdout = await new Response(proc.stdout).text();
      await proc.exited;

      return parseRipgrepJSON(stdout);
    } catch {
      return [];
    }
  }
}

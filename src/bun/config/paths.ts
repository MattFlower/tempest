import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Root of all Tempest application data.
 * Override with TEMPEST_CONFIG_DIR for testing or custom installations.
 */
export const TEMPEST_DIR =
  process.env.TEMPEST_CONFIG_DIR ?? join(homedir(), ".config", "tempest");

// Config files
export const CONFIG_FILE = join(TEMPEST_DIR, "config.json");
export const REPOS_FILE = join(TEMPEST_DIR, "repos.json");
export const REPO_SETTINGS_FILE = join(TEMPEST_DIR, "repo-settings.json");

// Bookmarks
export const BOOKMARKS_DIR = join(TEMPEST_DIR, "bookmarks");

// Session / UI state
export const SESSION_STATE_FILE = join(TEMPEST_DIR, "session-state.json");

// Usage cache
export const CCUSAGE_STATE_FILE = join(TEMPEST_DIR, "ccusage-state.json");
export const SUBSCRIPTION_USAGE_FILE = join(TEMPEST_DIR, "subscription-usage.json");

// History cache
export const HISTORY_CACHE_FILE = join(TEMPEST_DIR, "history-cache.json");
export const PI_HISTORY_CACHE_FILE = join(TEMPEST_DIR, "pi-history-cache.json");
export const CODEX_HISTORY_CACHE_FILE = join(TEMPEST_DIR, "codex-history-cache.json");
export const ANTIGRAVITY_HISTORY_CACHE_FILE = join(TEMPEST_DIR, "antigravity-history-cache.json");

// Progress view cache
export const PROGRESS_CACHE_FILE = join(TEMPEST_DIR, "progress-cache.json");

// Scheduled non-interactive agent work
export const SCHEDULED_WORK_FILE = join(TEMPEST_DIR, "scheduled-work.json");

// Runtime sockets
export const HOOK_SOCKET = join(TEMPEST_DIR, "hook.sock");
export const PR_CHANNEL_SOCKET = join(TEMPEST_DIR, "pr-channel.sock");

// Webpage previews
export const WEBPAGE_PREVIEWS_DIR = join(TEMPEST_DIR, "webpage-previews");

// LSP server install root.
// Tempest manages its own copy of every language server under this directory:
// `package.json`, `bun.lock`, and a Tempest-written `manifest.json` recording
// which recipe is installed at which pinned version. `bun install` populates
// `node_modules/.bin/<server-binary>` which we spawn at runtime.
export const LSP_INSTALL_DIR = join(TEMPEST_DIR, "lsp");

// Release-build performance diagnostics.
export const PERF_LOG_DIR = join(TEMPEST_DIR, "perf");
export const PERF_LOG_FILE = join(PERF_LOG_DIR, "backend.jsonl");

// Mermaid diagrams (show_mermaid_diagram MCP tool)
export const MERMAID_DIAGRAMS_DIR = join(TEMPEST_DIR, "mermaid-diagrams");

// Markdown previews (show_markdown MCP tool)
export const MARKDOWN_PREVIEWS_DIR = join(TEMPEST_DIR, "markdown-previews");

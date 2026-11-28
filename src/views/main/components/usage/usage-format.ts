import type { UsageTokens } from "../../../../shared/ipc-types";

const AGENT_DISPLAY_NAMES: Record<string, string> = {
  claude: "Claude",
  antigravity: "Antigravity",
  codex: "Codex",
  pi: "Pi",
  opencode: "OpenCode",
  amp: "Amp",
  droid: "Droid",
  codebuff: "Codebuff",
  hermes: "Hermes",
  goose: "Goose",
  kilo: "Kilo",
  copilot: "Copilot",
  gemini: "Gemini",
  kimi: "Kimi",
  qwen: "Qwen",
  openclaw: "OpenClaw",
  grok: "Grok",
  zcode: "ZCode",
  cline: "Cline",
  dsh: "DeepSeek",
};

/** Convert workspace path to ccusage project slug: /Users/me/code → -Users-me-code */
export function projectSlug(path: string): string {
  return path.replace(/\//g, "-");
}

/** Compact token format for footer pills: 288, 4.4K, 12.7M */
export function formatTokensCompact(n: number): string {
  if (n >= 999_950) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}

/** Exact comma-separated token count for the detail popup: 163,409,497 */
export function formatTokensExact(n: number): string {
  return Math.round(n).toLocaleString("en-US");
}

/** Format dollar cost cleanly for table alignment. */
export function formatCost(cost: number): string {
  if (cost > 0 && cost < 0.01) return "<$0.01";
  return `$${cost.toFixed(2)}`;
}

/**
 * Compute cache read utilization as a percentage of all input-side tokens
 * (input + cache create + cache read). Returns null when there are no input tokens.
 */
export function computeCacheHitRate(data: UsageTokens): number | null {
  const totalInputContext =
    data.inputTokens + data.cacheCreationTokens + data.cacheReadTokens;
  if (totalInputContext <= 0) return null;
  return (data.cacheReadTokens / totalInputContext) * 100;
}

/** Map a ccusage agent identifier to a human-readable label. */
export function formatAgentName(agentId: string): string {
  const key = agentId.trim().toLowerCase();
  if (!key) return "Unknown";
  const mapped = AGENT_DISPLAY_NAMES[key];
  if (mapped) return mapped;
  return key.charAt(0).toUpperCase() + key.slice(1);
}

export interface AgentUsageRow {
  agent: string;
  label: string;
  usage: UsageTokens;
}

/** Sort per-agent usage rows by cost desc, then total tokens desc, then label asc. */
export function sortAgentBreakdowns(
  agentBreakdowns: Record<string, UsageTokens> | undefined,
): AgentUsageRow[] {
  if (!agentBreakdowns) return [];
  return Object.entries(agentBreakdowns)
    .map(([agent, usage]) => ({
      agent,
      label: formatAgentName(agent),
      usage,
    }))
    .sort((a, b) => {
      if (b.usage.totalCost !== a.usage.totalCost) {
        return b.usage.totalCost - a.usage.totalCost;
      }
      if (b.usage.totalTokens !== a.usage.totalTokens) {
        return b.usage.totalTokens - a.usage.totalTokens;
      }
      return a.label.localeCompare(b.label);
    });
}

/** Extract a concise display name from a workspace path. */
export function workspaceDisplayName(path: string): string {
  const trimmed = path.replace(/\/+$/, "");
  if (!trimmed) return path;
  const parts = trimmed.split("/");
  return parts[parts.length - 1] || trimmed;
}

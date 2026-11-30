// Pure helpers for the session panel (kept React-free for unit tests).

import { PaneTabKind, type SessionInsightsAgentKind } from "../../../../shared/ipc-types";
import type { PaneNode, PaneTab } from "../../models/pane-node";
import { allPanes } from "../../models/pane-node";

export const AGENT_TAB_KINDS: ReadonlySet<PaneTabKind> = new Set([
  PaneTabKind.Claude,
  PaneTabKind.Codex,
  PaneTabKind.Pi,
  PaneTabKind.Antigravity,
]);

export const AGENT_LABELS: Record<SessionInsightsAgentKind, string> = {
  claude: "Claude",
  codex: "Codex",
  pi: "Pi",
  antigravity: "Antigravity",
};

export interface AgentTabRef {
  tab: PaneTab;
  paneId: string;
}

export function agentTabsIn(tree: PaneNode | undefined): AgentTabRef[] {
  if (!tree) return [];
  const out: AgentTabRef[] = [];
  for (const pane of allPanes(tree)) {
    for (const tab of pane.tabs) {
      if (AGENT_TAB_KINDS.has(tab.kind)) out.push({ tab, paneId: pane.id });
    }
  }
  return out;
}

/**
 * Which agent tab the panel describes: the focused pane's agent tab when
 * there is one, else the last one the panel followed, else the first.
 */
export function pickAgentTab(
  tree: PaneNode | undefined,
  focusedPaneId: string | null | undefined,
  lastTabId: string | null | undefined,
): AgentTabRef | null {
  const tabs = agentTabsIn(tree);
  if (tabs.length === 0) return null;
  if (tree && focusedPaneId) {
    const pane = allPanes(tree).find((p) => p.id === focusedPaneId);
    const selected = pane?.tabs.find((t) => t.id === pane.selectedTabId);
    if (selected && AGENT_TAB_KINDS.has(selected.kind)) {
      return tabs.find((t) => t.tab.id === selected.id) ?? null;
    }
  }
  return tabs.find((t) => t.tab.id === lastTabId) ?? tabs[0]!;
}

/** Browser-pane URLs open in the workspace (http/https only; skips file:// previews). */
export function browserUrlsIn(tree: PaneNode | undefined): Array<{ url: string; label: string }> {
  if (!tree) return [];
  const seen = new Set<string>();
  const out: Array<{ url: string; label: string }> = [];
  for (const pane of allPanes(tree)) {
    for (const tab of pane.tabs) {
      const url = tab.browserURL;
      if (tab.kind !== PaneTabKind.Browser || !url || !/^https?:\/\//.test(url) || seen.has(url)) continue;
      seen.add(url);
      out.push({ url, label: tab.label });
    }
  }
  return out;
}

export function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${trim(n / 1_000_000)}M`;
  if (n >= 10_000) return `${Math.round(n / 1000)}k`;
  if (n >= 1000) return `${trim(n / 1000)}k`;
  return String(n);
}

function trim(v: number): string {
  return v.toFixed(1).replace(/\.0$/, "");
}

/** Shorten a path for display: relative to `cwd` when inside it, `~` for the home directory. */
export function displayPath(path: string, cwd: string | undefined, home: string | undefined): string {
  if (cwd && path.startsWith(cwd.endsWith("/") ? cwd : `${cwd}/`)) return path.slice(cwd.length).replace(/^\//, "");
  if (home && (path === home || path.startsWith(`${home}/`))) return `~${path.slice(home.length)}`;
  return path;
}

/** "github.com/owner/repo/…" style label for a fetched URL. */
export function urlLabel(url: string): { host: string; rest: string } {
  try {
    const u = new URL(url);
    const rest = `${u.pathname === "/" ? "" : u.pathname}${u.search}`;
    return { host: u.host, rest };
  } catch {
    return { host: url, rest: "" };
  }
}

export function relativeTime(iso: string | undefined, now = Date.now()): string {
  if (!iso) return "";
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "";
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 60) return "now";
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

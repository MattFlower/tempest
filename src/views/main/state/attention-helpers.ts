import {
  ATTENTION_PRIORITY,
  activityStateToAttention,
  higherAttentionState,
  isWaitingAttentionState,
  type AgentAttentionRecord,
  type AgentAttentionState,
} from "../../../shared/attention-types";
import {
  ActivityState,
  PaneTabKind,
  ViewMode,
  type SourceRepo,
  type TempestWorkspace,
} from "../../../shared/ipc-types";
import { allPanes, type PaneNode, type PaneTab } from "../models/pane-node";

export interface VisibilityInputs {
  selectedWorkspacePath: string | null;
  paneTrees: Record<string, PaneNode>;
  workspaceViewMode: Record<string, ViewMode>;
  maximizedPaneId: string | null;
  progressViewActive: boolean;
  scheduledWorkViewActive: boolean;
  codeReviewViewActive: boolean;
}

/**
 * Compute all terminalIds currently visible on screen.
 * Supports split panes (multiple visible tabs at once) and respects maximized
 * panes, non-Terminal workspace view modes (VCS), and app-level
 * overlays (Progress, Scheduled Work, Code Review).
 */
export function computeVisibleTerminalIds(inputs: VisibilityInputs): string[] {
  const {
    selectedWorkspacePath,
    paneTrees,
    workspaceViewMode,
    maximizedPaneId,
    progressViewActive,
    scheduledWorkViewActive,
    codeReviewViewActive,
  } = inputs;

  if (!selectedWorkspacePath || progressViewActive || scheduledWorkViewActive || codeReviewViewActive) {
    return [];
  }
  const viewMode = workspaceViewMode[selectedWorkspacePath] ?? ViewMode.Terminal;
  if (viewMode !== ViewMode.Terminal) {
    return [];
  }
  const tree = paneTrees[selectedWorkspacePath];
  if (!tree) return [];

  const visible: string[] = [];
  const seen = new Set<string>();
  for (const pane of allPanes(tree)) {
    if (maximizedPaneId !== null && pane.id !== maximizedPaneId) continue;
    const selectedTab = pane.tabs.find((t) => t.id === pane.selectedTabId);
    if (selectedTab?.terminalId && !seen.has(selectedTab.terminalId)) {
      seen.add(selectedTab.terminalId);
      visible.push(selectedTab.terminalId);
    }
  }
  return visible;
}

/** Return the terminalId of the currently focused pane's selected tab, if any. */
export function getFocusedTerminalId(params: {
  selectedWorkspacePath: string | null;
  paneTrees: Record<string, PaneNode>;
  focusedPaneId: string | null;
}): string | undefined {
  const { selectedWorkspacePath, paneTrees, focusedPaneId } = params;
  if (!selectedWorkspacePath || !focusedPaneId) return undefined;
  const tree = paneTrees[selectedWorkspacePath];
  if (!tree) return undefined;
  const pane = allPanes(tree).find((p) => p.id === focusedPaneId);
  if (!pane) return undefined;
  return pane.tabs.find((t) => t.id === pane.selectedTabId)?.terminalId;
}

export interface AttentionListItem {
  terminalId: string;
  workspacePath: string;
  workspaceName: string;
  repoName?: string;
  paneId?: string;
  tabId?: string;
  tabKind?: PaneTabKind;
  tabLabel: string;
  state: "needs_input" | "done_unseen" | "working";
  since: number;
  isMuted: boolean;
}

function defaultAgentLabel(kind?: PaneTabKind): string {
  switch (kind) {
    case PaneTabKind.Claude:
      return "Claude";
    case PaneTabKind.Codex:
      return "Codex";
    case PaneTabKind.Antigravity:
      return "Antigravity";
    case PaneTabKind.Pi:
      return "Pi";
    default:
      return "Agent";
  }
}

export function buildAttentionList(params: {
  attentionByTerminalId: Record<string, AgentAttentionRecord>;
  paneTrees: Record<string, PaneNode>;
  repos: SourceRepo[];
  workspacesByRepo: Record<string, TempestWorkspace[]>;
  mutedWorkspacePaths: readonly string[];
}): AttentionListItem[] {
  const {
    attentionByTerminalId,
    paneTrees,
    repos,
    workspacesByRepo,
    mutedWorkspacePaths,
  } = params;

  const muted = new Set(mutedWorkspacePaths);
  const repoById = new Map(repos.map((r) => [r.id, r]));
  const workspaceMeta = new Map<string, { name: string; repoName?: string }>();
  for (const [repoId, list] of Object.entries(workspacesByRepo)) {
    const repoName = repoById.get(repoId)?.name;
    for (const ws of list) {
      workspaceMeta.set(ws.path, { name: ws.name, repoName });
    }
  }

  // Index live pane/tab info by terminalId
  const tabIndex = new Map<
    string,
    { workspacePath: string; paneId: string; tab: PaneTab }
  >();
  for (const [wsPath, tree] of Object.entries(paneTrees)) {
    for (const pane of allPanes(tree)) {
      for (const tab of pane.tabs) {
        if (tab.terminalId) {
          tabIndex.set(tab.terminalId, { workspacePath: wsPath, paneId: pane.id, tab });
        }
      }
    }
  }

  const items: AttentionListItem[] = [];
  for (const rec of Object.values(attentionByTerminalId)) {
    if (rec.state === "idle") continue;
    const located = tabIndex.get(rec.terminalId);
    const wsPath = located?.workspacePath || rec.workspacePath;
    const wsInfo = workspaceMeta.get(wsPath);
    const workspaceName =
      wsInfo?.name ??
      rec.workspaceName ??
      (wsPath ? wsPath.split("/").filter(Boolean).pop() ?? wsPath : "Workspace");
    const tabKind = located?.tab.kind ?? rec.tabKind;
    const tabLabel =
      located?.tab.label?.trim() ||
      rec.tabLabel?.trim() ||
      defaultAgentLabel(tabKind);

    items.push({
      terminalId: rec.terminalId,
      workspacePath: wsPath,
      workspaceName,
      repoName: wsInfo?.repoName,
      paneId: located?.paneId,
      tabId: located?.tab.id,
      tabKind,
      tabLabel,
      state: rec.state,
      since: rec.since,
      isMuted: muted.has(wsPath),
    });
  }

  items.sort((a, b) => {
    const prioDiff = ATTENTION_PRIORITY[a.state] - ATTENTION_PRIORITY[b.state];
    if (prioDiff !== 0) return prioDiff;
    if (a.since !== b.since) return a.since - b.since;
    const wsCmp = a.workspaceName.localeCompare(b.workspaceName);
    if (wsCmp !== 0) return wsCmp;
    return a.terminalId.localeCompare(b.terminalId);
  });

  return items;
}

/**
 * Pick the next waiting agent (`needs_input`, then `done_unseen`) in priority order.
 * If the user is already focused on a waiting agent, advances cyclically to the next one.
 */
export function pickNextWaitingAgent(
  items: readonly AttentionListItem[],
  currentTerminalId?: string,
): AttentionListItem | null {
  const waiting = items.filter((item) => isWaitingAttentionState(item.state));
  if (waiting.length === 0) return null;

  if (currentTerminalId) {
    const currentIdx = waiting.findIndex((item) => item.terminalId === currentTerminalId);
    if (currentIdx >= 0) {
      return waiting[(currentIdx + 1) % waiting.length] ?? waiting[0]!;
    }
  }

  return waiting[0]!;
}

/**
 * Roll up a workspace's attention state combining per-tab records, backend
 * workspace attention, and legacy workspaceActivity fallback.
 */
export function resolveWorkspaceAttention(params: {
  workspacePath: string;
  attentionByWorkspacePath: Record<string, AgentAttentionState>;
  workspaceActivity: Record<string, ActivityState>;
}): AgentAttentionState | undefined {
  const { workspacePath, attentionByWorkspacePath, workspaceActivity } = params;
  return higherAttentionState(
    attentionByWorkspacePath[workspacePath],
    activityStateToAttention(workspaceActivity[workspacePath]),
  );
}

export function collectTerminalMetadata(paneTrees: Record<string, PaneNode>): Array<{
  terminalId: string;
  workspacePath: string;
  tabKind?: PaneTabKind;
  tabLabel?: string;
}> {
  const entries: Array<{
    terminalId: string;
    workspacePath: string;
    tabKind?: PaneTabKind;
    tabLabel?: string;
  }> = [];
  for (const [workspacePath, tree] of Object.entries(paneTrees)) {
    for (const pane of allPanes(tree)) {
      for (const tab of pane.tabs) {
        if (!tab.terminalId) continue;
        entries.push({
          terminalId: tab.terminalId,
          workspacePath,
          tabKind: tab.kind,
          tabLabel: tab.label,
        });
      }
    }
  }
  return entries;
}

export function collectRestoredUnseenEntries(paneTrees: Record<string, PaneNode>): Array<{
  terminalId: string;
  workspacePath: string;
  tabKind?: PaneTabKind;
  tabLabel?: string;
}> {
  const entries: Array<{
    terminalId: string;
    workspacePath: string;
    tabKind?: PaneTabKind;
    tabLabel?: string;
  }> = [];
  for (const [workspacePath, tree] of Object.entries(paneTrees)) {
    for (const pane of allPanes(tree)) {
      for (const tab of pane.tabs) {
        if (!tab.terminalId || !tab.unseenDone) continue;
        entries.push({
          terminalId: tab.terminalId,
          workspacePath,
          tabKind: tab.kind,
          tabLabel: tab.label,
        });
      }
    }
  }
  return entries;
}

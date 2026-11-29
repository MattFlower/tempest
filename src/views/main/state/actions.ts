// ============================================================
// Pane actions — high-level operations that read/write the Zustand
// store and transform the pane tree using immutable helpers.
// ============================================================

import { PaneTabKind, ProgressState, ViewMode, type HistoryProviderId } from "../../../shared/ipc-types";
import { isImageFile } from "../../../shared/file-types";
import {
  buildAttentionList,
  getFocusedTerminalId,
  pickNextWaitingAgent,
} from "./attention-helpers";
import {
  type PaneNode,
  type Pane,
  type PaneTab,
  createPane,
  createTab,
  allPanes,
  findPane,
  addingPane,
  addingPaneBefore,
  removingPane,
  updatingPane,
  movingTab,
  withRatios,
  toNodeState,
} from "../models/pane-node";
import { createDefaultWorkspacePaneTree } from "../models/default-pane";
import { useStore } from "./store";
import { api } from "./rpc-client";
import { queueTerminalInput } from "./pending-terminal-input";
import { markTerminalMoving, getTerminalInstance } from "./terminal-registry";

// --- Helpers ---

function currentTree(): { workspacePath: string; tree: PaneNode } | null {
  const { selectedWorkspacePath, paneTrees } = useStore.getState();
  if (!selectedWorkspacePath) return null;
  const tree = paneTrees[selectedWorkspacePath];
  if (!tree) return null;
  return { workspacePath: selectedWorkspacePath, tree };
}

function findWorkspaceWithTerminal(
  terminalId: string,
): { workspacePath: string; tree: PaneNode } | null {
  const { paneTrees } = useStore.getState();
  for (const [workspacePath, tree] of Object.entries(paneTrees)) {
    const panes = allPanes(tree);
    for (const pane of panes) {
      if (pane.tabs.some((t) => t.terminalId === terminalId)) {
        return { workspacePath, tree };
      }
    }
  }
  return null;
}

function commitTree(workspacePath: string, tree: PaneNode) {
  const state = useStore.getState();
  state.setPaneTree(workspacePath, tree);
  api.notifyPaneTreeChanged(
    workspacePath,
    toNodeState(tree),
    false,
    workspacePath !== state.selectedWorkspacePath,
  );
}

// --- Tab Actions ---

export function selectTab(paneId: string, tabId: string) {
  const ctx = currentTree();
  if (!ctx) return;

  const newTree = updatingPane(ctx.tree, paneId, (pane) => ({
    ...pane,
    selectedTabId: tabId,
  }));
  commitTree(ctx.workspacePath, newTree);
  useStore.getState().setFocusedPaneId(paneId);
}

export function addTab(paneId: string, tab: PaneTab) {
  const ctx = currentTree();
  if (!ctx) return;

  const newTree = updatingPane(ctx.tree, paneId, (pane) => ({
    ...pane,
    tabs: [...pane.tabs, tab],
    selectedTabId: tab.id,
  }));
  commitTree(ctx.workspacePath, newTree);
  useStore.getState().setFocusedPaneId(paneId);

  const filePath = tab.editorFilePath ?? tab.markdownFilePath;
  if (filePath) {
    api.notifyFileOpened(ctx.workspacePath, filePath).catch(() => {});
  }
}

export function closeTab(paneId: string, tabId: string) {
  const ctx = currentTree();
  if (!ctx) return;

  const pane = findPane(ctx.tree, paneId);
  if (!pane) return;

  if (pane.tabs.length <= 1) {
    // Last tab — remove entire pane
    const newTree = removingPane(ctx.tree, paneId);
    if (newTree) {
      commitTree(ctx.workspacePath, newTree);
      // Move focus to first remaining pane
      const remaining = allPanes(newTree);
      useStore.getState().setFocusedPaneId(remaining[0]?.id ?? null);
    } else {
      // Tree is empty — clear it
      const { selectedWorkspacePath, setFocusedPaneId, setMaximizedPaneId } =
        useStore.getState();
      if (selectedWorkspacePath) {
        const { config } = useStore.getState();
        const { tree, paneId } = createDefaultWorkspacePaneTree(config?.defaultPaneKind);
        commitTree(selectedWorkspacePath, tree);
        setFocusedPaneId(paneId);
        setMaximizedPaneId(null);
      }
    }
    // Clear maximize if the maximized pane was removed
    const { maximizedPaneId } = useStore.getState();
    if (maximizedPaneId === paneId) {
      useStore.getState().setMaximizedPaneId(null);
    }
    return;
  }

  // Not the last tab — remove tab and update selection
  const tabIndex = pane.tabs.findIndex((t) => t.id === tabId);
  const newTree = updatingPane(ctx.tree, paneId, (p) => {
    const newTabs = p.tabs.filter((t) => t.id !== tabId);
    let newSelectedTabId = p.selectedTabId;
    if (p.selectedTabId === tabId) {
      // Select the tab to the left, or the first tab
      const newIdx = Math.max(0, tabIndex - 1);
      newSelectedTabId = newTabs[newIdx]?.id;
    }
    return { ...p, tabs: newTabs, selectedTabId: newSelectedTabId };
  });
  commitTree(ctx.workspacePath, newTree);
}

export function moveTab(
  tabId: string,
  fromPaneId: string,
  toPaneId: string,
  atIndex?: number,
) {
  const ctx = currentTree();
  if (!ctx) return;

  // Tell the TerminalPane (if this tab owns one) that its upcoming unmount
  // cleanup — if React re-parents instead of reusing the instance — is a move,
  // not a close, so it must not kill the PTY.
  const sourcePane = findPane(ctx.tree, fromPaneId);
  const movingTerminalId = sourcePane?.tabs.find((t) => t.id === tabId)?.terminalId;
  if (movingTerminalId) markTerminalMoving(movingTerminalId);

  const newTree = movingTab(ctx.tree, tabId, fromPaneId, toPaneId, atIndex);
  commitTree(ctx.workspacePath, newTree);
  useStore.getState().setFocusedPaneId(toPaneId);

  // Clear maximize if source pane was removed
  const { maximizedPaneId } = useStore.getState();
  if (maximizedPaneId && !findPane(newTree, maximizedPaneId)) {
    useStore.getState().setMaximizedPaneId(null);
  }
}

export function moveTabToNewPane(
  tabId: string,
  fromPaneId: string,
  targetPaneId: string,
  direction: "left" | "right",
) {
  const ctx = currentTree();
  if (!ctx) return;

  const sourcePane = findPane(ctx.tree, fromPaneId);
  if (!sourcePane) return;

  const tab = sourcePane.tabs.find((t) => t.id === tabId);
  if (!tab) return;

  // See moveTab: mark the terminal as "being moved" so the TerminalPane
  // cleanup (which may run before Zustand re-renders) does not kill the PTY.
  if (tab.terminalId) markTerminalMoving(tab.terminalId);

  // Create new pane containing just this tab
  const newPane = createPane(tab);

  // Remove tab from source pane (or remove entire pane if last tab)
  let tree = ctx.tree;
  if (sourcePane.tabs.length <= 1) {
    const removed = removingPane(tree, fromPaneId);
    if (!removed) return;
    tree = removed;
  } else {
    tree = updatingPane(tree, fromPaneId, (pane) => {
      const newTabs = pane.tabs.filter((t) => t.id !== tabId);
      const newSelectedTabId =
        pane.selectedTabId === tabId
          ? newTabs[newTabs.length - 1]?.id
          : pane.selectedTabId;
      return { ...pane, tabs: newTabs, selectedTabId: newSelectedTabId };
    });
  }

  // Insert new pane adjacent to target
  if (direction === "right") {
    tree = addingPane(tree, newPane, targetPaneId);
  } else {
    tree = addingPaneBefore(tree, newPane, targetPaneId);
  }

  commitTree(ctx.workspacePath, tree);
  useStore.getState().setFocusedPaneId(newPane.id);

  const { maximizedPaneId } = useStore.getState();
  if (maximizedPaneId && !findPane(tree, maximizedPaneId)) {
    useStore.getState().setMaximizedPaneId(null);
  }
}

// --- Terminal-driven tab updates ---

export function updateTabLabelByTerminalId(terminalId: string, label: string) {
  const ctx = findWorkspaceWithTerminal(terminalId);
  if (!ctx) return;

  const panes = allPanes(ctx.tree);
  for (const pane of panes) {
    const tab = pane.tabs.find((t) => t.terminalId === terminalId);
    if (tab) {
      // Skip the commit entirely if the value is unchanged — terminal
      // events fire frequently and a no-op commit would still trigger
      // the `notifyPaneTreeChanged` RPC and a Zustand publish.
      if (tab.label === label) return;

      const newTree = updatingPane(ctx.tree, pane.id, (p) => ({
        ...p,
        tabs: p.tabs.map((t) =>
          t.id === tab.id ? { ...t, label } : t,
        ),
      }));
      commitTree(ctx.workspacePath, newTree);
      return;
    }
  }
}

export function updateTabCwdByTerminalId(terminalId: string, cwd: string) {
  const ctx = findWorkspaceWithTerminal(terminalId);
  if (!ctx) return;

  const panes = allPanes(ctx.tree);
  for (const pane of panes) {
    const tab = pane.tabs.find((t) => t.terminalId === terminalId);
    if (tab) {
      // Skip the commit entirely if the value is unchanged — terminal
      // events fire frequently and a no-op commit would still trigger
      // the `notifyPaneTreeChanged` RPC and a Zustand publish.
      if (tab.shellCwd === cwd) return;

      const newTree = updatingPane(ctx.tree, pane.id, (p) => ({
        ...p,
        tabs: p.tabs.map((t) =>
          t.id === tab.id ? { ...t, shellCwd: cwd } : t,
        ),
      }));
      commitTree(ctx.workspacePath, newTree);
      return;
    }
  }
}

export function updateTabProgressByTerminalId(
  terminalId: string,
  state: 0 | 1 | 2 | 3 | 4,
  value: number,
) {
  const ctx = findWorkspaceWithTerminal(terminalId);
  if (!ctx) return;

  const progressState = state === ProgressState.None ? undefined : (state as ProgressState);
  const progressValue = state === ProgressState.None ? undefined : value;

  const panes = allPanes(ctx.tree);
  for (const pane of panes) {
    const tab = pane.tabs.find((t) => t.terminalId === terminalId);
    if (tab) {
      // Skip the commit entirely if the value is unchanged — progress
      // events fire on every Claude stream tick and a no-op commit
      // would still trigger the `notifyPaneTreeChanged` RPC and a
      // Zustand publish (see D10 regression).
      if (
        tab.progressState === progressState &&
        tab.progressValue === progressValue
      ) {
        return;
      }

      const newTree = updatingPane(ctx.tree, pane.id, (p) => ({
        ...p,
        tabs: p.tabs.map((t) =>
          t.id === tab.id ? { ...t, progressState, progressValue } : t,
        ),
      }));
      commitTree(ctx.workspacePath, newTree);
      return;
    }
  }
}

// --- Split / Pane Actions ---

export function splitPane(direction: "right" | "left" = "right", emptyPane = false) {
  const ctx = currentTree();
  if (!ctx) return;

  const { focusedPaneId } = useStore.getState();
  if (!focusedPaneId) return;

  let newPane;
  if (emptyPane) {
    newPane = createPane();
  } else {
    const tab = createTab(PaneTabKind.Shell, "Shell", {
      terminalId: crypto.randomUUID(),
    });
    newPane = createPane(tab);
  }

  let newTree: PaneNode;
  if (direction === "right") {
    newTree = addingPane(ctx.tree, newPane, focusedPaneId);
  } else {
    newTree = addingPaneBefore(ctx.tree, newPane, focusedPaneId);
  }

  commitTree(ctx.workspacePath, newTree);
  useStore.getState().setFocusedPaneId(newPane.id);
  useStore.getState().setMaximizedPaneId(null);
}

// --- Focus Navigation ---

export function focusNextPane() {
  const ctx = currentTree();
  if (!ctx) return;
  const { maximizedPaneId } = useStore.getState();
  if (maximizedPaneId) return; // disabled in maximize mode

  const panes = allPanes(ctx.tree);
  if (panes.length === 0) return;

  const { focusedPaneId } = useStore.getState();
  const idx = panes.findIndex((p) => p.id === focusedPaneId);
  const nextIdx = (idx + 1) % panes.length;
  useStore.getState().setFocusedPaneId(panes[nextIdx]!.id);
}

export function focusPreviousPane() {
  const ctx = currentTree();
  if (!ctx) return;
  const { maximizedPaneId } = useStore.getState();
  if (maximizedPaneId) return;

  const panes = allPanes(ctx.tree);
  if (panes.length === 0) return;

  const { focusedPaneId } = useStore.getState();
  const idx = panes.findIndex((p) => p.id === focusedPaneId);
  const prevIdx = (idx - 1 + panes.length) % panes.length;
  useStore.getState().setFocusedPaneId(panes[prevIdx]!.id);
}

// --- Maximize ---

export function toggleMaximize() {
  const { focusedPaneId, maximizedPaneId, setMaximizedPaneId } =
    useStore.getState();
  if (maximizedPaneId) {
    setMaximizedPaneId(null);
  } else if (focusedPaneId) {
    setMaximizedPaneId(focusedPaneId);
  }
}

// --- Divider Drag / Resize ---

const MIN_RATIO = 0.05;

export function handleDividerDrag(
  splitId: string,
  index: number,
  deltaRatio: number,
) {
  const ctx = currentTree();
  if (!ctx) return;

  // Find the split node to get current ratios
  const split = findSplit(ctx.tree, splitId);
  if (!split) return;

  const ratios = [...split.ratios];
  let left = (ratios[index] ?? 0) + deltaRatio;
  let right = (ratios[index + 1] ?? 0) - deltaRatio;

  // Clamp
  if (left < MIN_RATIO) {
    right -= MIN_RATIO - left;
    left = MIN_RATIO;
  }
  if (right < MIN_RATIO) {
    left -= MIN_RATIO - right;
    right = MIN_RATIO;
  }

  ratios[index] = left;
  ratios[index + 1] = right;

  const newTree = withRatios(ctx.tree, splitId, ratios);
  commitTree(ctx.workspacePath, newTree);
}

export function resetRatios() {
  const ctx = currentTree();
  if (!ctx) return;
  if (ctx.tree.type !== "split") return;

  const n = ctx.tree.children.length;
  const newTree = withRatios(
    ctx.tree,
    ctx.tree.id,
    Array(n).fill(1 / n),
  );
  commitTree(ctx.workspacePath, newTree);
}

// --- Helpers ---

function findSplit(
  node: PaneNode,
  splitId: string,
): Extract<PaneNode, { type: "split" }> | undefined {
  if (node.type === "leaf") return undefined;
  if (node.id === splitId) return node;
  for (const child of node.children) {
    const found = findSplit(child, splitId);
    if (found) return found;
  }
  return undefined;
}

export function containsPane(node: PaneNode, paneId: string): boolean {
  if (node.type === "leaf") return node.pane.id === paneId;
  return node.children.some((child) => containsPane(child, paneId));
}

// --- Resume a historical session in a new tab ---

/**
 * Open a new Claude, Pi, Codex, or Antigravity tab pre-populated with a session from
 * the Chat History viewer.
 *
 * - Claude: `sessionRef` is the .jsonl filename sans extension (the
 *   session UUID). Passed as `--resume <id>`.
 * - Pi: `sessionRef` is the absolute path to the .jsonl transcript.
 *   Passed via `--session <path>`.
 * - Codex: `sessionRef` is the Codex session UUID (from the rollout
 *   header). Passed as `codex resume <id>`.
 * - Antigravity: `sessionRef` is the agy conversation UUID. Passed as
 *   `agy --conversation <id>`.
 */
export function resumeSessionInNewTab(
  provider: HistoryProviderId,
  sessionRef: string,
) {
  const ctx = currentTree();
  if (!ctx) return;

  const { focusedPaneId } = useStore.getState();
  const panes = allPanes(ctx.tree);
  const targetPaneId = focusedPaneId ?? panes[0]?.id;
  if (!targetPaneId) return;

  const terminalId = crypto.randomUUID();
  const newTab =
    provider === "claude"
      ? createTab(PaneTabKind.Claude, "Claude", {
          terminalId,
          resume: true,
          sessionId: sessionRef,
        })
      : provider === "codex"
      ? createTab(PaneTabKind.Codex, "Codex", {
          terminalId,
          sessionId: sessionRef,
        })
      : provider === "antigravity"
      ? createTab(PaneTabKind.Antigravity, "Antigravity", {
          terminalId,
          sessionId: sessionRef,
        })
      : createTab(PaneTabKind.Pi, "Pi", {
          terminalId,
          sessionId: sessionRef,
        });

  addTab(targetPaneId, newTab);
}

// --- Open a file in a specific workspace (cross-workspace switch + open) ---

/**
 * Find an existing tab anywhere (across all workspaces) whose editorFilePath
 * or markdownFilePath matches. Returns the workspacePath/paneId/tabId that
 * owns it, or null if no such tab exists. Used by openFileInWorkspace to
 * focus an existing tab instead of creating a duplicate.
 */
function findOpenTabForFile(
  filePath: string,
): { workspacePath: string; paneId: string; tabId: string } | null {
  const { paneTrees } = useStore.getState();
  for (const [wsPath, tree] of Object.entries(paneTrees)) {
    for (const pane of allPanes(tree)) {
      for (const tab of pane.tabs) {
        if (
          tab.editorFilePath === filePath ||
          tab.markdownFilePath === filePath ||
          tab.imageFilePath === filePath
        ) {
          return { workspacePath: wsPath, paneId: pane.id, tabId: tab.id };
        }
      }
    }
  }
  return null;
}

/**
 * Open a file in `workspacePath`, switching the focused workspace if needed.
 * If the file is already open in any workspace's pane tree, that tab is
 * refocused instead of creating a duplicate.
 *
 * Mirrors the switch-then-open dance used by {@link ProgressRowDetail.openPlanInWorkspace}:
 * the target workspace's pane tree may not be mounted yet (WorkspaceDetail creates it
 * via an init effect on first visit), so we subscribe to the store and retry until it
 * materializes, with a 5s safety timeout.
 */
export function openFileInWorkspace(
  workspacePath: string,
  filePath: string,
): void {
  // Dedup: if this file is already open anywhere, focus the existing tab
  // instead of creating a second one. Searches across all workspaces so
  // refocusing works even when the existing tab lives in a different one.
  const existing = findOpenTabForFile(filePath);
  if (existing) {
    const store = useStore.getState();
    if (store.selectedWorkspacePath !== existing.workspacePath) {
      store.selectWorkspace(existing.workspacePath);
    }
    selectTab(existing.paneId, existing.tabId);
    return;
  }

  const isMarkdown = /\.(?:md|markdown)$/i.test(filePath);
  const isImage = isImageFile(filePath);
  const kind = isMarkdown
    ? PaneTabKind.MarkdownViewer
    : isImage
      ? PaneTabKind.ImageViewer
      : PaneTabKind.Editor;
  const label = filePath.split("/").pop() ?? "File";
  const overrides = isMarkdown
    ? { markdownFilePath: filePath }
    : isImage
      ? { imageFilePath: filePath }
      : { editorFilePath: filePath };

  const tryOpen = (): boolean => {
    const s = useStore.getState();
    if (s.selectedWorkspacePath !== workspacePath) return false;
    const tree = s.paneTrees[workspacePath];
    if (!tree) return false;

    const panes = allPanes(tree);
    if (panes.length === 0) return false;
    const cached = s.focusedPaneIds[workspacePath] ?? s.focusedPaneId;
    const paneId = cached && panes.some((p) => p.id === cached) ? cached : panes[0]!.id;

    // Terminal-hosted editor (nvim, vim, etc.) needs a terminalId; Monaco doesn't.
    const isMonacoDefault = s.config?.editor === "monaco";
    const needsTerminalId = kind === PaneTabKind.Editor && !isMonacoDefault;

    s.setFocusedPaneId(paneId);
    const tab = createTab(kind, label, {
      ...(needsTerminalId ? { terminalId: crypto.randomUUID() } : {}),
      ...overrides,
    });
    addTab(paneId, tab);
    return true;
  };

  // Fast path: already focused on the target workspace and tree exists.
  const current = useStore.getState();
  if (
    current.selectedWorkspacePath === workspacePath &&
    current.paneTrees[workspacePath] &&
    tryOpen()
  ) {
    return;
  }

  // Slow path: switch, then retry until the tree materializes.
  useStore.getState().selectWorkspace(workspacePath);
  if (tryOpen()) return;

  // tryOpen calls addTab which calls setState synchronously, which fires
  // every store subscriber — including this one — before tryOpen returns.
  // Without a re-entry guard, the subscriber would call tryOpen again
  // before the outer call has a chance to unsub, recursing until it blows
  // the stack. Set `done` before invoking tryOpen so the re-entrant call
  // bails immediately; if tryOpen reports failure (its inner preconditions
  // weren't met), reset and wait for the next store change.
  let done = false;
  const unsub = useStore.subscribe(() => {
    if (done) return;
    done = true;
    if (!tryOpen()) {
      done = false;
      return;
    }
    unsub();
  });
  setTimeout(() => unsub(), 5000);
}

/**
 * Open a file in a new pane (split-right) inside its owning workspace.
 * Used by the file-tree context menu's "Open in Split" action. Skips the
 * dedup check since the intent is explicitly to create a second view of
 * the file in a side-by-side layout.
 */
export function openFileInSplit(
  workspacePath: string,
  filePath: string,
): void {
  const isMarkdown = /\.(?:md|markdown)$/i.test(filePath);
  const isImage = isImageFile(filePath);
  const kind = isMarkdown
    ? PaneTabKind.MarkdownViewer
    : isImage
      ? PaneTabKind.ImageViewer
      : PaneTabKind.Editor;
  const label = filePath.split("/").pop() ?? "File";
  const overrides = isMarkdown
    ? { markdownFilePath: filePath }
    : isImage
      ? { imageFilePath: filePath }
      : { editorFilePath: filePath };

  const trySplit = (): boolean => {
    const s = useStore.getState();
    if (s.selectedWorkspacePath !== workspacePath) return false;
    const tree = s.paneTrees[workspacePath];
    if (!tree) return false;
    const panes = allPanes(tree);
    if (panes.length === 0) return false;
    const anchorPane = s.focusedPaneId && panes.some((p) => p.id === s.focusedPaneId)
      ? s.focusedPaneId
      : panes[0]!.id;

    const isMonacoDefault = s.config?.editor === "monaco";
    const needsTerminalId = kind === PaneTabKind.Editor && !isMonacoDefault;

    const tab = createTab(kind, label, {
      ...(needsTerminalId ? { terminalId: crypto.randomUUID() } : {}),
      ...overrides,
    });
    const newPane = createPane(tab);
    const newTree = addingPane(tree, newPane, anchorPane);
    s.setPaneTree(workspacePath, newTree);
    s.setFocusedPaneId(newPane.id);
    s.setMaximizedPaneId(null);
    api.notifyPaneTreeChanged(workspacePath, toNodeState(newTree));
    api.notifyFileOpened(workspacePath, filePath).catch(() => {});
    return true;
  };

  if (
    useStore.getState().selectedWorkspacePath === workspacePath &&
    trySplit()
  ) return;

  useStore.getState().selectWorkspace(workspacePath);
  if (trySplit()) return;

  const unsub = useStore.subscribe(() => {
    if (trySplit()) unsub();
  });
  setTimeout(() => unsub(), 5000);
}

// --- Ask Claude about selection ---

export function askClaudeAboutSelection(selectedText: string, filePath: string, sourceLine?: number | null) {
  const ctx = currentTree();
  if (!ctx) return;

  const { focusedPaneId } = useStore.getState();

  // Format prompt — use bracketed paste for multi-line support, then \r to submit
  const fileName = filePath.split("/").pop() ?? filePath;
  const lineRef = sourceLine ? ` (line ${sourceLine})` : "";
  const prompt = `Regarding this excerpt from \`${fileName}\`${lineRef}:\n\n"""\n${selectedText}\n"""\n\n`;
  const terminalInput = `\x1b[200~${prompt}\x1b[201~\r`;

  // Find the first alive Claude tab in the workspace
  const panes = allPanes(ctx.tree);
  for (const pane of panes) {
    for (const tab of pane.tabs) {
      if (tab.kind === PaneTabKind.Claude && tab.isAlive && tab.terminalId) {
        // Write to existing session and focus it
        api.writeToTerminal(tab.terminalId, terminalInput);
        selectTab(pane.id, tab.id);
        return;
      }
    }
  }

  // No Claude session — create one with continue mode (claude -c)
  const terminalId = crypto.randomUUID();
  const newTab = createTab(PaneTabKind.Claude, "Claude", {
    terminalId,
    resume: true,
  });

  queueTerminalInput(terminalId, terminalInput);

  const targetPaneId = focusedPaneId ?? panes[0]?.id;
  if (targetPaneId) {
    addTab(targetPaneId, newTab);
  }
}

// --- Agent Attention Navigation & Notification Toggles ---

/**
 * Jump directly to an agent's workspace, pane, and tab (e.g., from a clicked
 * macOS notification, the Attention sidebar, or "Go to Next Waiting Agent").
 * Clears Progress/ScheduledWork overlays, switches to Terminal view, unmaximizes
 * if another pane was maximized, selects the tab, focuses the terminal, and
 * clears done_unseen.
 */
export function focusAgentTab(workspacePath: string, terminalId: string): boolean {
  const store = useStore.getState();

  // Validate and locate the target tab BEFORE mutating any UI state so clicks
  // on stale/closed notifications never select a nonexistent workspace.
  let resolvedWorkspacePath: string | null = null;
  let targetPaneId: string | null = null;
  let targetTabId: string | null = null;

  const findInTree = (wsPath: string, tree: PaneNode): boolean => {
    for (const pane of allPanes(tree)) {
      const tab = pane.tabs.find((t) => t.terminalId === terminalId);
      if (tab) {
        resolvedWorkspacePath = wsPath;
        targetPaneId = pane.id;
        targetTabId = tab.id;
        return true;
      }
    }
    return false;
  };

  const preferredTree = workspacePath ? store.paneTrees[workspacePath] : undefined;
  if (preferredTree) {
    findInTree(workspacePath, preferredTree);
  }
  if (!resolvedWorkspacePath) {
    for (const [wsPath, tree] of Object.entries(store.paneTrees)) {
      if (wsPath === workspacePath) continue;
      if (findInTree(wsPath, tree)) break;
    }
  }

  if (!resolvedWorkspacePath) {
    // Tab no longer exists; fall back to the workspace only if it still exists.
    const workspaceExists =
      Boolean(workspacePath && store.paneTrees[workspacePath]) ||
      Object.values(store.workspacesByRepo).some((list) =>
        list.some((w) => w.path === workspacePath),
      );
    if (!workspaceExists) return false;
    resolvedWorkspacePath = workspacePath;
  }

  if (store.progressViewActive) store.setProgressViewActive(false);
  if (store.scheduledWorkViewActive) store.setScheduledWorkViewActive(false);

  if (store.selectedWorkspacePath !== resolvedWorkspacePath) {
    store.selectWorkspace(resolvedWorkspacePath);
  }
  store.setViewMode(resolvedWorkspacePath, ViewMode.Terminal);

  const tree = useStore.getState().paneTrees[resolvedWorkspacePath];
  if (tree && targetPaneId && targetTabId) {
    const pane = findPane(tree, targetPaneId);
    if (pane) {
      if (pane.selectedTabId !== targetTabId) {
        const newTree = updatingPane(tree, pane.id, (p) => ({
          ...p,
          selectedTabId: targetTabId!,
        }));
        commitTree(resolvedWorkspacePath, newTree);
      }
      const latest = useStore.getState();
      if (latest.maximizedPaneId && latest.maximizedPaneId !== pane.id) {
        latest.setMaximizedPaneId(null);
      }
      latest.setFocusedPaneId(pane.id);
    }
  }

  api.markTerminalSeen(terminalId);
  requestAnimationFrame(() => {
    getTerminalInstance(terminalId)?.focus();
  });
  return true;
}

/** Cycle through waiting agents (`needs_input`, then `done_unseen`) in priority order. */
export function goToNextWaitingAgent(): boolean {
  const s = useStore.getState();
  const items = buildAttentionList({
    attentionByTerminalId: s.attentionByTerminalId,
    paneTrees: s.paneTrees,
    repos: s.repos,
    workspacesByRepo: s.workspacesByRepo,
    mutedWorkspacePaths: s.config?.notifications?.mutedWorkspacePaths ?? [],
  });
  const currentTerminalId = getFocusedTerminalId({
    selectedWorkspacePath: s.selectedWorkspacePath,
    paneTrees: s.paneTrees,
    focusedPaneId: s.focusedPaneId,
  });
  const next = pickNextWaitingAgent(items, currentTerminalId);
  if (!next) return false;
  focusAgentTab(next.workspacePath, next.terminalId);
  return true;
}

/** Toggle per-workspace notification mute (persisted in ~/.config/tempest/config.json). */
export async function toggleWorkspaceMuted(workspacePath: string): Promise<void> {
  const store = useStore.getState();
  const currentConfig = store.config ?? (await api.getConfig());
  const existing = currentConfig.notifications?.mutedWorkspacePaths ?? [];
  const isMuted = existing.includes(workspacePath);
  const nextMuted = isMuted
    ? existing.filter((p: string) => p !== workspacePath)
    : [...existing, workspacePath];

  const updated = {
    ...currentConfig,
    notifications: {
      ...currentConfig.notifications,
      mutedWorkspacePaths: nextMuted,
    },
  };
  store.setConfig(updated);
  await api.saveConfig(updated);
}

/** Toggle master notification silence in the top toolbar (persisted across restarts). */
export async function toggleSilenceNotifications(): Promise<void> {
  const store = useStore.getState();
  const currentConfig = store.config ?? (await api.getConfig());
  const nextSilenced = !(currentConfig.notifications?.silenced === true);

  const updated = {
    ...currentConfig,
    notifications: {
      ...currentConfig.notifications,
      silenced: nextSilenced,
    },
  };
  store.setConfig(updated);
  await api.saveConfig(updated);
}

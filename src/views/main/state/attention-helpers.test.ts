import { describe, expect, it } from "bun:test";
import { PaneTabKind, ViewMode } from "../../../shared/ipc-types";
import {
  createLeaf,
  createPane,
  createSplit,
  createTab,
  type PaneNode,
} from "../models/pane-node";
import {
  buildAttentionList,
  computeVisibleTerminalIds,
  pickNextWaitingAgent,
} from "./attention-helpers";

function makeSplitTree() {
  const t1 = createTab(PaneTabKind.Claude, "Claude 1", { terminalId: "term-1" });
  const t2 = createTab(PaneTabKind.Codex, "Codex 2", { terminalId: "term-2" });
  const t3 = createTab(PaneTabKind.Antigravity, "Agy 3", { terminalId: "term-3" });
  const paneA = { ...createPane(t1), tabs: [t1, t2], selectedTabId: t1.id };
  const paneB = createPane(t3);
  const tree: PaneNode = createSplit([createLeaf(paneA), createLeaf(paneB)], [0.5, 0.5]);
  return { tree, paneA, paneB, t1, t2, t3 };
}

describe("computeVisibleTerminalIds", () => {
  it("returns all selected tabs across visible split panes", () => {
    const { tree } = makeSplitTree();
    const visible = computeVisibleTerminalIds({
      selectedWorkspacePath: "/ws/a",
      paneTrees: { "/ws/a": tree },
      workspaceViewMode: { "/ws/a": ViewMode.Terminal },
      maximizedPaneId: null,
      progressViewActive: false,
      scheduledWorkViewActive: false,
      codeReviewViewActive: false,
    });
    expect(visible.sort()).toEqual(["term-1", "term-3"]);
  });

  it("returns only the maximized pane's selected tab when maximized", () => {
    const { tree, paneA } = makeSplitTree();
    const visible = computeVisibleTerminalIds({
      selectedWorkspacePath: "/ws/a",
      paneTrees: { "/ws/a": tree },
      workspaceViewMode: { "/ws/a": ViewMode.Terminal },
      maximizedPaneId: paneA.id,
      progressViewActive: false,
      scheduledWorkViewActive: false,
      codeReviewViewActive: false,
    });
    expect(visible).toEqual(["term-1"]);
  });

  it("returns empty when Progress, Scheduled Work, or non-Terminal view mode is active", () => {
    const { tree } = makeSplitTree();
    expect(
      computeVisibleTerminalIds({
        selectedWorkspacePath: "/ws/a",
        paneTrees: { "/ws/a": tree },
        workspaceViewMode: { "/ws/a": ViewMode.VCS },
        maximizedPaneId: null,
        progressViewActive: false,
        scheduledWorkViewActive: false,
        codeReviewViewActive: false,
      }),
    ).toEqual([]);

    expect(
      computeVisibleTerminalIds({
        selectedWorkspacePath: "/ws/a",
        paneTrees: { "/ws/a": tree },
        workspaceViewMode: { "/ws/a": ViewMode.Terminal },
        maximizedPaneId: null,
        progressViewActive: true,
        scheduledWorkViewActive: false,
        codeReviewViewActive: false,
      }),
    ).toEqual([]);
  });
});

describe("buildAttentionList and pickNextWaitingAgent", () => {
  it("orders needs_input, then done_unseen, then working, and cycles waiting agents", () => {
    const { tree } = makeSplitTree();
    const items = buildAttentionList({
      attentionByTerminalId: {
        "term-1": {
          terminalId: "term-1",
          workspacePath: "/ws/a",
          state: "working",
          since: 100,
          tabKind: PaneTabKind.Claude,
        },
        "term-2": {
          terminalId: "term-2",
          workspacePath: "/ws/a",
          state: "done_unseen",
          since: 200,
          tabKind: PaneTabKind.Codex,
        },
        "term-3": {
          terminalId: "term-3",
          workspacePath: "/ws/a",
          state: "needs_input",
          since: 300,
          tabKind: PaneTabKind.Antigravity,
        },
        "term-4": {
          terminalId: "term-4",
          workspacePath: "/ws/b",
          state: "needs_input",
          since: 150,
          tabKind: PaneTabKind.Claude,
          tabLabel: "Claude",
        },
      },
      paneTrees: { "/ws/a": tree },
      repos: [],
      workspacesByRepo: {},
      mutedWorkspacePaths: ["/ws/b"],
    });

    expect(items.map((i) => `${i.terminalId}:${i.state}`)).toEqual([
      "term-4:needs_input",
      "term-3:needs_input",
      "term-2:done_unseen",
      "term-1:working",
    ]);
    expect(items[0]?.isMuted).toBe(true);
    expect(items[1]?.isMuted).toBe(false);

    // Next waiting from non-waiting jumps to highest-priority (term-4)
    expect(pickNextWaitingAgent(items, "term-1")?.terminalId).toBe("term-4");
    // Cycling through waiting list skips working and wraps around
    expect(pickNextWaitingAgent(items, "term-4")?.terminalId).toBe("term-3");
    expect(pickNextWaitingAgent(items, "term-3")?.terminalId).toBe("term-2");
    expect(pickNextWaitingAgent(items, "term-2")?.terminalId).toBe("term-4");
  });
});

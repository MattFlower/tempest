import { describe, expect, test } from "bun:test";
import { PaneTabKind, type PaneNodeState } from "../../../shared/ipc-types";
import { fromNodeState, toNodeState } from "./pane-node";

function leaf(tabs: any[]): PaneNodeState {
  return { type: "leaf", pane: { tabs, selectedTabIndex: 0 } } as PaneNodeState;
}

function tabsOf(node: ReturnType<typeof fromNodeState>) {
  if (node.type !== "leaf") throw new Error("expected a leaf");
  return node.pane.tabs;
}

describe("fromNodeState with live terminals", () => {
  test("a tab whose terminal is still running keeps its id and reattaches", () => {
    const [tab] = tabsOf(
      fromNodeState(
        leaf([{ kind: PaneTabKind.Claude, label: "Claude", terminalId: "term-live", sessionID: "s1", live: true }]),
      ),
    );
    expect(tab!.terminalId).toBe("term-live");
    expect(tab!.reattach).toBeTrue();
    expect(tab!.sessionId).toBe("s1");
  });

  test("a tab whose terminal is gone gets a fresh id and restarts as before", () => {
    const [tab] = tabsOf(
      fromNodeState(leaf([{ kind: PaneTabKind.Shell, label: "Shell", terminalId: "term-dead" }])),
    );
    expect(tab!.terminalId).toBeString();
    expect(tab!.terminalId).not.toBe("term-dead");
    expect(tab!.reattach).toBeUndefined();
  });

  test("the live flag is ignored without a terminal id and is never written back", () => {
    const node = fromNodeState(
      leaf([
        { kind: PaneTabKind.Codex, label: "Codex", live: true },
        { kind: PaneTabKind.Shell, label: "Shell", terminalId: "term-live", live: true },
      ]),
    );
    const [codex] = tabsOf(node);
    expect(codex!.reattach).toBeUndefined();
    expect(codex!.terminalId).toBeString();

    const saved = toNodeState(node) as any;
    expect(saved.pane.tabs[1].terminalId).toBe("term-live");
    expect(saved.pane.tabs[1].live).toBeUndefined();
    expect(saved.pane.tabs[1].reattach).toBeUndefined();
  });
});

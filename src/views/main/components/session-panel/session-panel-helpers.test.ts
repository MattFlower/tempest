import { describe, expect, test } from "bun:test";
import { PaneTabKind } from "../../../../shared/ipc-types";
import { createLeaf, createPane, createSplit, createTab } from "../../models/pane-node";
import { browserUrlsIn, displayPath, formatTokens, pickAgentTab, relativeTime, urlLabel } from "./session-panel-helpers";

function layout() {
  const claude = createTab(PaneTabKind.Claude, "Claude", { terminalId: "t1" });
  const codex = createTab(PaneTabKind.Codex, "Codex", { terminalId: "t2" });
  const shell = createTab(PaneTabKind.Shell, "Shell", { terminalId: "t3" });
  const browser = createTab(PaneTabKind.Browser, "Docs", { browserURL: "https://bun.sh/docs" });
  const preview = createTab(PaneTabKind.Browser, "Preview", { browserURL: "file:///tmp/x.html" });
  const left = createPane(claude);
  const right = { ...createPane(codex), tabs: [codex, shell, browser, preview], selectedTabId: shell.id };
  return { tree: createSplit([createLeaf(left), createLeaf(right)], [1, 1]), left, right, claude, codex, shell };
}

describe("pickAgentTab", () => {
  test("follows the focused pane's agent tab", () => {
    const { tree, left, claude } = layout();
    expect(pickAgentTab(tree, left.id, null)?.tab.id).toBe(claude.id);
  });

  test("keeps the last agent tab when focus moves to a non-agent tab", () => {
    const { tree, right, codex } = layout();
    expect(pickAgentTab(tree, right.id, codex.id)?.tab.id).toBe(codex.id);
  });

  test("falls back to the first agent tab", () => {
    const { tree, right, claude } = layout();
    expect(pickAgentTab(tree, right.id, "gone")?.tab.id).toBe(claude.id);
    expect(pickAgentTab(undefined, null, null)).toBeNull();
  });
});

test("browserUrlsIn lists only web URLs", () => {
  expect(browserUrlsIn(layout().tree)).toEqual([{ url: "https://bun.sh/docs", label: "Docs" }]);
});

test("formatTokens", () => {
  expect(formatTokens(950)).toBe("950");
  expect(formatTokens(1234)).toBe("1.2k");
  expect(formatTokens(100_359)).toBe("100k");
  expect(formatTokens(1_000_000)).toBe("1M");
});

test("displayPath", () => {
  expect(displayPath("/repo/src/a.ts", "/repo", "/Users/me")).toBe("src/a.ts");
  expect(displayPath("/repository/a.ts", "/repo", undefined)).toBe("/repository/a.ts");
  expect(displayPath("/Users/me/notes.md", "/repo", "/Users/me")).toBe("~/notes.md");
});

test("urlLabel", () => {
  expect(urlLabel("https://github.com/a/b?x=1")).toEqual({ host: "github.com", rest: "/a/b?x=1" });
  expect(urlLabel("not a url")).toEqual({ host: "not a url", rest: "" });
});

test("relativeTime", () => {
  const now = Date.parse("2026-11-29T12:00:00Z");
  expect(relativeTime("2026-11-29T11:59:30Z", now)).toBe("now");
  expect(relativeTime("2026-11-29T11:00:00Z", now)).toBe("1h");
  expect(relativeTime(undefined, now)).toBe("");
});

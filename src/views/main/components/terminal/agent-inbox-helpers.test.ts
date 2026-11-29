import { describe, expect, it } from "bun:test";
import type { AgentInboxState } from "../../../../shared/ipc-types";
import { useStore } from "../../state/store";
import {
  formatMessagePreview,
  formatPendingHeadline,
  formatPendingReasonHint,
  formatSenderLabel,
  formatShortTime,
} from "./agent-inbox-helpers";

function makeState(overrides: Partial<AgentInboxState>): AgentInboxState {
  return {
    terminalId: "t1",
    version: 1,
    pendingCount: 1,
    userTyping: false,
    messages: [
      {
        id: "m1",
        fromAgentId: "a1",
        fromKind: "codex",
        fromWorkspaceName: "feat-x",
        text: "Review complete",
        receivedAt: "2026-11-29T12:34:00.000Z",
        status: "queued",
      },
    ],
    ...overrides,
  };
}

describe("agent-inbox-helpers", () => {
  it("formats single, homogeneous, and mixed pending headlines", () => {
    expect(formatPendingHeadline(makeState({ pendingCount: 0, messages: [] }))).toBe("");
    expect(formatPendingHeadline(makeState({}))).toBe("1 pending reply from codex");
    expect(
      formatPendingHeadline(
        makeState({
          messages: [
            { id: "m1", text: "hi", receivedAt: "2026-11-29T12:00:00Z", status: "queued" },
          ],
        }),
      ),
    ).toBe("1 pending agent reply");
    expect(
      formatPendingHeadline(
        makeState({
          pendingCount: 2,
          messages: [
            { id: "m1", fromKind: "claude", text: "a", receivedAt: "2026-11-29T12:00:00Z", status: "queued" },
            { id: "m2", fromKind: "claude", text: "b", receivedAt: "2026-11-29T12:01:00Z", status: "queued" },
          ],
        }),
      ),
    ).toBe("2 pending replies from claude");
    expect(
      formatPendingHeadline(
        makeState({
          pendingCount: 2,
          messages: [
            { id: "m1", fromKind: "claude", text: "a", receivedAt: "2026-11-29T12:00:00Z", status: "queued" },
            { id: "m2", fromKind: "codex", text: "b", receivedAt: "2026-11-29T12:01:00Z", status: "queued" },
          ],
        }),
      ),
    ).toBe("2 pending agent replies");
  });

  it("formats reason hints, sender labels, previews, and short timestamps", () => {
    expect(formatPendingReasonHint("typing")).toBe("Paused while you're typing");
    expect(formatPendingReasonHint("needs_input")).toBe("Queued while waiting for approval");
    expect(formatPendingReasonHint("working")).toBe("Queued until agent is idle");
    expect(formatPendingReasonHint("held")).toBe("Holding for active wait");
    expect(formatPendingReasonHint(undefined)).toBe("Queued for delivery");

    expect(
      formatSenderLabel({
        id: "m1",
        fromKind: "codex",
        fromWorkspaceName: "agent-control-cli",
        text: "x",
        receivedAt: "2026-11-29T12:00:00Z",
        status: "queued",
      }),
    ).toBe("codex · agent-control-cli");
    expect(
      formatSenderLabel({
        id: "m1",
        text: "x",
        receivedAt: "2026-11-29T12:00:00Z",
        status: "queued",
      }),
    ).toBe("External caller");

    expect(formatMessagePreview("  line 1\n\nline 2  ", 50)).toBe("line 1 line 2");
    expect(formatMessagePreview("abcdefghij", 6)).toBe("abcde…");

    expect(formatShortTime("invalid")).toBe("");
    expect(formatShortTime("2026-11-29T12:05:00.000Z")).toMatch(/^\d{2}:\d{2}$/);
  });

  it("prevents stale hydration snapshots from overwriting newer inbox pushes in the store", () => {
    const store = useStore.getState();
    store.clearAgentInboxState("term-race");

    // Newer push (version 2, 1 pending) arrives BEFORE older hydration snapshot (version 1, 0 pending)
    store.setAgentInboxState(makeState({ terminalId: "term-race", version: 2, pendingCount: 1 }));
    store.setAgentInboxState(makeState({ terminalId: "term-race", version: 1, pendingCount: 0, messages: [] }));
    expect(useStore.getState().agentInboxByTerminalId["term-race"]?.pendingCount).toBe(1);
    expect(useStore.getState().agentInboxVersions["term-race"]).toBe(2);

    // Newer push clears banner (version 3, 0 pending), then late stale snapshot (version 2, 1 pending) arrives -> must NOT resurrect banner
    store.setAgentInboxState(makeState({ terminalId: "term-race", version: 3, pendingCount: 0, messages: [] }));
    expect(useStore.getState().agentInboxByTerminalId["term-race"]).toBeUndefined();
    store.setAgentInboxState(makeState({ terminalId: "term-race", version: 2, pendingCount: 1 }));
    expect(useStore.getState().agentInboxByTerminalId["term-race"]).toBeUndefined();

    store.clearAgentInboxState("term-race");
  });
});

import { describe, expect, it } from "bun:test";
import { ActivityState } from "../../shared/ipc-types";
import { SessionActivityTracker } from "./session-activity-tracker";

describe("SessionActivityTracker with Codex hook events", () => {
  it("returns to Working after a permission prompt when the tool finishes", () => {
    const tracker = new SessionActivityTracker();
    const pid = process.pid; // must be a live pid so stale cleanup keeps it
    const cwd = "/work/space";
    const send = (eventType: string) => tracker.handleEvent({ eventType, pid, cwd });
    const state = () => tracker.aggregateState(tracker.pidsForCWD(cwd));

    send("session_start");
    expect(state()).toBe(ActivityState.Idle);
    send("user_prompt");
    send("pre_tool_use");
    expect(state()).toBe(ActivityState.Working);
    send("permission_request");
    expect(state()).toBe(ActivityState.NeedsInput);
    send("post_tool_use");
    expect(state()).toBe(ActivityState.Working);
    send("permission_request");
    send("model_request");
    expect(state()).toBe(ActivityState.Working);
    send("stop");
    expect(state()).toBe(ActivityState.Idle);
    // A tool or model event landing after the turn ended must not revive it.
    send("post_tool_use");
    send("model_request");
    expect(state()).toBe(ActivityState.Idle);
    send("session_end");
    expect(state()).toBeUndefined();
  });

  it("emits monotonic event snapshots to listeners and supports unsubscribe", () => {
    const tracker = new SessionActivityTracker();
    const seen: Array<{ eventType: string; seq: number; state: ActivityState | undefined }> = [];
    const unsub = tracker.onEvent((event, snap) => {
      seen.push({ eventType: event.eventType, seq: snap.seq, state: snap.state });
    });

    tracker.handleEvent({ eventType: "session_start", pid: process.pid, cwd: "/w" });
    tracker.handleEvent({ eventType: "user_prompt", pid: process.pid, cwd: "/w" });
    tracker.handleEvent({ eventType: "stop", pid: process.pid, cwd: "/w" });
    unsub();
    tracker.handleEvent({ eventType: "session_end", pid: process.pid, cwd: "/w" });

    expect(seen).toEqual([
      { eventType: "session_start", seq: 1, state: ActivityState.Idle },
      { eventType: "user_prompt", seq: 2, state: ActivityState.Working },
      { eventType: "stop", seq: 3, state: ActivityState.Idle },
    ]);
    expect(tracker.getCurrentSeq()).toBe(4);
    expect(tracker.getSnapshot(process.pid)).toBeUndefined();
  });
});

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
    send("stop");
    expect(state()).toBe(ActivityState.Idle);
    send("session_end");
    expect(state()).toBeUndefined();
  });
});

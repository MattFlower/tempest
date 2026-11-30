import { beforeEach, describe, expect, test } from "bun:test";
import { useStore } from "./store";

const flags = () => {
  const s = useStore.getState();
  return {
    progress: s.progressViewActive,
    scheduled: s.scheduledWorkViewActive,
    codeReview: s.codeReviewViewActive,
  };
};

describe("app-level views", () => {
  beforeEach(() => {
    useStore.getState().clearAppOverlays();
    useStore.setState({ codeReviewRequest: null });
  });

  test("opening one closes the others", () => {
    const s = useStore.getState();
    s.setProgressViewActive(true);
    s.setCodeReviewViewActive(true);
    expect(flags()).toEqual({ progress: false, scheduled: false, codeReview: true });
    s.setScheduledWorkViewActive(true);
    expect(flags()).toEqual({ progress: false, scheduled: true, codeReview: false });
    s.setScheduledWorkViewActive(false);
    expect(flags()).toEqual({ progress: false, scheduled: false, codeReview: false });
  });

  test("clearAppOverlays closes all three", () => {
    useStore.setState({ progressViewActive: true, scheduledWorkViewActive: true, codeReviewViewActive: true });
    useStore.getState().clearAppOverlays();
    expect(flags()).toEqual({ progress: false, scheduled: false, codeReview: false });
  });

  test("openCodeReview opens the view and issues a fresh request each time", () => {
    const s = useStore.getState();
    s.setProgressViewActive(true);
    s.openCodeReview("https://github.com/o/r/pull/1");
    const first = useStore.getState().codeReviewRequest!;
    expect(flags()).toEqual({ progress: false, scheduled: false, codeReview: true });
    expect(first.url).toBe("https://github.com/o/r/pull/1");

    s.openCodeReview("https://github.com/o/r/pull/1");
    expect(useStore.getState().codeReviewRequest!.nonce).toBe(first.nonce + 1);

    s.consumeCodeReviewRequest();
    expect(useStore.getState().codeReviewRequest).toBeNull();
    // Opening without a PR doesn't invent a request.
    s.openCodeReview();
    expect(useStore.getState().codeReviewRequest).toBeNull();
  });
});

import { describe, expect, it } from "bun:test";
import { UserInputTracker } from "./user-input-tracker";

describe("UserInputTracker", () => {
  it("tracks printable typing, backspace back to empty, and grace window expiration", () => {
    let clock = 1000;
    const tracker = new UserInputTracker({ graceMs: 3000, now: () => clock });

    expect(tracker.isActivelyTyping("t1")).toBe(false);
    expect(tracker.remainingGraceMs("t1")).toBe(0);

    // User types "hi"
    expect(tracker.recordInput("t1", "h").clearedDraft).toBe(false);
    expect(tracker.recordInput("t1", "i").clearedDraft).toBe(false);
    expect(tracker.isActivelyTyping("t1")).toBe(true);
    expect(tracker.remainingGraceMs("t1")).toBeNull();

    // Even after a long pause, an unsent draft stays actively typing
    clock += 60_000;
    expect(tracker.isActivelyTyping("t1")).toBe(true);
    expect(tracker.remainingGraceMs("t1")).toBeNull();

    // Backspace once -> 1 char still in draft
    expect(tracker.recordInput("t1", "\x7f").clearedDraft).toBe(false);
    expect(tracker.isActivelyTyping("t1")).toBe(true);
    expect(tracker.remainingGraceMs("t1")).toBeNull();

    // Backspace second char -> draft cleared, grace window begins
    const cleared = tracker.recordInput("t1", "\x7f");
    expect(cleared.clearedDraft).toBe(true);
    expect(tracker.isActivelyTyping("t1")).toBe(true);
    expect(tracker.remainingGraceMs("t1")).toBe(3000);

    // Mid-grace
    clock += 1200;
    expect(tracker.isActivelyTyping("t1")).toBe(true);
    expect(tracker.remainingGraceMs("t1")).toBe(1800);

    // Grace expired -> quiet
    clock += 1800;
    expect(tracker.isActivelyTyping("t1")).toBe(false);
    expect(tracker.remainingGraceMs("t1")).toBe(0);
  });

  it("clears draft on Enter, Ctrl-C, Ctrl-U, Ctrl-D, and markPromptSubmitted", () => {
    let clock = 5000;
    const tracker = new UserInputTracker({ graceMs: 2000, now: () => clock });

    tracker.recordInput("t1", "hello");
    expect(tracker.recordInput("t1", "\r").clearedDraft).toBe(true);
    expect(tracker.remainingGraceMs("t1")).toBe(2000);

    clock += 2500;
    expect(tracker.isActivelyTyping("t1")).toBe(false);

    // Ctrl-C clears
    tracker.recordInput("t1", "draft");
    expect(tracker.recordInput("t1", "\x03").clearedDraft).toBe(true);
    clock += 2500;
    expect(tracker.isActivelyTyping("t1")).toBe(false);

    // Ctrl-U clears
    tracker.recordInput("t1", "draft");
    expect(tracker.recordInput("t1", "\x15").clearedDraft).toBe(true);
    clock += 2500;
    expect(tracker.isActivelyTyping("t1")).toBe(false);

    // Ctrl-D clears
    tracker.recordInput("t1", "draft");
    expect(tracker.recordInput("t1", "\x04").clearedDraft).toBe(true);
    clock += 2500;
    expect(tracker.isActivelyTyping("t1")).toBe(false);

    // markPromptSubmitted clears draft (e.g. hook confirms submission)
    tracker.recordInput("t1", "submitted via hook");
    expect(tracker.remainingGraceMs("t1")).toBeNull();
    tracker.markPromptSubmitted("t1");
    expect(tracker.remainingGraceMs("t1")).toBe(2000);
    clock += 2000;
    expect(tracker.isActivelyTyping("t1")).toBe(false);
  });

  it("keeps draft dirty on bracketed paste with newlines and Shift/Alt+Enter", () => {
    let clock = 1000;
    const tracker = new UserInputTracker({ graceMs: 1000, now: () => clock });

    // Multi-line bracketed paste must NOT treat embedded \n as submit
    tracker.recordInput("t1", "\x1b[200~line 1\nline 2\r\nline 3\x1b[201~");
    expect(tracker.isActivelyTyping("t1")).toBe(true);
    expect(tracker.remainingGraceMs("t1")).toBeNull();

    // Shift+Enter (CSI-u) and Alt+Enter keep draft dirty
    tracker.recordInput("t1", "\x1b[13;2u");
    tracker.recordInput("t1", "\x1b\r");
    expect(tracker.remainingGraceMs("t1")).toBeNull();

    // Plain Enter finally submits
    expect(tracker.recordInput("t1", "\r").clearedDraft).toBe(true);
    clock += 1000;
    expect(tracker.isActivelyTyping("t1")).toBe(false);
  });

  it("ignores terminal protocol sequences (focus, mouse, DA, CPR, OSC, lone ESC)", () => {
    let clock = 1000;
    const tracker = new UserInputTracker({ graceMs: 3000, now: () => clock });

    // Focus in/out, SGR mouse press/scroll, X10 mouse, DA reply, CPR, OSC color report, lone ESC
    tracker.recordInput("t1", "\x1b[I");
    tracker.recordInput("t1", "\x1b[O");
    tracker.recordInput("t1", "\x1b[<64;10;20M");
    tracker.recordInput("t1", "\x1b[<0;5;5m");
    tracker.recordInput("t1", "\x1b[M !!");
    tracker.recordInput("t1", "\x1b[?62;22c");
    tracker.recordInput("t1", "\x1b[12;34R");
    tracker.recordInput("t1", "\x1b]11;rgb:1e1e/1e1e/2e2e\x07");
    tracker.recordInput("t1", "\x1b");
    // Navigation arrows when there is NO draft should NOT trigger typing
    tracker.recordInput("t1", "\x1b[A\x1b[B\x1b[C\x1b[D");

    expect(tracker.isActivelyTyping("t1")).toBe(false);
    expect(tracker.remainingGraceMs("t1")).toBe(0);

    // Navigation arrows WHILE drafting refresh lastKeystrokeAt without clearing draft
    tracker.recordInput("t1", "abc");
    clock += 5000;
    tracker.recordInput("t1", "\x1b[D");
    expect(tracker.remainingGraceMs("t1")).toBeNull();
    expect(tracker.recordInput("t1", "\x15").clearedDraft).toBe(true);
    expect(tracker.remainingGraceMs("t1")).toBe(3000);
  });
});

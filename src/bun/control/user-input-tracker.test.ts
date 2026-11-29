import { describe, expect, it } from "bun:test";
import { UserInputTracker } from "./user-input-tracker";

describe("UserInputTracker", () => {
  it("tracks printable typing, preserves real drafts past 60s, and expires only post-clear grace", () => {
    let clock = 1000;
    const tracker = new UserInputTracker({
      graceMs: 3000,
      now: () => clock,
    });

    expect(tracker.isActivelyTyping("t1")).toBe(false);
    expect(tracker.remainingGraceMs("t1")).toBe(0);

    // User types "hi"
    expect(tracker.recordInput("t1", "h").clearedDraft).toBe(false);
    expect(tracker.recordInput("t1", "i").clearedDraft).toBe(false);
    expect(tracker.isActivelyTyping("t1")).toBe(true);
    expect(tracker.remainingGraceMs("t1")).toBeNull();

    // Long pause (10 minutes) MUST NOT auto-expire an explicit unsent draft
    clock += 600_000;
    expect(tracker.isActivelyTyping("t1")).toBe(true);
    expect(tracker.remainingGraceMs("t1")).toBeNull();

    // Backspace once -> 1 char still in draft
    expect(tracker.recordInput("t1", "\x7f").clearedDraft).toBe(false);
    expect(tracker.isActivelyTyping("t1")).toBe(true);
    expect(tracker.remainingGraceMs("t1")).toBeNull();

    // Backspace second char -> draft cleared, short grace window begins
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

  it("handles Enter, Ctrl-C, conservative Ctrl-U/Ctrl-D (including 1-char Ctrl-D), and markPromptSubmitted", () => {
    let clock = 5000;
    const tracker = new UserInputTracker({
      graceMs: 2000,
      now: () => clock,
    });

    // Enter clears draft
    tracker.recordInput("t1", "hello");
    expect(tracker.recordInput("t1", "\r").clearedDraft).toBe(true);
    expect(tracker.remainingGraceMs("t1")).toBe(2000);
    clock += 2500;
    expect(tracker.isActivelyTyping("t1")).toBe(false);

    // Ctrl-C clears draft even after cursor movement
    tracker.recordInput("t1", "draft");
    tracker.recordInput("t1", "\x1b[D");
    expect(tracker.recordInput("t1", "\x03").clearedDraft).toBe(true);
    clock += 2500;
    expect(tracker.isActivelyTyping("t1")).toBe(false);

    // Ctrl-U at end-of-line clears draft
    tracker.recordInput("t1", "end-of-line");
    expect(tracker.recordInput("t1", "\x15").clearedDraft).toBe(true);
    clock += 2500;
    expect(tracker.isActivelyTyping("t1")).toBe(false);

    // Ctrl-U with cursor moved mid-line MUST NOT clear draft (suffix remains!)
    tracker.recordInput("t1", "prefix suffix");
    tracker.recordInput("t1", "\x1b[D\x1b[D\x1b[D");
    expect(tracker.recordInput("t1", "\x15").clearedDraft).toBe(false);
    clock += 5000;
    expect(tracker.isActivelyTyping("t1")).toBe(true);
    expect(tracker.recordInput("t1", "\r").clearedDraft).toBe(true);
    clock += 2500;
    expect(tracker.isActivelyTyping("t1")).toBe(false);

    // Ctrl-D at end of even a 1-character prompt is a no-op (forward delete) -> MUST NOT clear draft!
    tracker.recordInput("t1", "x");
    expect(tracker.recordInput("t1", "\x04").clearedDraft).toBe(false);
    expect(tracker.remainingGraceMs("t1")).toBeNull();
    clock += 10_000;
    expect(tracker.isActivelyTyping("t1")).toBe(true);
    tracker.markPromptSubmitted("t1");
    expect(tracker.remainingGraceMs("t1")).toBe(0);
    expect(tracker.isActivelyTyping("t1")).toBe(false);
  });

  it("protects Up-arrow history recall and counts graphemes (emoji / combining chars) accurately", () => {
    let clock = 1000;
    const tracker = new UserInputTracker({
      graceMs: 1000,
      now: () => clock,
    });

    // Up arrow on an empty prompt recalls history -> must mark draft dirty
    tracker.recordInput("t1", "\x1b[A");
    expect(tracker.isActivelyTyping("t1")).toBe(true);
    expect(tracker.remainingGraceMs("t1")).toBeNull();
    clock += 5000;
    expect(tracker.isActivelyTyping("t1")).toBe(true);
    expect(tracker.recordInput("t1", "\x03").clearedDraft).toBe(true);
    clock += 1000;
    expect(tracker.isActivelyTyping("t1")).toBe(false);

    // Emoji, ZWJ family emoji, and combining mark each count as 1 grapheme -> 3 backspaces return to clean
    tracker.recordInput("t1", "👋👨‍👩‍👧‍👦e\u0301");
    expect(tracker.recordInput("t1", "\x7f").clearedDraft).toBe(false);
    expect(tracker.recordInput("t1", "\x7f").clearedDraft).toBe(false);
    expect(tracker.recordInput("t1", "\x7f").clearedDraft).toBe(true);
    clock += 1000;
    expect(tracker.isActivelyTyping("t1")).toBe(false);
  });

  it("streams bracketed paste across every delimiter split offset including offset 1 after ESC", () => {
    let clock = 1000;
    const tracker = new UserInputTracker({
      graceMs: 1000,
      now: () => clock,
    });

    // Split immediately after ESC (`\x1b` + `[200~line1\n`), trailing newline inside paste, split close
    tracker.recordInput("t1", "\x1b");
    tracker.recordInput("t1", "[200~line 1\n");
    expect(tracker.isActivelyTyping("t1")).toBe(true);
    expect(tracker.remainingGraceMs("t1")).toBeNull();
    tracker.recordInput("t1", "line 2\r\nline 3\n\x1b");
    expect(tracker.remainingGraceMs("t1")).toBeNull();
    tracker.recordInput("t1", "[201~");
    expect(tracker.remainingGraceMs("t1")).toBeNull();

    // Even past the short grace window, the unsubmitted pasted draft remains protected
    clock += 10_000;
    expect(tracker.isActivelyTyping("t1")).toBe(true);

    // Shift+Enter (CSI-u) and Alt+Enter keep draft dirty
    tracker.recordInput("t1", "\x1b[13;2u");
    tracker.recordInput("t1", "\x1b\r");
    expect(tracker.remainingGraceMs("t1")).toBeNull();

    // Plain Enter finally submits
    expect(tracker.recordInput("t1", "\r").clearedDraft).toBe(true);
    clock += 1000;
    expect(tracker.isActivelyTyping("t1")).toBe(false);
  });

  it("ignores terminal protocol sequences and standalone ESC without falsely marking dirty", () => {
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
    // Left/Right/Down arrows when there is NO draft should NOT trigger typing
    tracker.recordInput("t1", "\x1b[B\x1b[C\x1b[D");

    expect(tracker.isActivelyTyping("t1")).toBe(false);
    expect(tracker.remainingGraceMs("t1")).toBe(0);

    // Standalone ESC followed by Enter in a later chunk is NOT treated as Alt+Enter
    tracker.recordInput("t1", "\x1b");
    tracker.recordInput("t1", "\r");
    clock += 3000;
    expect(tracker.isActivelyTyping("t1")).toBe(false);
  });
});

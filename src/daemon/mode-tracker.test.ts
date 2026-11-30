import { describe, expect, test } from "bun:test";
import { ModeTracker } from "./mode-tracker";

const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array) => new TextDecoder().decode(b);

describe("ModeTracker", () => {
  test("starts with an empty preamble", () => {
    const t = new ModeTracker();
    t.feed(enc("plain text\r\n\x1b[31mred\x1b[0m\x1b[2J\x1b[10;5H"));
    expect(dec(t.preamble())).toBe("");
    expect(t.altScreen).toBeFalse();
  });

  test("records set modes and forgets ones that were reset again", () => {
    const t = new ModeTracker();
    t.feed(enc("\x1b[?2004h\x1b[?1000;1006h\x1b[?25l"));
    t.feed(enc("\x1b[?1000l"));
    const preamble = dec(t.preamble());
    expect(preamble).toContain("\x1b[?2004h");
    expect(preamble).toContain("\x1b[?1006h");
    expect(preamble).toContain("\x1b[?25l");
    expect(preamble).not.toContain("?1000");

    t.feed(enc("\x1b[?25h\x1b[?2004l\x1b[?1006l"));
    expect(dec(t.preamble())).toBe("");
  });

  test("tracks the alternate screen and emits it first", () => {
    const t = new ModeTracker();
    t.feed(enc("\x1b[?2004h\x1b[?1049h"));
    expect(t.altScreen).toBeTrue();
    expect(dec(t.preamble()).startsWith("\x1b[?1049h")).toBeTrue();
    t.feed(enc("\x1b[?1049l"));
    expect(t.altScreen).toBeFalse();
    expect(dec(t.preamble())).toBe("\x1b[?2004h");
  });

  test("handles sequences split across chunks at every position", () => {
    const sequence = "before\x1b[?1049h\x1b[?2004hafter";
    for (let cut = 1; cut < sequence.length; cut++) {
      const t = new ModeTracker();
      t.feed(enc(sequence.slice(0, cut)));
      t.feed(enc(sequence.slice(cut)));
      expect(dec(t.preamble())).toBe("\x1b[?1049h\x1b[?2004h");
    }
    const t = new ModeTracker();
    for (const ch of sequence) t.feed(enc(ch));
    expect(dec(t.preamble())).toBe("\x1b[?1049h\x1b[?2004h");
  });

  test("tracks kitty keyboard push and pop", () => {
    const t = new ModeTracker();
    t.feed(enc("\x1b[>1u\x1b[>5u"));
    expect(dec(t.preamble())).toBe("\x1b[>1u\x1b[>5u");
    t.feed(enc("\x1b[<u"));
    expect(dec(t.preamble())).toBe("\x1b[>1u");
    t.feed(enc("\x1b[<3u"));
    expect(dec(t.preamble())).toBe("");
  });

  test("ignores untracked modes, non-private CSI and an ESC that starts no CSI", () => {
    const t = new ModeTracker();
    t.feed(enc("\x1b[?2026h\x1b[4h\x1b]0;title\x07\x1b(B\x1b"));
    t.feed(enc("M\x1b[?12h"));
    expect(dec(t.preamble())).toBe("");
  });
});

import { describe, expect, it } from "bun:test";
import { stripAnsi, tailLines } from "./ansi-strip";

describe("stripAnsi", () => {
  it("strips CSI colors, OSC titles, and DCS sequences", () => {
    const input =
      "\x1b]0;Claude Code\x07\x1b[32mHello\x1b[0m \x1b[1;34mworld\x1b[0m\x1bP1+r524742=38\x1b\\!";
    expect(stripAnsi(input)).toBe("Hello world!");
  });

  it("resolves carriage-return spinner overwrites", () => {
    const input = "Working... 10%\rWorking... 50%\rDone!         \r\nNext line";
    expect(stripAnsi(input)).toBe("Done!         \nNext line");
  });
});

describe("tailLines", () => {
  it("trims trailing empty viewport lines and returns last N lines", () => {
    const text = "line 1\nline 2\nline 3\nline 4\n\n   \n";
    expect(tailLines(text, 2)).toEqual(["line 3", "line 4"]);
    expect(tailLines(text, 10)).toEqual(["line 1", "line 2", "line 3", "line 4"]);
  });
});

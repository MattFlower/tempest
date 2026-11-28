import { describe, expect, it } from "bun:test";
import { extractUserRequest, parseLine, parseText, parseToolArgs } from "./antigravity-transcript-parser";

function line(obj: unknown): string {
  return JSON.stringify(obj);
}

describe("extractUserRequest", () => {
  it("returns the body of the USER_REQUEST block, dropping agy metadata", () => {
    const content =
      "<USER_REQUEST>\nFix the failing test\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: now.\n</ADDITIONAL_METADATA>";
    expect(extractUserRequest(content)).toBe("Fix the failing test");
  });

  it("falls back to the whole content", () => {
    expect(extractUserRequest("  plain prompt ")).toBe("plain prompt");
  });
});

describe("parseToolArgs", () => {
  it("passes object args through", () => {
    expect(parseToolArgs({ Path: "/a" })).toEqual({ Path: "/a" });
  });

  it("decodes the doubly encoded string form from transcript.jsonl", () => {
    const raw = JSON.stringify({ Path: JSON.stringify("/a/b.ts"), StartLine: JSON.stringify("10") });
    expect(parseToolArgs(raw)).toEqual({ Path: "/a/b.ts", StartLine: "10" });
  });
});

describe("parseLine", () => {
  it("parses a user step", () => {
    const result = parseLine(
      line({ type: "USER_INPUT", created_at: "2026-01-01T00:00:00Z", content: "<USER_REQUEST>hi</USER_REQUEST>" }),
    );
    expect(result.kind).toBe("message");
    if (result.kind !== "message") return;
    expect(result.message).toMatchObject({ type: "user", textContent: "hi", timestamp: "2026-01-01T00:00:00Z" });
  });

  it("parses an assistant step with text and a shell tool call", () => {
    const result = parseLine(
      line({
        type: "PLANNER_RESPONSE",
        content: "Running tests",
        thinking: "hidden",
        tool_calls: [{ name: "run_command", args: { CommandLine: "bun test", Cwd: "/w" } }],
      }),
    );
    if (result.kind !== "message") throw new Error("expected message");
    expect(result.message.type).toBe("assistant");
    expect(result.message.textContent).toBe("Running tests");
    expect(result.message.toolCalls).toHaveLength(1);
    expect(result.message.toolCalls[0]).toMatchObject({ name: "Bash", inputSummary: "bun test" });
  });

  it("normalizes writes to Claude's Write shape", () => {
    const result = parseLine(
      line({
        type: "PLANNER_RESPONSE",
        tool_calls: [{ name: "write_file", args: { Path: "/w/a.ts", Content: "x", Overwrite: true } }],
      }),
    );
    if (result.kind !== "message") throw new Error("expected message");
    const [call] = result.message.toolCalls;
    expect(call!.name).toBe("Write");
    expect(call!.inputSummary).toBe("/w/a.ts");
    expect(JSON.parse(call!.fullInput!)).toEqual({ file_path: "/w/a.ts", content: "x" });
  });

  it("expands replacement chunks into Claude-style Edit calls", () => {
    const result = parseLine(
      line({
        type: "PLANNER_RESPONSE",
        tool_calls: [
          {
            name: "multi_replace_file_content",
            args: {
              TargetFile: "/w/a.ts",
              ReplacementChunks: [
                { TargetContent: "a", ReplacementContent: "b" },
                { TargetContent: "c", ReplacementContent: "d" },
              ],
            },
          },
        ],
      }),
    );
    if (result.kind !== "message") throw new Error("expected message");
    expect(result.message.toolCalls.map((c) => [c.name, JSON.parse(c.fullInput!)])).toEqual([
      ["Edit", { file_path: "/w/a.ts", old_string: "a", new_string: "b" }],
      ["Edit", { file_path: "/w/a.ts", old_string: "c", new_string: "d" }],
    ]);
  });

  it("keeps an unrecognized edit shape as a generic Edit that still names the file", () => {
    const result = parseLine(
      line({ type: "PLANNER_RESPONSE", tool_calls: [{ name: "edit_file", args: { Path: "/w/a.ts", Instruction: "x" } }] }),
    );
    if (result.kind !== "message") throw new Error("expected message");
    const [call] = result.message.toolCalls;
    expect(call!.name).toBe("Edit");
    expect(JSON.parse(call!.fullInput!).file_path).toBe("/w/a.ts");
  });

  it("shows errors as system messages and skips tool output and injected context", () => {
    expect(parseLine(line({ type: "ERROR_MESSAGE", error: "boom" }))).toMatchObject({
      kind: "message",
      message: { type: "system", textContent: "boom" },
    });
    expect(parseLine(line({ type: "GENERIC", content: "output" })).kind).toBe("skipped");
    expect(parseLine(line({ type: "SYSTEM_MESSAGE", content: "ctx" })).kind).toBe("skipped");
    expect(parseLine(line({ type: "PLANNER_RESPONSE", thinking: "only thinking" })).kind).toBe("skipped");
    expect(parseLine("not json").kind).toBe("skipped");
  });
});

describe("parseText", () => {
  it("keeps message order and drops skipped steps", () => {
    const text = [
      line({ type: "USER_INPUT", content: "<USER_REQUEST>go</USER_REQUEST>" }),
      line({ type: "PLANNER_RESPONSE", tool_calls: [{ name: "read_file", args: { Path: "/w/a.ts" } }] }),
      line({ type: "GENERIC", content: "file text" }),
      line({ type: "PLANNER_RESPONSE", content: "done" }),
      "",
    ].join("\n");
    expect(parseText(text).map((m) => [m.type, m.textContent ?? m.toolCalls[0]?.name])).toEqual([
      ["user", "go"],
      ["assistant", "Read"],
      ["assistant", "done"],
    ]);
  });
});

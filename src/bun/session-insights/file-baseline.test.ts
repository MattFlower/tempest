import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { undoEdits } from "./file-baseline";
import { InsightsAccumulator } from "./insights-accumulator";
import { ingestClaudeRecord } from "./claude-insights";
import { ingestCodexRecord } from "./codex-insights";
import { SessionInsightsService } from "./session-insights-service";

const root = mkdtempSync(join(tmpdir(), "file-baseline-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const line = (o: unknown) => JSON.stringify(o) + "\n";
const tool = (id: string, name: string, input: unknown) => ({
  type: "assistant",
  message: { content: [{ type: "tool_use", id, name, input }] },
});
const result = (id: string, content: string) => ({
  type: "user",
  message: { content: [{ type: "tool_result", tool_use_id: id, content }] },
});

describe("undoEdits", () => {
  test("undoes replacements newest first", () => {
    const ops = [
      { kind: "replace" as const, edits: [{ oldText: "a = 1", newText: "a = 2", all: false }] },
      { kind: "replace" as const, edits: [{ oldText: "a = 2", newText: "a = 3", all: false }] },
    ];
    expect(undoEdits("x\na = 3\n", ops)).toBe("x\na = 1\n");
  });

  test("a created file has an empty baseline; an overwrite is unknown", () => {
    expect(undoEdits("new", [{ kind: "write", created: true }])).toBe("");
    expect(undoEdits("new", [{ kind: "write", created: false }])).toBeNull();
    expect(undoEdits("new", [{ kind: "write" }])).toBeNull();
  });

  test("gives up when the edited text is missing or ambiguous", () => {
    const op = { kind: "replace" as const, edits: [{ oldText: "a", newText: "b", all: false }] };
    expect(undoEdits("zzz", [op])).toBeNull();
    expect(undoEdits("b b", [op])).toBeNull();
    expect(undoEdits("b b", [{ kind: "replace", edits: [{ oldText: "a", newText: "b", all: true }] }])).toBe("a a");
  });
});

describe("recorded edit operations", () => {
  test("Claude Write learns whether it created the file", () => {
    const acc = new InsightsAccumulator();
    ingestClaudeRecord(acc, tool("w", "Write", { file_path: "/p/new.ts", content: "x" }));
    ingestClaudeRecord(acc, result("w", "File created successfully at: /p/new.ts"));
    expect(acc.editOps.get("/p/new.ts")).toEqual([{ kind: "write", created: true }]);
  });

  test("Codex patch hunks undo to the original text", () => {
    const acc = new InsightsAccumulator();
    ingestCodexRecord(acc, { type: "turn_context", payload: { cwd: "/w" } });
    const patch = [
      "*** Begin Patch",
      "*** Update File: a.ts",
      "@@ function f",
      " keep",
      "-old one",
      "+new one",
      "+new two",
      " tail",
      "*** End Patch",
    ].join("\n");
    ingestCodexRecord(acc, { type: "response_item", payload: { type: "custom_tool_call", call_id: "c", name: "apply_patch", input: patch } });
    const ops = acc.editOps.get("/w/a.ts")!;
    expect(undoEdits("head\nkeep\nnew one\nnew two\ntail\n", ops)).toBe("head\nkeep\nold one\ntail\n");
  });

  test("Claude file-history keeps the lowest version per file", () => {
    const acc = new InsightsAccumulator();
    const snap = (version: number, backupFileName: string | null) => ({
      type: "file-history-snapshot",
      snapshot: { trackedFileBackups: { "src/a.ts": { backupFileName, version, realParentDir: "/repo/src" } } },
    });
    ingestClaudeRecord(acc, snap(2, "h@v2"));
    ingestClaudeRecord(acc, snap(1, "h@v1"));
    ingestClaudeRecord(acc, snap(3, "h@v3"));
    expect(acc.fileBackups.get("/repo/src/a.ts")).toEqual({ version: 1, backupFileName: "h@v1" });
  });
});

describe("SessionInsightsService.getFileBaseline", () => {
  const sessionId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

  function setup(records: unknown[]) {
    const claudeDir = join(root, `claude-${Math.random().toString(36).slice(2)}`);
    const projectDir = join(claudeDir, "projects", "-ws");
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(join(projectDir, `${sessionId}.jsonl`), records.map(line).join(""));
    return { claudeDir, svc: new SessionInsightsService({ getMessages: async () => [] } as any, { claudeDir }) };
  }

  test("prefers Claude's v1 backup", async () => {
    const file = join(root, "backed.ts");
    writeFileSync(file, "current\n");
    const { claudeDir, svc } = setup([
      { type: "file-history-snapshot", snapshot: { trackedFileBackups: { [file]: { backupFileName: "k@v1", version: 1 } } } },
    ]);
    mkdirSync(join(claudeDir, "file-history", sessionId), { recursive: true });
    writeFileSync(join(claudeDir, "file-history", sessionId, "k@v1"), "original\n");
    const b = await svc.getFileBaseline({ agentKind: "claude", sessionId, workspacePath: "/ws", filePath: file });
    expect(b).toEqual({ content: "original\n", source: "session-start" });
  });

  test("falls back to undoing the session's edits", async () => {
    const file = join(root, "edited.ts");
    writeFileSync(file, "let a = 2;\n");
    const { svc } = setup([tool("e", "Edit", { file_path: file, old_string: "a = 1", new_string: "a = 2" })]);
    const b = await svc.getFileBaseline({ agentKind: "claude", sessionId, workspacePath: "/ws", filePath: file });
    expect(b).toEqual({ content: "let a = 1;\n", source: "session-start" });
  });

  test("reports none when nothing can recover the earlier text", async () => {
    const file = join(root, "overwritten.ts");
    writeFileSync(file, "x");
    const { svc } = setup([
      tool("w", "Write", { file_path: file, content: "x" }),
      result("w", `The file ${file} has been updated successfully.`),
    ]);
    const b = await svc.getFileBaseline({ agentKind: "claude", sessionId, workspacePath: "/ws", filePath: file });
    expect(b).toEqual({ content: null, source: "none" });
  });
});

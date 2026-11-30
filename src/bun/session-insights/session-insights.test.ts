import { afterAll, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InsightsAccumulator } from "./insights-accumulator";
import { ingestClaudeRecord } from "./claude-insights";
import { ingestCodexRecord } from "./codex-insights";
import { SessionInsightsService, contextUsage } from "./session-insights-service";

const root = mkdtempSync(join(tmpdir(), "session-insights-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const fakeAggregator = { getMessages: async () => [] } as any;
const line = (o: unknown) => JSON.stringify(o) + "\n";

function assistant(content: unknown[], usage?: Record<string, number>, extra: Record<string, unknown> = {}) {
  return { type: "assistant", timestamp: "2026-11-29T10:00:00Z", message: { model: "claude-opus-5-5", content, usage }, ...extra };
}
function toolResult(id: string, content: unknown) {
  return { type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content }] } };
}

describe("Claude transcripts", () => {
  test("collects environment, files, sources, artifacts and PRs", () => {
    const acc = new InsightsAccumulator();
    const records = [
      { type: "user", cwd: "/repo", gitBranch: "feature", message: { content: "Fix the bug" } },
      {
        type: "attachment",
        attachment: {
          type: "environment",
          snapshot: { workingDirectory: "/repo", isWorktree: true, additionalWorkingDirectories: ["/docs"] },
        },
        rendered: [{ content: "x".repeat(400) }],
      },
      { type: "user", message: { content: "<command-name>/add-dir</command-name>\n<command-args>/extra</command-args>" } },
      assistant([
        { type: "tool_use", id: "e1", name: "Edit", input: { file_path: "src/a.ts", old_string: "a\nb", new_string: "a\nb\nc" } },
        { type: "tool_use", id: "w1", name: "Write", input: { file_path: "/repo/b.md", content: "one\ntwo\n" } },
        { type: "tool_use", id: "f1", name: "WebFetch", input: { url: "https://example.com/docs", prompt: "?" } },
        { type: "tool_use", id: "s1", name: "WebSearch", input: { query: "bun zstd" } },
        { type: "tool_use", id: "m1", name: "mcp__tempest__show_markdown", input: { title: "Design", markdown: "# hi" } },
        { type: "tool_use", id: "p1", name: "Bash", input: { command: "gh pr create --fill" } },
        { type: "tool_use", id: "a1", name: "Artifact", input: { file_path: "/tmp/report.html" } },
      ], { input_tokens: 10, cache_read_input_tokens: 5000, cache_creation_input_tokens: 90, output_tokens: 100 }),
      toolResult("m1", "Markdown displayed. markdown_id: 1fabbd5c-62c8-40fe-82d7-9d68c781cbc2 — pass this back"),
      toolResult("p1", "https://github.com/owner/repo/pull/42\n"),
      toolResult("a1", "Published /tmp/report.html at https://claude.ai/artifact/AbC123 (Version 1)"),
      assistant([
        { type: "tool_use", id: "m2", name: "mcp__tempest__show_markdown", input: { title: "Design v2", markdown_id: "1fabbd5c-62c8-40fe-82d7-9d68c781cbc2", markdown: "#" } },
      ]),
      { type: "custom-title", customTitle: "Bug hunt" },
    ];
    for (const r of records) ingestClaudeRecord(acc, r);

    expect(acc.cwd).toBe("/repo");
    expect(acc.gitBranch).toBe("feature");
    expect(acc.isWorktree).toBe(true);
    expect(acc.title).toBe("Bug hunt");
    expect([...acc.additionalDirs]).toEqual(["/docs", "/extra"]);
    expect(acc.turns).toBe(1);
    expect(acc.usedTokens).toBe(5200);

    expect(acc.files.get("/repo/src/a.ts")).toMatchObject({ edits: 1, added: 3, removed: 2 });
    expect(acc.files.get("/repo/b.md")).toMatchObject({ added: 2, removed: 0 });

    const sources = [...acc.sources.values()].map((s) => [s.kind, s.target]);
    expect(sources).toEqual([["fetch", "https://example.com/docs"], ["search", "bun zstd"]]);

    const artifacts = [...acc.artifacts.values()];
    expect(artifacts).toHaveLength(2);
    expect(artifacts.find((a) => a.kind === "markdown")).toMatchObject({
      id: "1fabbd5c-62c8-40fe-82d7-9d68c781cbc2",
      title: "Design v2",
      updates: 2,
    });
    expect(artifacts.find((a) => a.kind === "published")).toMatchObject({
      url: "https://claude.ai/artifact/AbC123",
      title: "report",
    });

    expect([...acc.pullRequests.values()]).toEqual([{ url: "https://github.com/owner/repo/pull/42", repo: "owner/repo", number: 42 }]);
  });

  test("ignores PR links from commands that did not create a PR", () => {
    const acc = new InsightsAccumulator();
    ingestClaudeRecord(acc, assistant([{ type: "tool_use", id: "b", name: "Bash", input: { command: "gh pr list" } }]));
    ingestClaudeRecord(acc, toolResult("b", "https://github.com/o/r/pull/1"));
    expect(acc.pullRequests.size).toBe(0);
  });

  test("compaction clears the conversation but keeps the counters", () => {
    const acc = new InsightsAccumulator();
    ingestClaudeRecord(acc, { type: "user", message: { content: "x".repeat(4000) } });
    ingestClaudeRecord(acc, { type: "system", subtype: "compact_boundary" });
    expect(acc.chars.user).toBe(0);
    expect(acc.compactions).toBe(1);
    expect(acc.turns).toBe(1);
  });

  test("skips sidechain records", () => {
    const acc = new InsightsAccumulator();
    ingestClaudeRecord(acc, { ...assistant([{ type: "tool_use", id: "x", name: "Write", input: { file_path: "/a", content: "" } }]), isSidechain: true });
    expect(acc.files.size).toBe(0);
  });
});

describe("Codex rollouts", () => {
  test("reads model, context window, patches and web searches", () => {
    const acc = new InsightsAccumulator();
    const patch = "*** Begin Patch\n*** Update File: src/x.ts\n@@\n-old\n+new\n+more\n*** Add File: y.md\n+hello\n*** End Patch";
    const records = [
      { type: "session_meta", payload: { cwd: "/work", runtime_workspace_roots: ["/work", "/other"], base_instructions: { text: "sys" } } },
      { type: "turn_context", payload: { cwd: "/work", model: "gpt-6" } },
      { type: "event_msg", payload: { type: "user_message", message: "hi" } },
      { type: "response_item", payload: { type: "custom_tool_call", call_id: "c1", name: "apply_patch", input: patch } },
      {
        type: "response_item",
        payload: { type: "function_call", call_id: "c2", name: "shell", arguments: JSON.stringify({ command: ["bash", "-lc", "gh pr create -f"] }) },
      },
      { type: "response_item", payload: { type: "function_call_output", call_id: "c2", output: "https://github.com/a/b/pull/7" } },
      { type: "response_item", payload: { type: "web_search_call", action: { type: "search", query: "zstd frames" } } },
      {
        type: "event_msg",
        payload: { type: "token_count", info: { last_token_usage: { input_tokens: 9000, output_tokens: 100 }, model_context_window: 258400 } },
      },
    ];
    for (const r of records) ingestCodexRecord(acc, r);

    expect(acc.model).toBe("gpt-6");
    expect([...acc.additionalDirs]).toEqual(["/other"]);
    expect(acc.usedTokens).toBe(9100);
    expect(acc.windowTokens).toBe(258400);
    expect(acc.turns).toBe(1);
    expect(acc.files.get("/work/src/x.ts")).toMatchObject({ added: 2, removed: 1 });
    expect(acc.files.get("/work/y.md")).toMatchObject({ added: 1, removed: 0 });
    expect([...acc.pullRequests.keys()]).toEqual(["https://github.com/a/b/pull/7"]);
    expect([...acc.sources.values()].map((s) => s.target)).toEqual(["zstd frames"]);
  });
});

describe("contextUsage", () => {
  test("categories sum to the used total, with the remainder as system prompt", () => {
    const acc = new InsightsAccumulator();
    acc.usedTokens = 10_000;
    acc.addChars("user", 4000); // ~1000 tokens
    acc.addChars("toolResults", 8000); // ~2000 tokens
    const ctx = contextUsage("claude", acc)!;
    expect(ctx.windowTokens).toBe(200_000);
    expect(ctx.categories.reduce((s, c) => s + c.tokens, 0)).toBe(10_000);
    expect(ctx.categories.find((c) => c.key === "system")!.tokens).toBe(7000);
  });

  test("scales an over-estimate down to the reported total", () => {
    const acc = new InsightsAccumulator();
    acc.usedTokens = 1000;
    acc.addChars("toolResults", 40_000);
    const ctx = contextUsage("claude", acc)!;
    expect(ctx.categories.reduce((s, c) => s + c.tokens, 0)).toBe(1000);
  });

  test("usage above 200k implies the 1M window", () => {
    const acc = new InsightsAccumulator();
    acc.usedTokens = 350_000;
    expect(contextUsage("claude", acc)!.windowTokens).toBe(1_000_000);
  });
});

describe("SessionInsightsService", () => {
  test("finds a Claude transcript and reads appended lines incrementally", async () => {
    const claudeDir = join(root, "claude");
    const projectDir = join(claudeDir, "projects", "-ws-proj");
    mkdirSync(projectDir, { recursive: true });
    const id = "3a775b03-a148-4148-910b-ca3f6597109a";
    const file = join(projectDir, `${id}.jsonl`);
    writeFileSync(file, line({ type: "user", cwd: "/ws/proj", message: { content: "hello" } }));

    const svc = new SessionInsightsService(fakeAggregator, { claudeDir, codexDir: join(root, "codex") });
    const first = await svc.getInsights({ workspacePath: "/ws/proj", agentKind: "claude", sessionId: id });
    expect(first.transcriptPath).toBe(file);
    expect(first.turns).toBe(1);
    expect(first.files).toEqual([]);

    // A partial trailing line must wait for its newline.
    const edit = line(assistant([{ type: "tool_use", id: "w", name: "Write", input: { file_path: "/ws/proj/n.ts", content: "x" } }]));
    appendFileSync(file, edit.slice(0, 20));
    const partial = await svc.getInsights({ workspacePath: "/ws/proj", agentKind: "claude", sessionId: id });
    expect(partial.files).toEqual([]);
    appendFileSync(file, edit.slice(20));
    const second = await svc.getInsights({ workspacePath: "/ws/proj", agentKind: "claude", sessionId: id });
    expect(second.files.map((f) => f.path)).toEqual(["/ws/proj/n.ts"]);
    expect(second.turns).toBe(1);
  });

  test("finds a Codex rollout by session id", async () => {
    const codexDir = join(root, "codex2");
    const id = "01a1c29b-39e3-7a03-aee0-b677795f610f";
    const day = join(codexDir, "sessions", "2026", "11", "09");
    mkdirSync(day, { recursive: true });
    writeFileSync(join(day, `rollout-2026-11-09T18-18-35-${id}.jsonl`), line({ type: "turn_context", payload: { cwd: "/c", model: "gpt-6" } }));
    const svc = new SessionInsightsService(fakeAggregator, { claudeDir: join(root, "none"), codexDir });
    const r = await svc.getInsights({ workspacePath: "/c", agentKind: "codex", sessionId: id });
    expect(r.model).toBe("gpt-6");
    expect(r.cwd).toBe("/c");
  });

  test("without a session, returns workspace basics", async () => {
    const svc = new SessionInsightsService(fakeAggregator, { claudeDir: join(root, "none"), codexDir: join(root, "none") });
    const r = await svc.getInsights({ workspacePath: "/ws", agentKind: "claude" });
    expect(r.cwd).toBe("/ws");
    expect(r.context).toBeUndefined();
    expect(r.machine.hostname.length).toBeGreaterThan(0);
  });

  test("drops show_* artifacts whose result never arrived and resolves files for the rest", async () => {
    const claudeDir = join(root, "claude3");
    const projectDir = join(claudeDir, "projects", "-p");
    mkdirSync(projectDir, { recursive: true });
    const id = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    const pageId = "11111111-2222-3333-4444-555555555555";
    writeFileSync(
      join(projectDir, `${id}.jsonl`),
      line(assistant([
        { type: "tool_use", id: "t1", name: "mcp__tempest__show_webpage", input: { title: "Mock", html: "<p>" } },
        { type: "tool_use", id: "t2", name: "mcp__tempest__show_webpage", input: { title: "Pending", html: "<p>" } },
      ])) + line(toolResult("t1", `Webpage displayed. page_id: ${pageId} — pass`)),
    );
    const svc = new SessionInsightsService(fakeAggregator, {
      claudeDir,
      artifactFile: (kind, artifactId) => (kind === "webpage" && artifactId === pageId ? "/previews/x.html" : undefined),
    });
    const r = await svc.getInsights({ workspacePath: "/p", agentKind: "claude", sessionId: id });
    expect(r.artifacts).toEqual([
      expect.objectContaining({ kind: "webpage", title: "Mock", id: pageId, filePath: "/previews/x.html" }),
    ]);
  });
});

import { describe, expect, it } from "bun:test";
import { normalizeHookPayload } from "./hook-event-listener";

describe("normalizeHookPayload", () => {
  it("maps Claude/Codex snake_case payloads", () => {
    expect(
      normalizeHookPayload({
        event_type: "pre_tool_use",
        pid: 42,
        session_id: "s1",
        cwd: "/w",
        transcript_path: "/t.jsonl",
        tool_name: "Bash",
      }),
    ).toEqual({
      eventType: "pre_tool_use",
      pid: 42,
      sessionId: "s1",
      cwd: "/w",
      transcriptPath: "/t.jsonl",
      toolName: "Bash",
    });
  });

  it("maps Antigravity's camelCase payload, conversation id and tool call", () => {
    expect(
      normalizeHookPayload({
        event_type: "stop",
        pid: 7,
        agent: "antigravity",
        conversationId: "c-1",
        cwd: "/w",
        transcriptPath: "/brain/c-1/t.jsonl",
        toolCall: { name: "run_command" },
      }),
    ).toEqual({
      eventType: "stop",
      pid: 7,
      sessionId: "c-1",
      cwd: "/w",
      transcriptPath: "/brain/c-1/t.jsonl",
      toolName: "run_command",
      agent: "antigravity",
    });
  });
});

describe("tempest-hook.ts reply", () => {
  const script = new URL("./tempest-hook.ts", import.meta.url).pathname;

  async function run(args: string[]): Promise<string> {
    const proc = Bun.spawn(["bun", script, ...args], { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
    proc.stdin.write('{"conversationId":"c"}');
    proc.stdin.end();
    const out = await new Response(proc.stdout).text();
    await proc.exited;
    return out;
  }

  it("prints the {} agy requires, even when Tempest isn't listening", async () => {
    expect(JSON.parse(await run(["stop", "/nonexistent/tempest.sock", "antigravity"]))).toEqual({});
  });

  it("stays silent for Claude and Codex", async () => {
    expect(await run(["stop", "/nonexistent/tempest.sock"])).toBe("");
  });
});

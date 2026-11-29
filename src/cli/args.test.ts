import { describe, expect, it } from "bun:test";
import { ArgParseError, parseArgs } from "./args";

describe("parseArgs", () => {
  it("parses help and --skill / manual", () => {
    expect(parseArgs([])).toEqual({ kind: "help", json: false });
    expect(parseArgs(["--help"])).toEqual({ kind: "help", json: false });
    expect(parseArgs(["--skill"])).toEqual({ kind: "skill", json: false });
    expect(parseArgs(["manual", "--json"])).toEqual({ kind: "skill", json: true });
  });

  it("parses repo and workspace commands including model/effort", () => {
    expect(parseArgs(["repo", "list", "--json"])).toEqual({ kind: "repo_list", json: true });
    expect(parseArgs(["ws", "ls", "-r", "my-repo"])).toEqual({
      kind: "workspace_list",
      repo: "my-repo",
      json: false,
    });
    expect(
      parseArgs([
        "workspace",
        "create",
        "feat-auth",
        "--branch",
        "main",
        "--agent",
        "claude",
        "--model",
        "opus",
        "--effort",
        "high",
        "--plan-mode",
        "--prompt",
        "Plan OAuth",
        "--json",
      ]),
    ).toEqual({
      kind: "workspace_create",
      name: "feat-auth",
      repo: undefined,
      branch: "main",
      useExistingBranch: false,
      agent: "claude",
      prompt: "Plan OAuth",
      promptFile: undefined,
      model: "opus",
      effort: "high",
      planMode: true,
      label: undefined,
      fromAgentId: undefined,
      noHeader: false,
      focus: false,
      json: true,
    });
  });

  it("parses agent launch with positional prompt, model, effort, and --from", () => {
    expect(
      parseArgs([
        "agent",
        "launch",
        "codex",
        "Review",
        "the",
        "diff",
        "--model",
        "gpt-5",
        "--effort",
        "xhigh",
        "--from",
        "agent-1",
        "--focus",
      ]),
    ).toEqual({
      kind: "agent_launch",
      agent: "codex",
      prompt: "Review the diff",
      promptFile: undefined,
      workspace: undefined,
      model: "gpt-5",
      effort: "xhigh",
      planMode: false,
      label: undefined,
      fromAgentId: "agent-1",
      noHeader: false,
      focus: true,
      json: false,
    });
  });

  it("parses agent send, reply, read, wait, list, whoami", () => {
    expect(
      parseArgs(["agent", "send", "a1", "hello", "world", "--now", "--no-enter"]),
    ).toEqual({
      kind: "agent_send",
      targetId: "a1",
      message: "hello world",
      stdin: false,
      fromAgentId: undefined,
      noHeader: false,
      raw: false,
      now: true,
      enter: false,
      json: false,
    });

    expect(parseArgs(["agent", "reply", "done!", "--json"])).toEqual({
      kind: "agent_reply",
      message: "done!",
      stdin: false,
      fromAgentId: undefined,
      noHeader: false,
      now: false,
      json: true,
    });

    expect(parseArgs(["agent", "read", "a1", "-n", "40", "--raw"])).toEqual({
      kind: "agent_read",
      targetId: "a1",
      lines: 40,
      raw: true,
      json: false,
    });

    expect(
      parseArgs(["agent", "wait", "a1", "--timeout", "120", "--for", "needs-input", "--json"]),
    ).toEqual({
      kind: "agent_wait",
      targetId: "a1",
      timeoutSec: 120,
      waitFor: "needs_input",
      json: true,
    });

    expect(parseArgs(["agent", "list", "--all", "--json"])).toEqual({
      kind: "agent_list",
      workspace: undefined,
      all: true,
      json: true,
    });

    expect(parseArgs(["agent", "whoami", "--json"])).toEqual({
      kind: "agent_whoami",
      json: true,
    });

    expect(parseArgs(["agent", "inbox", "--pending", "-n", "10", "--json"])).toEqual({
      kind: "agent_inbox",
      targetId: undefined,
      limit: 10,
      pendingOnly: true,
      json: true,
    });

    expect(parseArgs(["agent", "messages", "a1"])).toEqual({
      kind: "agent_inbox",
      targetId: "a1",
      limit: undefined,
      pendingOnly: false,
      json: false,
    });
  });

  it("rejects invalid agents, unknown commands, and bad numeric flags", () => {
    expect(() => parseArgs(["agent", "launch", "shell", "ls"])).toThrow(ArgParseError);
    expect(() => parseArgs(["terminal", "list"])).toThrow(ArgParseError);
    expect(() => parseArgs(["agent", "read", "a1", "--lines", "0"])).toThrow(ArgParseError);
    expect(() => parseArgs(["agent", "inbox", "--limit", "0"])).toThrow(ArgParseError);
    expect(() => parseArgs(["agent", "inbox", "--limit", "101"])).toThrow(ArgParseError);
    expect(() => parseArgs(["agent", "wait", "a1", "--timeout", "-1"])).toThrow(ArgParseError);
    expect(() => parseArgs(["agent", "wait", "a1", "--for", "bogus"])).toThrow(ArgParseError);
  });

  it("handles dash-leading messages, `--` before `--help`, and rejects conflicting input options", () => {
    // Markdown bullets and horizontal rules pass without needing `--`
    expect(parseArgs(["agent", "reply", "- item one\n- item two"])).toMatchObject({
      kind: "agent_reply",
      message: "- item one\n- item two",
    });
    expect(parseArgs(["agent", "reply", "--- summary"])).toMatchObject({
      kind: "agent_reply",
      message: "--- summary",
    });

    // `--` stops flag parsing including `--help` and `--skill`
    expect(parseArgs(["agent", "send", "a1", "--", "--help"])).toMatchObject({
      kind: "agent_send",
      targetId: "a1",
      message: "--help",
    });
    expect(parseArgs(["agent", "reply", "--", "-x"])).toMatchObject({
      kind: "agent_reply",
      message: "-x",
    });

    // Unknown flag-like token still fails with a helpful hint about `--` / `--stdin`
    expect(() => parseArgs(["agent", "reply", "--bogus"])).toThrow(/--stdin/);

    // Conflicting prompt/stdin options are rejected
    expect(() =>
      parseArgs(["workspace", "create", "w1", "--agent", "claude", "--prompt", "a", "--prompt-file", "b"]),
    ).toThrow(ArgParseError);
    expect(() =>
      parseArgs(["agent", "launch", "claude", "--prompt", "a", "--prompt-file", "b"]),
    ).toThrow(ArgParseError);
    expect(() =>
      parseArgs(["agent", "send", "a1", "--stdin", "extra"]),
    ).toThrow(ArgParseError);
    expect(() =>
      parseArgs(["agent", "reply", "--stdin", "extra"]),
    ).toThrow(ArgParseError);

    // String option followed immediately by another flag or `--` reports missing value
    expect(() => parseArgs(["agent", "list", "--workspace", "--json"])).toThrow(
      /Missing value for --workspace/,
    );
    expect(() => parseArgs(["agent", "list", "--workspace", "--"])).toThrow(
      /Missing value for --workspace/,
    );
    expect(() =>
      parseArgs(["agent", "launch", "claude", "--model", "--effort", "high"]),
    ).toThrow(/Missing value for --model/);
    // `-` still works as stdin sentinel for --prompt-file
    expect(parseArgs(["agent", "launch", "claude", "--prompt-file", "-"])).toMatchObject({
      kind: "agent_launch",
      agent: "claude",
      promptFile: "-",
    });
  });
});

import { isAgentKind, type AgentKind, type WaitTarget } from "../bun/control/types";

export type ParsedCommand =
  | { kind: "help"; json: boolean }
  | { kind: "skill"; json: boolean }
  | { kind: "repo_list"; json: boolean }
  | { kind: "workspace_list"; repo?: string; json: boolean }
  | {
      kind: "workspace_create";
      name: string;
      repo?: string;
      branch?: string;
      useExistingBranch: boolean;
      agent?: AgentKind;
      prompt?: string;
      promptFile?: string;
      model?: string;
      effort?: string;
      planMode: boolean;
      label?: string;
      fromAgentId?: string;
      noHeader: boolean;
      focus: boolean;
      json: boolean;
    }
  | {
      kind: "agent_launch";
      agent: AgentKind;
      prompt?: string;
      promptFile?: string;
      workspace?: string;
      model?: string;
      effort?: string;
      planMode: boolean;
      label?: string;
      fromAgentId?: string;
      noHeader: boolean;
      focus: boolean;
      json: boolean;
    }
  | {
      kind: "agent_list";
      workspace?: string;
      all: boolean;
      json: boolean;
    }
  | {
      kind: "agent_send";
      targetId: string;
      message?: string;
      stdin: boolean;
      fromAgentId?: string;
      noHeader: boolean;
      raw: boolean;
      now: boolean;
      enter: boolean;
      json: boolean;
    }
  | {
      kind: "agent_reply";
      message?: string;
      stdin: boolean;
      fromAgentId?: string;
      noHeader: boolean;
      now: boolean;
      json: boolean;
    }
  | {
      kind: "agent_read";
      targetId: string;
      lines: number;
      raw: boolean;
      json: boolean;
    }
  | {
      kind: "agent_wait";
      targetId: string;
      timeoutSec: number;
      waitFor: WaitTarget;
      json: boolean;
    }
  | {
      kind: "agent_inbox";
      targetId?: string;
      limit?: number;
      pendingOnly: boolean;
      json: boolean;
    }
  | { kind: "agent_whoami"; json: boolean };

export class ArgParseError extends Error {
  readonly json: boolean;
  constructor(message: string, json = false) {
    super(message);
    this.name = "ArgParseError";
    this.json = json;
  }
}

interface FlagSpec {
  type: "boolean" | "string";
  short?: string;
}

interface ParseFlagsOptions {
  /** Treat dash-prefixed multi-word / markdown-rule tokens (e.g. `"- item"`, `"---"`) as positionals. */
  allowDashLikeText?: boolean;
  /** Append a hint about `--` / `--stdin` when an unknown option error is thrown. */
  messageHint?: boolean;
}

function isDashLikeMessageText(tok: string): boolean {
  return /\s/.test(tok) || /^-{3,}/.test(tok);
}

function isOptionDelimiterOrFlag(
  tok: string,
  spec: Record<string, FlagSpec>,
  shortToLong: Map<string, string>,
): boolean {
  if (tok === "--" || tok === "--help" || tok === "-h" || tok === "--skill") {
    return true;
  }
  if (tok.startsWith("--")) {
    const eq = tok.indexOf("=");
    const name = eq >= 0 ? tok.slice(2, eq) : tok.slice(2);
    return name in spec;
  }
  if (tok.startsWith("-") && tok.length > 1) {
    return shortToLong.has(tok.slice(1));
  }
  return false;
}

function parseFlags(
  tokens: string[],
  spec: Record<string, FlagSpec>,
  jsonHint: boolean,
  options: ParseFlagsOptions = {},
): { flags: Record<string, string | boolean>; positionals: string[] } {
  const shortToLong = new Map<string, string>();
  for (const [longName, def] of Object.entries(spec)) {
    if (def.short) shortToLong.set(def.short, longName);
  }

  const flags: Record<string, string | boolean> = {};
  const positionals: string[] = [];
  let afterDoubleDash = false;
  const hintSuffix = options.messageHint
    ? " (if your message starts with '-', place '--' before it or pass --stdin)"
    : "";

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (afterDoubleDash) {
      positionals.push(tok);
      continue;
    }
    if (tok === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (tok === "-" || !tok.startsWith("-")) {
      positionals.push(tok);
      continue;
    }
    if (options.allowDashLikeText && isDashLikeMessageText(tok)) {
      positionals.push(tok);
      continue;
    }

    let flagName: string;
    let inlineValue: string | undefined;

    if (tok.startsWith("--")) {
      const eq = tok.indexOf("=");
      if (eq >= 0) {
        flagName = tok.slice(2, eq);
        inlineValue = tok.slice(eq + 1);
      } else {
        flagName = tok.slice(2);
      }
    } else {
      const short = tok.slice(1);
      const mapped = shortToLong.get(short);
      if (!mapped) {
        throw new ArgParseError(`Unknown option: ${tok}${hintSuffix}`, jsonHint);
      }
      flagName = mapped;
    }

    const def = spec[flagName];
    if (!def) {
      throw new ArgParseError(`Unknown option: --${flagName}${hintSuffix}`, jsonHint);
    }

    if (def.type === "boolean") {
      if (inlineValue !== undefined) {
        if (inlineValue === "true" || inlineValue === "1") flags[flagName] = true;
        else if (inlineValue === "false" || inlineValue === "0") flags[flagName] = false;
        else throw new ArgParseError(`Invalid boolean value for --${flagName}: ${inlineValue}`, jsonHint);
      } else {
        flags[flagName] = true;
      }
    } else {
      if (inlineValue !== undefined) {
        flags[flagName] = inlineValue;
      } else {
        const next = tokens[++i];
        if (next === undefined || isOptionDelimiterOrFlag(next, spec, shortToLong)) {
          throw new ArgParseError(`Missing value for --${flagName}`, jsonHint);
        }
        flags[flagName] = next;
      }
    }
  }

  return { flags, positionals };
}

function normalizeWaitFor(value: string, json: boolean): WaitTarget {
  const normalized = value.trim().toLowerCase().replace(/-/g, "_");
  if (
    normalized === "any" ||
    normalized === "idle" ||
    normalized === "needs_input" ||
    normalized === "exit" ||
    normalized === "message"
  ) {
    return normalized;
  }
  throw new ArgParseError(
    `Invalid --for value '${value}'. Expected one of: any, idle, needs-input, exit, message`,
    json,
  );
}

export function parseArgs(argv: string[]): ParsedCommand {
  const ddIdx = argv.indexOf("--");
  const optionTokens = ddIdx >= 0 ? argv.slice(0, ddIdx) : argv;
  const jsonHint = optionTokens.includes("--json");

  if (argv.length === 0) {
    return { kind: "help", json: false };
  }

  const first = argv[0]!;
  if (first === "--skill" || first === "manual") {
    return { kind: "skill", json: jsonHint };
  }
  if (first === "--help" || first === "-h" || first === "help") {
    return { kind: "help", json: jsonHint };
  }

  // Handle `tempest <noun> --help` / `tempest <noun> <verb> --help`
  // Only scan tokens before `--` so `tempest agent send id -- --help` sends `--help`.
  if (optionTokens.includes("--help") || optionTokens.includes("-h")) {
    return { kind: "help", json: jsonHint };
  }
  if (optionTokens.includes("--skill")) {
    return { kind: "skill", json: jsonHint };
  }

  const noun = first === "repos" ? "repo" : first === "ws" || first === "workspaces" ? "workspace" : first === "agents" ? "agent" : first;
  const verb = argv[1];
  const rest = argv.slice(2);

  if (noun === "repo") {
    if (verb === "list" || verb === "ls") {
      const { flags, positionals } = parseFlags(rest, { json: { type: "boolean" } }, jsonHint);
      if (positionals.length > 0) {
        throw new ArgParseError(`Unexpected arguments: ${positionals.join(" ")}`, Boolean(flags.json));
      }
      return { kind: "repo_list", json: Boolean(flags.json) };
    }
    throw new ArgParseError(`Unknown repo command '${verb ?? ""}'. Expected: list`, jsonHint);
  }

  if (noun === "workspace") {
    if (verb === "list" || verb === "ls") {
      const { flags, positionals } = parseFlags(
        rest,
        {
          repo: { type: "string", short: "r" },
          json: { type: "boolean" },
        },
        jsonHint,
      );
      if (positionals.length > 0) {
        throw new ArgParseError(`Unexpected arguments: ${positionals.join(" ")}`, Boolean(flags.json));
      }
      return {
        kind: "workspace_list",
        repo: flags.repo as string | undefined,
        json: Boolean(flags.json),
      };
    }

    if (verb === "create") {
      const { flags, positionals } = parseFlags(
        rest,
        {
          repo: { type: "string", short: "r" },
          branch: { type: "string", short: "b" },
          "use-existing-branch": { type: "boolean" },
          agent: { type: "string", short: "a" },
          prompt: { type: "string", short: "p" },
          "prompt-file": { type: "string" },
          model: { type: "string", short: "m" },
          effort: { type: "string", short: "e" },
          "plan-mode": { type: "boolean" },
          label: { type: "string" },
          from: { type: "string" },
          "no-header": { type: "boolean" },
          focus: { type: "boolean" },
          json: { type: "boolean" },
        },
        jsonHint,
      );
      const json = Boolean(flags.json);
      const name = positionals[0];
      if (!name) {
        throw new ArgParseError("Usage: tempest workspace create <name> [options]", json);
      }
      if (positionals.length > 1) {
        throw new ArgParseError(`Unexpected arguments: ${positionals.slice(1).join(" ")}`, json);
      }
      const agentRaw = flags.agent as string | undefined;
      if (agentRaw !== undefined && !isAgentKind(agentRaw)) {
        throw new ArgParseError(
          `Unsupported agent '${agentRaw}'. Expected one of: claude, codex, pi, antigravity`,
          json,
        );
      }
      if (flags.prompt !== undefined && flags["prompt-file"] !== undefined) {
        throw new ArgParseError(
          "Provide either --prompt or --prompt-file (not both)",
          json,
        );
      }
      return {
        kind: "workspace_create",
        name,
        repo: flags.repo as string | undefined,
        branch: flags.branch as string | undefined,
        useExistingBranch: Boolean(flags["use-existing-branch"]),
        agent: agentRaw as AgentKind | undefined,
        prompt: flags.prompt as string | undefined,
        promptFile: flags["prompt-file"] as string | undefined,
        model: flags.model as string | undefined,
        effort: flags.effort as string | undefined,
        planMode: Boolean(flags["plan-mode"]),
        label: flags.label as string | undefined,
        fromAgentId: flags.from as string | undefined,
        noHeader: Boolean(flags["no-header"]),
        focus: Boolean(flags.focus),
        json,
      };
    }

    throw new ArgParseError(
      `Unknown workspace command '${verb ?? ""}'. Expected: list, create`,
      jsonHint,
    );
  }

  if (noun === "agent") {
    if (verb === "list" || verb === "ls") {
      const { flags, positionals } = parseFlags(
        rest,
        {
          workspace: { type: "string", short: "w" },
          all: { type: "boolean", short: "a" },
          json: { type: "boolean" },
        },
        jsonHint,
      );
      if (positionals.length > 0) {
        throw new ArgParseError(`Unexpected arguments: ${positionals.join(" ")}`, Boolean(flags.json));
      }
      return {
        kind: "agent_list",
        workspace: flags.workspace as string | undefined,
        all: Boolean(flags.all),
        json: Boolean(flags.json),
      };
    }

    if (verb === "whoami") {
      const { flags, positionals } = parseFlags(rest, { json: { type: "boolean" } }, jsonHint);
      if (positionals.length > 0) {
        throw new ArgParseError(`Unexpected arguments: ${positionals.join(" ")}`, Boolean(flags.json));
      }
      return { kind: "agent_whoami", json: Boolean(flags.json) };
    }

    if (verb === "launch") {
      const { flags, positionals } = parseFlags(
        rest,
        {
          prompt: { type: "string", short: "p" },
          "prompt-file": { type: "string" },
          workspace: { type: "string", short: "w" },
          model: { type: "string", short: "m" },
          effort: { type: "string", short: "e" },
          "plan-mode": { type: "boolean" },
          label: { type: "string" },
          from: { type: "string" },
          "no-header": { type: "boolean" },
          focus: { type: "boolean" },
          json: { type: "boolean" },
        },
        jsonHint,
        { allowDashLikeText: true, messageHint: true },
      );
      const json = Boolean(flags.json);
      const agentRaw = positionals[0];
      if (!agentRaw) {
        throw new ArgParseError(
          "Usage: tempest agent launch <claude|codex|pi|antigravity> [prompt] [options]",
          json,
        );
      }
      if (!isAgentKind(agentRaw)) {
        throw new ArgParseError(
          `Unsupported agent '${agentRaw}'. Expected one of: claude, codex, pi, antigravity`,
          json,
        );
      }

      const posPromptParts = positionals.slice(1);
      let prompt = flags.prompt as string | undefined;
      let promptFile = flags["prompt-file"] as string | undefined;
      if (prompt !== undefined && promptFile !== undefined) {
        throw new ArgParseError(
          "Provide the prompt either positionally, via --prompt, or via --prompt-file (not multiple)",
          json,
        );
      }
      if (posPromptParts.length > 0) {
        if (prompt !== undefined || promptFile !== undefined) {
          throw new ArgParseError(
            "Provide the prompt either positionally, via --prompt, or via --prompt-file (not multiple)",
            json,
          );
        }
        if (posPromptParts.length === 1 && posPromptParts[0] === "-") {
          promptFile = "-";
        } else {
          prompt = posPromptParts.join(" ");
        }
      }

      return {
        kind: "agent_launch",
        agent: agentRaw,
        prompt,
        promptFile,
        workspace: flags.workspace as string | undefined,
        model: flags.model as string | undefined,
        effort: flags.effort as string | undefined,
        planMode: Boolean(flags["plan-mode"]),
        label: flags.label as string | undefined,
        fromAgentId: flags.from as string | undefined,
        noHeader: Boolean(flags["no-header"]),
        focus: Boolean(flags.focus),
        json,
      };
    }

    if (verb === "send") {
      const { flags, positionals } = parseFlags(
        rest,
        {
          from: { type: "string" },
          "no-header": { type: "boolean" },
          raw: { type: "boolean" },
          now: { type: "boolean" },
          "no-enter": { type: "boolean" },
          stdin: { type: "boolean" },
          json: { type: "boolean" },
        },
        jsonHint,
        { allowDashLikeText: true, messageHint: true },
      );
      const json = Boolean(flags.json);
      const targetId = positionals[0];
      if (!targetId) {
        throw new ArgParseError("Usage: tempest agent send <id> [message] [options]", json);
      }
      const msgParts = positionals.slice(1);
      let stdin = Boolean(flags.stdin);
      let message: string | undefined;
      if (msgParts.length === 1 && msgParts[0] === "-") {
        stdin = true;
      } else if (msgParts.length > 0) {
        if (stdin) {
          throw new ArgParseError(
            "Provide the message either positionally or via --stdin (not both)",
            json,
          );
        }
        message = msgParts.join(" ");
      }
      if (!stdin && message === undefined) {
        throw new ArgParseError(
          "Provide a message argument or pass --stdin (or `-`)",
          json,
        );
      }

      return {
        kind: "agent_send",
        targetId,
        message,
        stdin,
        fromAgentId: flags.from as string | undefined,
        noHeader: Boolean(flags["no-header"]),
        raw: Boolean(flags.raw),
        now: Boolean(flags.now),
        enter: !Boolean(flags["no-enter"]),
        json,
      };
    }

    if (verb === "reply") {
      const { flags, positionals } = parseFlags(
        rest,
        {
          from: { type: "string" },
          "no-header": { type: "boolean" },
          now: { type: "boolean" },
          stdin: { type: "boolean" },
          json: { type: "boolean" },
        },
        jsonHint,
        { allowDashLikeText: true, messageHint: true },
      );
      const json = Boolean(flags.json);
      let stdin = Boolean(flags.stdin);
      let message: string | undefined;
      if (positionals.length === 1 && positionals[0] === "-") {
        stdin = true;
      } else if (positionals.length > 0) {
        if (stdin) {
          throw new ArgParseError(
            "Provide the message either positionally or via --stdin (not both)",
            json,
          );
        }
        message = positionals.join(" ");
      }
      if (!stdin && message === undefined) {
        throw new ArgParseError(
          "Usage: tempest agent reply <message> (or pass --stdin / `-`)",
          json,
        );
      }

      return {
        kind: "agent_reply",
        message,
        stdin,
        fromAgentId: flags.from as string | undefined,
        noHeader: Boolean(flags["no-header"]),
        now: Boolean(flags.now),
        json,
      };
    }

    if (verb === "read") {
      const { flags, positionals } = parseFlags(
        rest,
        {
          lines: { type: "string", short: "n" },
          raw: { type: "boolean" },
          json: { type: "boolean" },
        },
        jsonHint,
      );
      const json = Boolean(flags.json);
      const targetId = positionals[0];
      if (!targetId) {
        throw new ArgParseError("Usage: tempest agent read <id> [--lines <N>] [--raw] [--json]", json);
      }
      if (positionals.length > 1) {
        throw new ArgParseError(`Unexpected arguments: ${positionals.slice(1).join(" ")}`, json);
      }
      const linesRaw = flags.lines as string | undefined;
      const lines = linesRaw !== undefined ? Number(linesRaw) : 100;
      if (!Number.isInteger(lines) || lines < 1) {
        throw new ArgParseError(`Invalid --lines value '${linesRaw}': expected positive integer`, json);
      }
      return {
        kind: "agent_read",
        targetId,
        lines,
        raw: Boolean(flags.raw),
        json,
      };
    }

    if (verb === "wait") {
      const { flags, positionals } = parseFlags(
        rest,
        {
          timeout: { type: "string", short: "t" },
          for: { type: "string" },
          json: { type: "boolean" },
        },
        jsonHint,
      );
      const json = Boolean(flags.json);
      const targetId = positionals[0];
      if (!targetId) {
        throw new ArgParseError(
          "Usage: tempest agent wait <id> [--timeout <sec>] [--for <any|idle|needs-input|exit>] [--json]",
          json,
        );
      }
      if (positionals.length > 1) {
        throw new ArgParseError(`Unexpected arguments: ${positionals.slice(1).join(" ")}`, json);
      }
      const timeoutRaw = flags.timeout as string | undefined;
      const timeoutSec = timeoutRaw !== undefined ? Number(timeoutRaw) : 300;
      if (!Number.isFinite(timeoutSec) || timeoutSec < 0) {
        throw new ArgParseError(
          `Invalid --timeout value '${timeoutRaw}': expected non-negative number of seconds`,
          json,
        );
      }
      const waitFor = flags.for !== undefined ? normalizeWaitFor(flags.for as string, json) : "any";
      return {
        kind: "agent_wait",
        targetId,
        timeoutSec,
        waitFor,
        json,
      };
    }

    if (verb === "inbox" || verb === "messages") {
      const { flags, positionals } = parseFlags(
        rest,
        {
          limit: { type: "string", short: "n" },
          pending: { type: "boolean" },
          json: { type: "boolean" },
        },
        jsonHint,
      );
      const json = Boolean(flags.json);
      if (positionals.length > 1) {
        throw new ArgParseError(`Unexpected arguments: ${positionals.slice(1).join(" ")}`, json);
      }
      const limitRaw = flags.limit as string | undefined;
      let limit: number | undefined;
      if (limitRaw !== undefined) {
        limit = Number(limitRaw);
        if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
          throw new ArgParseError(
            `Invalid --limit value '${limitRaw}': expected integer between 1 and 100`,
            json,
          );
        }
      }
      return {
        kind: "agent_inbox",
        targetId: positionals[0],
        limit,
        pendingOnly: Boolean(flags.pending),
        json,
      };
    }

    throw new ArgParseError(
      `Unknown agent command '${verb ?? ""}'. Expected: launch, list, send, reply, read, wait, inbox, whoami`,
      jsonHint,
    );
  }

  throw new ArgParseError(
    `Unknown command '${first}'. Run 'tempest --help' or 'tempest --skill'.`,
    jsonHint,
  );
}

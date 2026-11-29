import type { ControlService } from "../control/control-service";
import {
  ControlError,
  ControlExitCode,
  isAgentKind,
  type AgentKind,
  type WaitAgentResult,
  type WaitTarget,
} from "../control/types";

export const AGENT_CONTROL_MCP_INSTRUCTIONS = `
Agent control & multi-agent coordination (works inside sandboxed shells without needing shell permissions):
- Whenever the user asks to spawn or open a new session/tab, start work in a sibling workspace/worktree, or delegate to another coding agent (Claude, Codex, Pi, or Antigravity), prefer launch_agent or create_workspace over in-process subagents so the session is visible and interactive inside Tempest. Keep built-in subagents for quick internal read-only exploration.
- launch_agent defaults to your current workspace and attaches your agent ID automatically so the spawned agent can reply back.
- Use reply_to_agent to send results or clarifying questions back to the agent that launched or last messaged you.
- Use send_agent_message to message any running coding-agent tab by ID (always respects safe queueing when the target is working, at a permission prompt, or while the user is actively typing).
- Use wait_for_agent to wait until a target agent finishes its turn (idle), requests approval (needs_input), sends you a reply (message), or exits (exited). Use wait_for="message" to block for a reply from Pi or hookless agents.
- Use read_agent_output to inspect the last N lines of a coding-agent tab's rendered terminal output.
- Use get_agent_messages to read verbatim incoming agent messages from your own inbox (or another coding agent's inbox) — including queued messages or replies that may have been interrupted or scrolled past in the terminal.
- Use list_agents, agent_whoami, list_repos, list_workspaces, and create_workspace to discover or create workspaces and sibling agents.`;

const AGENT_ENUM = ["claude", "codex", "pi", "antigravity"];

export const AGENT_CONTROL_MCP_TOOLS = [
  {
    name: "list_repos",
    description: "List all source repositories configured in Tempest.",
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "list_workspaces",
    description: "List Tempest workspaces, optionally filtered by repository ID or name.",
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: "object",
      properties: {
        repo: {
          type: "string",
          description: "Optional repository ID, name, or path to filter by.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "create_workspace",
    description:
      "Create a new Tempest workspace (git worktree or jj workspace) and optionally launch a coding agent inside it.",
    inputSchema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "Name for the new workspace.",
        },
        repo: {
          type: "string",
          description: "Optional repository ID, name, or path. Defaults to your current workspace's repository.",
        },
        branch: {
          type: "string",
          description: "Optional base or existing branch name.",
        },
        use_existing_branch: {
          type: "boolean",
          description: "When true, check out the existing branch instead of creating a new one.",
        },
        agent: {
          type: "string",
          enum: AGENT_ENUM,
          description: "Optional coding agent to launch immediately in the new workspace.",
        },
        prompt: {
          type: "string",
          description: "Optional initial prompt for the launched agent (requires agent).",
        },
        model: {
          type: "string",
          description: "Optional model name passed to the launched agent CLI.",
        },
        effort: {
          type: "string",
          description: "Optional reasoning/thinking effort level for the launched agent.",
        },
        plan_mode: {
          type: "boolean",
          description: "Launch Claude in plan mode (claude only).",
        },
        label: {
          type: "string",
          description: "Optional tab label for the launched agent.",
        },
        focus: {
          type: "boolean",
          description: "When true, switch Tempest's UI focus to the new workspace/tab. Defaults to false (background).",
        },
        no_header: {
          type: "boolean",
          description: "Suppress the automatic [Tempest message from ...] sender header on the initial prompt.",
        },
      },
      required: ["name"],
      additionalProperties: false,
    },
  },
  {
    name: "launch_agent",
    description:
      "Launch a coding agent (claude, codex, pi, or antigravity) in a new visible Tempest tab with full Tempest hooks, MCP tools, and keychain env vars. Defaults to your current workspace and attaches your agent ID so the launched agent can reply via reply_to_agent.",
    inputSchema: {
      type: "object",
      properties: {
        agent: {
          type: "string",
          enum: AGENT_ENUM,
          description: "Coding agent to launch.",
        },
        prompt: {
          type: "string",
          description: "Optional initial prompt to send to the agent on startup.",
        },
        workspace: {
          type: "string",
          description: "Optional target workspace ID, name, repo/name, or path. Defaults to your current workspace.",
        },
        model: {
          type: "string",
          description: "Optional model flag passed to the agent CLI.",
        },
        effort: {
          type: "string",
          description: "Optional reasoning/thinking effort level.",
        },
        plan_mode: {
          type: "boolean",
          description: "Start Claude in plan mode (claude only).",
        },
        label: {
          type: "string",
          description: "Optional tab label.",
        },
        focus: {
          type: "boolean",
          description: "When true, focus the newly opened tab. Defaults to false (background tab).",
        },
        no_header: {
          type: "boolean",
          description: "Suppress the automatic [Tempest message from ...] sender header on the initial prompt.",
        },
      },
      required: ["agent"],
      additionalProperties: false,
    },
  },
  {
    name: "list_agents",
    description:
      "List coding-agent tabs in Tempest with live running state, activityState, activityCapabilities, parentAgentId, and lastSenderAgentId. Defaults to your current workspace unless all=true.",
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: "object",
      properties: {
        workspace: {
          type: "string",
          description: "Optional workspace ID, name, or path to filter by.",
        },
        all: {
          type: "boolean",
          description: "When true, list agent tabs across all workspaces.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "send_agent_message",
    description:
      "Send a message to a running coding-agent tab by ID. Automatically wakes the target if it is waiting on you via wait_for_agent, or queues cleanly until idle and quiet if the target is currently working, at a permission prompt (needs_input), or the user is actively typing in its terminal. Plain shell and editor tabs are refused.",
    inputSchema: {
      type: "object",
      properties: {
        target_id: {
          type: "string",
          description: "Target coding-agent ID.",
        },
        message: {
          type: "string",
          description: "Message text to deliver.",
        },
        no_header: {
          type: "boolean",
          description: "Suppress the [Tempest message from ...] sender header.",
        },
        enter: {
          type: "boolean",
          description: "Whether to press Enter after writing the message. Defaults to true.",
        },
      },
      required: ["target_id", "message"],
      additionalProperties: false,
    },
  },
  {
    name: "reply_to_agent",
    description:
      "Reply directly to the coding agent that launched you or last sent you a message (lastSenderAgentId ?? parentAgentId). Preferred way for spawned workers to return results or ask clarifying questions — works inside sandboxed sessions without shell permissions.",
    inputSchema: {
      type: "object",
      properties: {
        message: {
          type: "string",
          description: "Reply message text.",
        },
        no_header: {
          type: "boolean",
          description: "Suppress the [Tempest message from ...] sender header.",
        },
      },
      required: ["message"],
      additionalProperties: false,
    },
  },
  {
    name: "read_agent_output",
    description:
      "Read the last N lines of rendered terminal output from a coding-agent tab (plain shell and editor tabs are refused).",
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: "object",
      properties: {
        target_id: {
          type: "string",
          description: "Target coding-agent ID.",
        },
        lines: {
          type: "integer",
          minimum: 1,
          maximum: 10000,
          description: "Number of trailing lines to return (default 100, range 1-10000).",
        },
        raw: {
          type: "boolean",
          description: "When true, preserve raw ANSI escape sequences.",
        },
      },
      required: ["target_id"],
      additionalProperties: false,
    },
  },
  {
    name: "wait_for_agent",
    description:
      "Wait until a coding-agent tab finishes its turn (status='idle'), requests approval (status='needs_input'), sends you a reply (status='message'), exits (status='exited'), or times out (status='timeout'). Reports status='unsupported' honestly for agents without required activity hooks (use wait_for='message' or 'exit' for Pi or hookless agents).",
    inputSchema: {
      type: "object",
      properties: {
        target_id: {
          type: "string",
          description: "Target coding-agent ID to wait on.",
        },
        wait_for: {
          type: "string",
          enum: ["any", "idle", "needs_input", "exit", "message"],
          description: "Target state to wait for (default 'any'). Use 'message' to wait for a reply from Pi or hookless agents.",
        },
        timeout_seconds: {
          type: "number",
          minimum: 1,
          maximum: 300,
          description: "Maximum seconds to wait before returning status='timeout' (default 120, max 300).",
        },
      },
      required: ["target_id"],
      additionalProperties: false,
    },
  },
  {
    name: "get_agent_messages",
    description:
      "Read verbatim incoming messages from an agent's Tempest inbox (defaults to your own inbox when target_id is omitted), including queued, held, and previously delivered messages. Useful if a reply was deferred while the user was typing or lost/truncated in terminal paste.",
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: "object",
      properties: {
        target_id: {
          type: "string",
          description: "Optional coding-agent ID. Defaults to your own agent ID when omitted.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          description: "Maximum number of most-recent messages to return (default 50, range 1-100).",
        },
        pending_only: {
          type: "boolean",
          description: "When true, return only messages not yet delivered (queued or held).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "agent_whoami",
    description:
      "Return your own Tempest agent ID, kind, workspace, parentAgentId, lastSenderAgentId, and activity capabilities.",
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
] as const;

export type AgentControlMcpToolName = (typeof AGENT_CONTROL_MCP_TOOLS)[number]["name"];

export const AGENT_CONTROL_MCP_TOOL_NAMES: readonly AgentControlMcpToolName[] =
  AGENT_CONTROL_MCP_TOOLS.map((t) => t.name);

const AGENT_CONTROL_TOOL_NAME_SET = new Set<string>(AGENT_CONTROL_MCP_TOOL_NAMES);

export function isAgentControlMcpToolName(name: string | undefined): name is AgentControlMcpToolName {
  return typeof name === "string" && AGENT_CONTROL_TOOL_NAME_SET.has(name);
}

export interface McpAgentControlContext {
  workspacePath?: string;
  agentId?: string;
  signal?: AbortSignal;
}

const DEFAULT_WAIT_TIMEOUT_SEC = 120;
const MAX_WAIT_TIMEOUT_SEC = 300;
const INTERNAL_WAIT_SLICE_MS = 8_000;

function expectOptionalString(rawArgs: Record<string, unknown>, key: string): string | undefined {
  const value = rawArgs[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new ControlError(400, "invalid_request", `Argument '${key}' must be a string`);
  }
  return value;
}

function expectOptionalBoolean(rawArgs: Record<string, unknown>, key: string): boolean | undefined {
  const value = rawArgs[key];
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    throw new ControlError(400, "invalid_request", `Argument '${key}' must be a boolean`);
  }
  return value;
}

function expectOptionalNumber(rawArgs: Record<string, unknown>, key: string): number | undefined {
  const value = rawArgs[key];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new ControlError(400, "invalid_request", `Argument '${key}' must be a finite number`);
  }
  return value;
}

function expectOptionalInteger(rawArgs: Record<string, unknown>, key: string): number | undefined {
  const value = expectOptionalNumber(rawArgs, key);
  if (value !== undefined && !Number.isInteger(value)) {
    throw new ControlError(400, "invalid_request", `Argument '${key}' must be an integer`);
  }
  return value;
}

function normalizeWaitTarget(value: string | undefined): WaitTarget | undefined {
  if (value === undefined) return undefined;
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
  throw new ControlError(
    400,
    "invalid_request",
    `Invalid wait_for '${value}'. Expected one of: any, idle, needs_input, exit, message`,
  );
}

function resolveEffectiveWorkspacePath(
  controlService: ControlService,
  ctx: McpAgentControlContext,
): string | undefined {
  if (ctx.workspacePath) return ctx.workspacePath;
  if (ctx.agentId) {
    return controlService.whoami({ callerAgentId: ctx.agentId }).workspacePath;
  }
  return undefined;
}

function toolJsonSuccess(payload: unknown): { content: Array<{ type: "text"; text: string }> } {
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
  };
}

function toolJsonError(err: unknown): {
  content: Array<{ type: "text"; text: string }>;
  isError: true;
} {
  if (err instanceof ControlError) {
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            { ok: false, code: err.code, error: err.message, exitCode: err.exitCode },
            null,
            2,
          ),
        },
      ],
      isError: true,
    };
  }
  const message = err instanceof Error ? err.message : String(err);
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(
          { ok: false, code: "internal_error", error: message, exitCode: ControlExitCode.Error },
          null,
          2,
        ),
      },
    ],
    isError: true,
  };
}

export async function callAgentControlMcpTool(
  controlService: ControlService,
  toolName: AgentControlMcpToolName,
  rawArgs: Record<string, unknown>,
  ctx: McpAgentControlContext,
): Promise<{ content: Array<{ type: "text"; text: string }>; isError?: true }> {
  try {
    const workspacePath = resolveEffectiveWorkspacePath(controlService, ctx);

    switch (toolName) {
      case "list_repos": {
        return toolJsonSuccess({ repos: controlService.listRepos() });
      }

      case "list_workspaces": {
        const repo = expectOptionalString(rawArgs, "repo");
        return toolJsonSuccess({ workspaces: controlService.listWorkspaces(repo) });
      }

      case "create_workspace": {
        const name = expectOptionalString(rawArgs, "name") ?? "";
        const agentRaw = expectOptionalString(rawArgs, "agent");
        if (agentRaw !== undefined && !isAgentKind(agentRaw)) {
          throw new ControlError(
            400,
            "invalid_agent",
            `Unsupported agent '${agentRaw}'. Expected one of: claude, codex, pi, antigravity`,
          );
        }
        const res = await controlService.createWorkspace({
          name,
          repo: expectOptionalString(rawArgs, "repo"),
          callerWorkspace: workspacePath,
          cwdFallback: workspacePath,
          branch: expectOptionalString(rawArgs, "branch"),
          useExistingBranch: expectOptionalBoolean(rawArgs, "use_existing_branch"),
          agent: agentRaw as AgentKind | undefined,
          prompt: expectOptionalString(rawArgs, "prompt"),
          model: expectOptionalString(rawArgs, "model"),
          effort: expectOptionalString(rawArgs, "effort"),
          planMode: expectOptionalBoolean(rawArgs, "plan_mode"),
          label: expectOptionalString(rawArgs, "label"),
          focus: expectOptionalBoolean(rawArgs, "focus"),
          fromAgentId: ctx.agentId,
          noHeader: expectOptionalBoolean(rawArgs, "no_header"),
        });
        return toolJsonSuccess(res);
      }

      case "launch_agent": {
        const agentRaw = expectOptionalString(rawArgs, "agent");
        if (!agentRaw || !isAgentKind(agentRaw)) {
          throw new ControlError(
            400,
            "invalid_agent",
            `Unsupported agent '${String(agentRaw ?? "")}'. Expected one of: claude, codex, pi, antigravity`,
          );
        }
        const agent = await controlService.launchAgent({
          agent: agentRaw,
          prompt: expectOptionalString(rawArgs, "prompt"),
          workspace: expectOptionalString(rawArgs, "workspace") ?? workspacePath,
          cwdFallback: workspacePath,
          model: expectOptionalString(rawArgs, "model"),
          effort: expectOptionalString(rawArgs, "effort"),
          planMode: expectOptionalBoolean(rawArgs, "plan_mode"),
          label: expectOptionalString(rawArgs, "label"),
          focus: expectOptionalBoolean(rawArgs, "focus"),
          fromAgentId: ctx.agentId,
          noHeader: expectOptionalBoolean(rawArgs, "no_header"),
        });
        return toolJsonSuccess({ agent });
      }

      case "list_agents": {
        const all = expectOptionalBoolean(rawArgs, "all") ?? false;
        const explicitWorkspace = expectOptionalString(rawArgs, "workspace");
        if (!all && !explicitWorkspace && !workspacePath) {
          throw new ControlError(
            400,
            "workspace_required",
            "Could not resolve current workspace (pass workspace or all=true)",
          );
        }
        const agents = controlService.listAgents({
          workspace: explicitWorkspace ?? (all ? undefined : workspacePath),
          cwdFallback: all ? undefined : workspacePath,
          all,
        });
        return toolJsonSuccess({ agents });
      }

      case "send_agent_message": {
        if (rawArgs.raw !== undefined || rawArgs.now !== undefined) {
          throw new ControlError(
            400,
            "unsupported_option",
            "raw and now overrides are not exposed over MCP; messages always use safe queueing and sanitization",
          );
        }
        const targetId = expectOptionalString(rawArgs, "target_id") ?? "";
        const message = expectOptionalString(rawArgs, "message");
        if (message === undefined) {
          throw new ControlError(400, "invalid_request", "message is required");
        }
        const res = await controlService.sendAgentMessage({
          targetId,
          message,
          fromAgentId: ctx.agentId,
          noHeader: expectOptionalBoolean(rawArgs, "no_header"),
          raw: false,
          now: false,
          enter: expectOptionalBoolean(rawArgs, "enter"),
        });
        return toolJsonSuccess(res);
      }

      case "reply_to_agent": {
        if (rawArgs.now !== undefined) {
          throw new ControlError(
            400,
            "unsupported_option",
            "now override is not exposed over MCP; replies always use safe queueing",
          );
        }
        const message = expectOptionalString(rawArgs, "message");
        if (message === undefined) {
          throw new ControlError(400, "invalid_request", "message is required");
        }
        if (!ctx.agentId) {
          throw new ControlError(
            400,
            "no_caller_context",
            "reply_to_agent requires a per-session agent ID (restart the agent tab so Tempest injects your session ID into its MCP URL)",
          );
        }
        const res = await controlService.replyToSender({
          callerAgentId: ctx.agentId,
          message,
          noHeader: expectOptionalBoolean(rawArgs, "no_header"),
          now: false,
        });
        return toolJsonSuccess(res);
      }

      case "read_agent_output": {
        const targetId = expectOptionalString(rawArgs, "target_id") ?? "";
        const lines = expectOptionalInteger(rawArgs, "lines");
        if (lines !== undefined && (lines < 1 || lines > 10_000)) {
          throw new ControlError(
            400,
            "invalid_request",
            "lines must be an integer between 1 and 10000",
          );
        }
        const res = await controlService.readAgentOutput({
          targetId,
          lines,
          raw: expectOptionalBoolean(rawArgs, "raw"),
        });
        return toolJsonSuccess(res);
      }

      case "wait_for_agent": {
        const targetId = expectOptionalString(rawArgs, "target_id") ?? "";
        const waitFor = normalizeWaitTarget(expectOptionalString(rawArgs, "wait_for")) ?? "any";
        const timeoutRaw = expectOptionalNumber(rawArgs, "timeout_seconds");
        if (timeoutRaw !== undefined && (timeoutRaw <= 0 || timeoutRaw > MAX_WAIT_TIMEOUT_SEC)) {
          throw new ControlError(
            400,
            "invalid_request",
            `timeout_seconds must be greater than 0 and at most ${MAX_WAIT_TIMEOUT_SEC}`,
          );
        }
        const timeoutSec = timeoutRaw ?? DEFAULT_WAIT_TIMEOUT_SEC;
        const deadline = Date.now() + Math.round(timeoutSec * 1000);
        let lastResult: WaitAgentResult;

        while (true) {
          const remaining = deadline - Date.now();
          const isFinalSlice = remaining <= INTERNAL_WAIT_SLICE_MS;
          const sliceMs = Math.max(100, Math.min(remaining, INTERNAL_WAIT_SLICE_MS));
          lastResult = await controlService.waitAgent({
            targetId,
            callerAgentId: ctx.agentId,
            waitFor,
            sliceMs,
            signal: ctx.signal,
            recordGraceWindow: !isFinalSlice,
          });
          if (lastResult.status !== "pending") {
            return toolJsonSuccess(lastResult);
          }
          if (ctx.signal?.aborted || Date.now() >= deadline) {
            return toolJsonSuccess({
              ...lastResult,
              status: "timeout",
              exitCode: ControlExitCode.Timeout,
            });
          }
        }
      }

      case "get_agent_messages": {
        const targetId = expectOptionalString(rawArgs, "target_id") ?? ctx.agentId;
        if (!targetId) {
          throw new ControlError(
            400,
            "no_caller_context",
            "get_agent_messages without target_id requires a per-session agent ID (pass target_id or restart the agent tab)",
          );
        }
        const limit = expectOptionalInteger(rawArgs, "limit");
        if (limit !== undefined && (limit < 1 || limit > 100)) {
          throw new ControlError(
            400,
            "invalid_request",
            "limit must be an integer between 1 and 100",
          );
        }
        const res = controlService.getAgentMessages({
          targetId,
          limit,
          pendingOnly: expectOptionalBoolean(rawArgs, "pending_only"),
        });
        return toolJsonSuccess(res);
      }

      case "agent_whoami": {
        const info = controlService.whoami({
          callerAgentId: ctx.agentId,
          callerWorkspace: workspacePath,
          cwdFallback: workspacePath,
        });
        return toolJsonSuccess(info);
      }
    }
  } catch (err) {
    return toolJsonError(err);
  }
}

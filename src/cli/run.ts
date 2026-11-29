import { readFileSync } from "node:fs";
import {
  ControlError,
  ControlExitCode,
  type ControlAgentInfo,
  type ControlRepoInfo,
  type ControlWorkspaceInfo,
  type CreateWorkspaceResult,
  type GetAgentMessagesResult,
  type LaunchAgentResult,
  type ReadAgentOutputResult,
  type SendAgentMessageResult,
  type WaitAgentResult,
  type WhoamiResult,
} from "../bun/control/types";
import { ArgParseError, parseArgs } from "./args";
import { ControlClient } from "./client";
import {
  formatAgentMessages,
  formatAgents,
  formatCreateWorkspace,
  formatLaunchAgent,
  formatReadOutput,
  formatRepos,
  formatSendResult,
  formatWaitResult,
  formatWhoami,
  formatWorkspaces,
} from "./format";
import { HELP_TEXT, SKILL_MANUAL } from "./manual";

export interface CliIO {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  readStdin: () => Promise<string>;
}

const defaultIO: CliIO = {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
  readStdin: async () => await Bun.stdin.text(),
};

// Kept under Bun.serve's 10s Unix-socket idle timeout; the CLI loops slices
// until the caller's overall --timeout elapses.
const WAIT_SLICE_MS = 8_000;

async function resolvePromptInput(
  prompt: string | undefined,
  promptFile: string | undefined,
  io: CliIO,
): Promise<string | undefined> {
  if (prompt !== undefined) return prompt;
  if (promptFile === undefined) return undefined;
  if (promptFile === "-") {
    return (await io.readStdin()).replace(/\r?\n$/, "");
  }
  return readFileSync(promptFile, "utf-8").replace(/\r?\n$/, "");
}

function writeOut(io: CliIO, text: string): void {
  if (!text) return;
  io.stdout(text.endsWith("\n") ? text : `${text}\n`);
}

function writeJson(io: CliIO, value: unknown): void {
  io.stdout(`${JSON.stringify(value, null, 2)}\n`);
}

import { runSessions } from "./sessions";

export async function runCli(
  argv: string[],
  options: {
    io?: CliIO;
    env?: Record<string, string | undefined>;
    cwd?: string;
    client?: ControlClient;
    /** Override max server wait slice (ms) for fast tests. */
    waitSliceMs?: number;
  } = {},
): Promise<number> {
  const io = options.io ?? defaultIO;
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const maxSliceMs = options.waitSliceMs ?? WAIT_SLICE_MS;

  let jsonMode = argv.includes("--json");

  // `tempest sessions` talks to tempest-ptyd directly, so it works while the
  // app is closed, which is exactly when it is needed.
  if (argv[0] === "sessions") {
    return runSessions(argv.slice(1), { io, env });
  }

  try {
    const cmd = parseArgs(argv);
    jsonMode = cmd.json;

    if (cmd.kind === "help") {
      writeOut(io, HELP_TEXT);
      return ControlExitCode.Idle;
    }

    if (cmd.kind === "skill") {
      if (cmd.json) {
        writeJson(io, { ok: true, manual: SKILL_MANUAL });
      } else {
        writeOut(io, SKILL_MANUAL);
      }
      return ControlExitCode.Idle;
    }

    const client = options.client ?? ControlClient.fromEnv(env, cwd);

    switch (cmd.kind) {
      case "repo_list": {
        const res = await client.request<{ ok: true; repos: ControlRepoInfo[] }>(
          "GET",
          "/v1/repos",
        );
        if (cmd.json) writeJson(io, { repos: res.repos });
        else writeOut(io, formatRepos(res.repos));
        return ControlExitCode.Idle;
      }

      case "workspace_list": {
        const qs = cmd.repo ? `?repo=${encodeURIComponent(cmd.repo)}` : "";
        const res = await client.request<{ ok: true; workspaces: ControlWorkspaceInfo[] }>(
          "GET",
          `/v1/workspaces${qs}`,
        );
        if (cmd.json) writeJson(io, { workspaces: res.workspaces });
        else writeOut(io, formatWorkspaces(res.workspaces));
        return ControlExitCode.Idle;
      }

      case "workspace_create": {
        const prompt = await resolvePromptInput(cmd.prompt, cmd.promptFile, io);
        const res = await client.request<{ ok: true } & CreateWorkspaceResult>(
          "POST",
          "/v1/workspaces",
          {
            name: cmd.name,
            repo: cmd.repo,
            branch: cmd.branch,
            useExistingBranch: cmd.useExistingBranch || undefined,
            agent: cmd.agent,
            prompt,
            model: cmd.model,
            effort: cmd.effort,
            planMode: cmd.planMode || undefined,
            label: cmd.label,
            fromAgentId: cmd.fromAgentId,
            noHeader: cmd.noHeader || undefined,
            focus: cmd.focus || undefined,
          },
        );
        const payload: CreateWorkspaceResult = {
          workspace: res.workspace,
          ...(res.prepareScriptError ? { prepareScriptError: res.prepareScriptError } : {}),
          ...(res.agent ? { agent: res.agent } : {}),
        };
        if (cmd.json) writeJson(io, payload);
        else writeOut(io, formatCreateWorkspace(payload));
        return ControlExitCode.Idle;
      }

      case "agent_list": {
        const params = new URLSearchParams();
        if (cmd.workspace) params.set("workspace", cmd.workspace);
        if (cmd.all) params.set("all", "1");
        const qs = params.toString() ? `?${params.toString()}` : "";
        const res = await client.request<{ ok: true; agents: ControlAgentInfo[] }>(
          "GET",
          `/v1/agents${qs}`,
        );
        if (cmd.json) writeJson(io, { agents: res.agents });
        else writeOut(io, formatAgents(res.agents));
        return ControlExitCode.Idle;
      }

      case "agent_whoami": {
        const res = await client.request<{ ok: true } & WhoamiResult>(
          "GET",
          "/v1/agents/whoami",
        );
        const { ok: _ok, ...info } = res;
        if (cmd.json) writeJson(io, info);
        else writeOut(io, formatWhoami(info));
        return ControlExitCode.Idle;
      }

      case "agent_launch": {
        const prompt = await resolvePromptInput(cmd.prompt, cmd.promptFile, io);
        const res = await client.request<{ ok: true; agent: LaunchAgentResult }>(
          "POST",
          "/v1/agents/launch",
          {
            agent: cmd.agent,
            prompt,
            workspace: cmd.workspace,
            model: cmd.model,
            effort: cmd.effort,
            planMode: cmd.planMode || undefined,
            label: cmd.label,
            fromAgentId: cmd.fromAgentId,
            noHeader: cmd.noHeader || undefined,
            focus: cmd.focus || undefined,
          },
        );
        if (cmd.json) writeJson(io, { agent: res.agent });
        else writeOut(io, formatLaunchAgent(res.agent));
        return ControlExitCode.Idle;
      }

      case "agent_send": {
        const message = cmd.stdin
          ? (await io.readStdin()).replace(/\r?\n$/, "")
          : (cmd.message ?? "");
        if (!cmd.raw && message.length === 0) {
          throw new ControlError(
            400,
            "invalid_request",
            "Message cannot be empty (pass --raw to send a bare Enter keypress)",
          );
        }
        const res = await client.request<{ ok: true } & SendAgentMessageResult>(
          "POST",
          `/v1/agents/${encodeURIComponent(cmd.targetId)}/send`,
          {
            message,
            fromAgentId: cmd.fromAgentId,
            noHeader: cmd.noHeader || undefined,
            raw: cmd.raw || undefined,
            now: cmd.now || undefined,
            enter: cmd.enter,
          },
        );
        const { ok: _ok, ...payload } = res;
        if (cmd.json) writeJson(io, payload);
        else writeOut(io, formatSendResult(payload));
        return ControlExitCode.Idle;
      }

      case "agent_reply": {
        const message = cmd.stdin
          ? (await io.readStdin()).replace(/\r?\n$/, "")
          : (cmd.message ?? "");
        if (message.length === 0) {
          throw new ControlError(400, "invalid_request", "Reply message cannot be empty");
        }
        const res = await client.request<{ ok: true } & SendAgentMessageResult>(
          "POST",
          "/v1/agents/reply",
          {
            message,
            fromAgentId: cmd.fromAgentId,
            noHeader: cmd.noHeader || undefined,
            now: cmd.now || undefined,
          },
        );
        const { ok: _ok, ...payload } = res;
        if (cmd.json) writeJson(io, payload);
        else writeOut(io, formatSendResult(payload));
        return ControlExitCode.Idle;
      }

      case "agent_read": {
        const params = new URLSearchParams({ lines: String(cmd.lines) });
        if (cmd.raw) params.set("raw", "1");
        const res = await client.request<{ ok: true } & ReadAgentOutputResult>(
          "GET",
          `/v1/agents/${encodeURIComponent(cmd.targetId)}/read?${params.toString()}`,
        );
        const { ok: _ok, ...payload } = res;
        if (cmd.json) writeJson(io, payload);
        else writeOut(io, formatReadOutput(payload));
        return ControlExitCode.Idle;
      }

      case "agent_inbox": {
        const params = new URLSearchParams();
        if (cmd.limit !== undefined) params.set("limit", String(cmd.limit));
        if (cmd.pendingOnly) params.set("pending", "1");
        const qs = params.toString() ? `?${params.toString()}` : "";
        const path = cmd.targetId
          ? `/v1/agents/${encodeURIComponent(cmd.targetId)}/messages${qs}`
          : `/v1/agents/inbox${qs}`;
        const res = await client.request<{ ok: true } & GetAgentMessagesResult>("GET", path);
        const { ok: _ok, ...payload } = res;
        if (cmd.json) writeJson(io, payload);
        else writeOut(io, formatAgentMessages(payload));
        return ControlExitCode.Idle;
      }

      case "agent_wait": {
        const deadline =
          cmd.timeoutSec === 0 ? Infinity : Date.now() + Math.round(cmd.timeoutSec * 1000);
        let lastResult: WaitAgentResult;

        while (true) {
          const remaining = deadline === Infinity ? maxSliceMs : deadline - Date.now();
          const sliceMs = Math.max(100, Math.min(remaining, maxSliceMs));

          const res = await client.request<{ ok: true } & WaitAgentResult>(
            "POST",
            `/v1/agents/${encodeURIComponent(cmd.targetId)}/wait`,
            {
              waitFor: cmd.waitFor,
              sliceMs,
            },
          );
          const { ok: _ok, ...waitRes } = res;
          lastResult = waitRes;

          if (waitRes.status !== "pending") {
            if (cmd.json) writeJson(io, waitRes);
            else writeOut(io, formatWaitResult(waitRes));
            return waitRes.exitCode;
          }

          if (Date.now() >= deadline) {
            const timeoutResult: WaitAgentResult = {
              ...lastResult,
              status: "timeout",
              exitCode: ControlExitCode.Timeout,
            };
            if (cmd.json) writeJson(io, timeoutResult);
            else writeOut(io, formatWaitResult(timeoutResult));
            return ControlExitCode.Timeout;
          }
        }
      }
    }
  } catch (err) {
    const code =
      err instanceof ControlError
        ? err.code
        : err instanceof ArgParseError
          ? "invalid_args"
          : "error";
    const message = err instanceof Error ? err.message : String(err);
    const exitCode = err instanceof ControlError ? err.exitCode : ControlExitCode.Error;

    if (jsonMode) {
      writeJson(io, { ok: false, code, error: message, exitCode });
    } else {
      io.stderr(`Error: ${message}\n`);
    }
    return exitCode;
  }
}

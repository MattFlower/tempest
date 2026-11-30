export const SKILL_MANUAL = `# Tempest CLI (\`tempest\`) — Agent Control Manual

\`tempest\` lets an agent (or script) running inside Tempest create workspaces,
launch other coding agents in new tabs, have two-way conversations with them,
wait for them to finish or ask a question, and read their output.

It talks to the local Tempest app over a private \`0600\` Unix domain socket
inside \`~/.config/tempest/run/\`. It does not require Tempest Remote to be
enabled, and it is never exposed to the network. Any same-user process with
access to the \`0600\` discovery file (including shell tabs) can invoke \`tempest\`,
while target-side agent operations (\`list\`, \`send\`, \`read\`, \`wait\`) are
restricted strictly to coding-agent tabs (\`claude\`, \`codex\`, \`pi\`,
\`antigravity\`) — targeting plain shell or editor tabs is refused with \`403\`.
Note: agent IDs are terminal IDs and are regenerated if Tempest restarts, so
agent IDs and parent/sender lineage do not survive an app restart.
In Claude, Codex, and Antigravity tabs, the same operations are also exposed
directly as MCP tools (\`launch_agent\`, \`reply_to_agent\`, \`send_agent_message\`,
\`wait_for_agent\`, \`read_agent_output\`, \`get_agent_messages\`, \`list_agents\`,
\`agent_whoami\`, \`list_repos\`, \`list_workspaces\`, \`create_workspace\`) which
work even inside sandboxed shells where Unix socket access is blocked.

## Caller Context (Zero-ID Defaults)

Inside every Tempest terminal, Tempest sets environment variables automatically:
- \`TEMPEST_WORKSPACE_PATH\` / \`TEMPEST_WORKSPACE_NAME\` / \`TEMPEST_REPO_ID\`
- \`TEMPEST_AGENT_ID\` / \`TEMPEST_AGENT_KIND\` (in agent tabs)
- \`TEMPEST_PARENT_AGENT_ID\` (when this agent was launched by another agent)
- \`TEMPEST_CONTROL_INFO\` (path to the local socket + per-launch auth file)

Because of these defaults, running \`tempest agent launch codex "review this"\`
targets your current workspace and attaches your agent ID automatically.

## Commands

### Repositories & Workspaces
- \`tempest repo list [--json]\`
- \`tempest workspace list [--repo <id|name>] [--json]\`
- \`tempest workspace create <name> [--repo <id|name>] [--branch <branch>] [--use-existing-branch] [--agent <claude|codex|pi|antigravity>] [--prompt <text>] [--model <model>] [--effort <level>] [--plan-mode] [--focus] [--json]\`
  - \`--repo\` defaults to your current workspace's repository (or the sole repo).
  - \`--plan-mode\` is Claude-only.

### Agents
- \`tempest agent launch <claude|codex|pi|antigravity> [prompt] [--prompt <text>] [--prompt-file <path|->] [--workspace <id|name|path>] [--model <model>] [--effort <level>] [--plan-mode] [--label <name>] [--from <id>] [--no-header] [--focus] [--json]\`
  - Launches the agent in a new tab using Tempest's normal per-invocation hooks, MCP config, and keychain env vars.
  - Runs in a background tab without stealing UI focus unless \`--focus\` is set.
  - \`--model\` and \`--effort\` map to each CLI's native flags (Claude \`--model/--effort\`, Codex \`--model/-c model_reasoning_effort\`, Pi \`--model/--thinking\`, Antigravity \`--model/--effort\`).
  - \`--plan-mode\` is Claude-only.
- \`tempest agent list [--workspace <id|name|path>] [--all] [--json]\`
  - Lists agent tabs with live \`running\`, \`activityState\`, \`activityCapabilities\`, \`parentAgentId\`, and \`lastSenderAgentId\`.
- \`tempest agent send <id> [message] [--from <id>] [--no-header] [--raw] [--now] [--no-enter] [--stdin] [--json]\`
  - Sends a message to a running agent.
  - Automatically prepends a sender header with your agent ID and workspace so the recipient knows who sent it and how to reply (suppress with \`--no-header\` or \`--raw\`).
  - Safe delivery:
    - If the target is \`idle\` and the user is not actively typing: delivered to its PTY immediately.
    - If the target is blocked in \`tempest agent wait\` on you: wakes its \`wait\` immediately with exit code \`5\` (\`message\`) instead of writing to a busy PTY.
    - If the target is \`working\`, \`needs_input\` (with idle hooks), or the user is actively typing / has an unsent draft in its terminal: queued and flushed cleanly once the agent is \`idle\` and the keyboard is quiet (never interrupts human typing or submits into a pending approval prompt). Pass \`--now\` to write immediately (e.g. answering a permission prompt with \`--raw --now "y"\`).
    - If your message starts with \`-\` (e.g. a flag-like string), place \`--\` before it or pipe via \`--stdin\`.
- \`tempest agent reply [message] [--no-header] [--now] [--stdin] [--json]\`
  - Replies to \`lastSenderAgentId ?? parentAgentId\` with your agent ID header attached.
- \`tempest agent inbox [id] [--limit <N>] [--pending] [--json]\` (alias: \`messages\`)
  - Reads verbatim incoming agent messages stored in your inbox (or another agent's inbox when \`id\` is given), including queued, held, and delivered messages.
- \`tempest agent read <id> [--lines <N>] [--raw] [--json]\`
  - Reads the last \`N\` lines (default \`100\`) of rendered terminal output (\`--raw\` keeps ANSI escapes).
- \`tempest agent wait <id> [--timeout <sec>] [--for <any|idle|needs-input|exit|message>] [--json]\`
  - Waits until the agent finishes its turn, needs input, sends you a message, or exits (default \`--for any\`, \`--timeout 300\`, \`0\` = no timeout). Use \`--for message\` or \`--for exit\` on Pi or hookless agents.
- \`tempest agent whoami [--json]\`
  - Prints your own \`agentId\`, \`kind\`, \`workspace\`, \`parentAgentId\`, and \`lastSenderAgentId\`.
- \`tempest --skill\` (alias: \`tempest manual\`)
  - Prints this manual.

## \`agent wait\` Exit Codes

| Exit Code | Status | Meaning |
| --- | --- | --- |
| \`0\` | \`idle\` | Agent finished its turn and is idle (or exited when \`--for exit\`). |
| \`1\` | \`error\` | Invalid arguments, agent not found, forbidden non-agent target, or server unreachable. |
| \`2\` | \`needs_input\` | Agent paused for user approval or input. |
| \`3\` | \`exited\` | Agent process exited while waiting for idle/needs_input. |
| \`4\` | \`unsupported\` | This agent cannot report the requested activity state (see table below). |
| \`5\` | \`message\` | The agent being waited on sent a reply/question back to you (body printed to stdout/JSON). |
| \`124\` | \`timeout\` | Timeout elapsed before a target state was reached. |

## Agent Activity Coverage (Honest Limits)

| Agent | Working / Idle | NeedsInput | Notes |
| --- | --- | --- | --- |
| \`claude\` | Yes | Yes | Full hook coverage. Supports \`--plan-mode\`. |
| \`codex\` | Yes* | Yes* | *Requires Codex hook trust probe; if the probe fails or \`codexArgs\` overrides hooks, \`wait\` exits \`4\` (\`unsupported\`). |
| \`antigravity\` | Yes* | **No** | No permission-prompt hook: pending approvals appear as \`working\`, and \`--for needs-input\` exits \`4\`. *Skipped if temp dir sorts before workspace path. |
| \`pi\` | **No** | **No** | Pi only reports \`session_start\` for resume. \`agent wait\` exits \`4\` (\`unsupported\`) except with \`--for exit\`; use \`agent read\` or ask Pi to call \`tempest agent reply\`. |

## Two-Way Conversation Patterns

### 1. Synchronous delegate + handle questions
\`\`\`sh
ID=$(tempest agent launch codex "Review the diff in src/auth.ts and list bugs" --json | jq -r .agent.id)
tempest agent wait "$ID" --timeout 300 --json
# Exit 0 -> idle: read its output
tempest agent read "$ID" --lines 80
# Exit 5 -> it called \`tempest agent reply "<question>"\`: answer it and wait again
tempest agent send "$ID" "Keep backward compatibility with v1 tokens"
tempest agent wait "$ID" --timeout 300
\`\`\`

### 2. Asynchronous multi-agent coordinator
Launch several workers without blocking on \`wait\`, and tell them to report back with \`tempest agent reply "<summary>"\`. When they reply:
- If you are idle, their message arrives directly in your session with a \`[Tempest message from ...]\` header.
- If you are busy working, Tempest queues their reply and delivers it cleanly as soon as your current turn ends.
- Reply to any specific worker with \`tempest agent send <worker-id> "..."\`.
`;

export const HELP_TEXT = `Tempest CLI — control coding agents and workspaces in Tempest

Usage:
  tempest repo list [--json]
  tempest workspace list [--repo <id|name>] [--json]
  tempest workspace create <name> [--repo <id|name>] [--branch <branch>] [--use-existing-branch]
      [--agent <claude|codex|pi|antigravity>] [--prompt <text>] [--prompt-file <path|->]
      [--model <model>] [--effort <level>] [--plan-mode] [--label <name>]
      [--from <id>] [--no-header] [--focus] [--json]

  tempest agent launch <claude|codex|pi|antigravity> [prompt]
      [--prompt <text>] [--prompt-file <path|->] [--workspace <id|name|path>]
      [--model <model>] [--effort <level>] [--plan-mode] [--label <name>]
      [--from <id>] [--no-header] [--focus] [--json]
  tempest agent list [--workspace <id|name|path>] [--all] [--json]
  tempest agent send <id> [message] [--from <id>] [--no-header] [--raw] [--now] [--no-enter] [--stdin] [--json]
  tempest agent reply [message] [--from <id>] [--no-header] [--now] [--stdin] [--json]
  tempest agent read <id> [--lines <N>] [--raw] [--json]
  tempest agent inbox [id] [--limit <N>] [--pending] [--json]
  tempest agent wait <id> [--timeout <sec>] [--for <any|idle|needs-input|exit|message>] [--json]
  tempest agent whoami [--json]

  tempest sessions [list] [--json]       Terminals and agents running in the background
  tempest sessions stop <id> | --all     Stop one, or all of them (works while Tempest is closed)

  tempest --skill | manual    Print the concise agent-readable manual
  tempest --help  | help      Show this usage summary

Wait exit codes:
  0 = idle (or exited for --for exit)   2 = needs_input   3 = exited
  4 = unsupported                       5 = message       124 = timeout   1 = error
`;

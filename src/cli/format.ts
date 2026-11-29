import type {
  ControlAgentInfo,
  ControlRepoInfo,
  ControlWorkspaceInfo,
  CreateWorkspaceResult,
  GetAgentMessagesResult,
  LaunchAgentResult,
  ReadAgentOutputResult,
  SendAgentMessageResult,
  WaitAgentResult,
  WhoamiResult,
} from "../bun/control/types";

function renderTable(headers: string[], rows: string[][]): string {
  const widths = headers.map((h, i) =>
    Math.max(h.length, ...rows.map((r) => (r[i] ?? "").length)),
  );
  const fmt = (cols: string[]) =>
    cols.map((c, i) => c.padEnd(widths[i] ?? 0)).join("  ").trimEnd();
  return [fmt(headers), ...rows.map(fmt)].join("\n");
}

export function formatRepos(repos: ControlRepoInfo[]): string {
  if (repos.length === 0) return "No repositories configured.";
  return renderTable(
    ["NAME", "VCS", "ID", "PATH"],
    repos.map((r) => [r.name, r.vcsType, r.id, r.path]),
  );
}

export function formatWorkspaces(workspaces: ControlWorkspaceInfo[]): string {
  if (workspaces.length === 0) return "No workspaces found.";
  return renderTable(
    ["REPO", "WORKSPACE", "ACTIVITY", "ID", "PATH"],
    workspaces.map((w) => [w.repoName, w.name, w.activityState, w.id, w.path]),
  );
}

export function formatCreateWorkspace(res: CreateWorkspaceResult): string {
  const lines = [
    `Created workspace ${res.workspace.repoName}/${res.workspace.name}`,
    `  id:   ${res.workspace.id}`,
    `  path: ${res.workspace.path}`,
  ];
  if (res.prepareScriptError) {
    lines.push(`  warning: ${res.prepareScriptError}`);
  }
  if (res.agent) {
    lines.push(`Launched ${res.agent.kind} agent ${res.agent.id}`);
    if (res.agent.activityCapabilities.reason) {
      lines.push(`  activity note: ${res.agent.activityCapabilities.reason}`);
    }
    for (const lim of res.agent.activityCapabilities.limitations ?? []) {
      lines.push(`  activity note: ${lim}`);
    }
  }
  return lines.join("\n");
}

export function formatAgents(agents: ControlAgentInfo[]): string {
  if (agents.length === 0) return "No agent sessions found.";
  return renderTable(
    ["ID", "AGENT", "STATE", "RUNNING", "WORKSPACE", "LABEL", "PARENT"],
    agents.map((a) => [
      a.id,
      a.kind,
      a.activityState,
      a.running ? "yes" : "no",
      a.workspaceName ?? a.workspacePath,
      a.label,
      a.parentAgentId ?? "-",
    ]),
  );
}

export function formatLaunchAgent(agent: LaunchAgentResult): string {
  const lines = [
    `Launched ${agent.kind} agent`,
    `  id:        ${agent.id}`,
    `  workspace: ${agent.workspaceName ?? agent.workspacePath} (${agent.workspacePath})`,
  ];
  if (agent.pid !== undefined) lines.push(`  pid:       ${agent.pid}`);
  if (agent.parentAgentId) lines.push(`  parent:    ${agent.parentAgentId}`);
  if (agent.activityCapabilities.reason) {
    lines.push(`  note:      ${agent.activityCapabilities.reason}`);
  }
  for (const lim of agent.activityCapabilities.limitations ?? []) {
    lines.push(`  note:      ${lim}`);
  }
  return lines.join("\n");
}

export function formatSendResult(res: SendAgentMessageResult): string {
  if (res.delivered === "woke_waiter") {
    return `Delivered reply directly to waiting agent ${res.targetId}.`;
  }
  if (res.delivered === "held") {
    return `Held reply briefly for waiting agent ${res.targetId} (will fall back to queued/PTY delivery if wait does not resume).`;
  }
  if (res.delivered === "queued") {
    return `Queued message for ${res.targetId} (queue: ${res.queueLength ?? 1}; will deliver when idle).`;
  }
  return `Sent message to ${res.targetId}.`;
}

export function formatReadOutput(res: ReadAgentOutputResult): string {
  return res.text;
}

export function formatWaitResult(res: WaitAgentResult): string {
  const lines: string[] = [];
  if (res.status === "message" && res.message) {
    const ws = res.message.fromWorkspaceName ? ` (${res.message.fromWorkspaceName})` : "";
    lines.push(`Message from ${res.message.fromKind} agent ${res.message.fromAgentId}${ws}:`);
    lines.push(res.message.text);
  } else if (res.status === "idle") {
    lines.push(`Agent ${res.id} (${res.kind}) is idle.`);
  } else if (res.status === "needs_input") {
    lines.push(`Agent ${res.id} (${res.kind}) needs input.`);
  } else if (res.status === "exited") {
    const code = res.processExitCode !== undefined ? ` (exit ${res.processExitCode})` : "";
    lines.push(`Agent ${res.id} (${res.kind}) exited${code}.`);
  } else if (res.status === "unsupported") {
    lines.push(`Unsupported: ${res.reason ?? `${res.kind} cannot report the requested state.`}`);
  } else {
    lines.push(`Timed out waiting for agent ${res.id} (${res.kind}; state: ${res.activityState}).`);
  }

  for (const lim of res.limitations ?? []) {
    lines.push(`Note: ${lim}`);
  }
  return lines.join("\n");
}

export function formatWhoami(info: WhoamiResult): string {
  const lines: string[] = [];
  lines.push(`agentId:           ${info.agentId ?? "(not an agent tab)"}`);
  if (info.kind) lines.push(`kind:              ${info.kind}`);
  if (info.workspaceName) lines.push(`workspace:         ${info.workspaceName}`);
  if (info.workspacePath) lines.push(`workspacePath:     ${info.workspacePath}`);
  if (info.parentAgentId) lines.push(`parentAgentId:     ${info.parentAgentId}`);
  if (info.lastSenderAgentId) lines.push(`lastSenderAgentId: ${info.lastSenderAgentId}`);
  if (info.activityState) lines.push(`activityState:     ${info.activityState}`);
  return lines.join("\n");
}

export function formatAgentMessages(res: GetAgentMessagesResult): string {
  if (res.messages.length === 0) {
    return `No inbox messages for ${res.kind} agent ${res.id}.`;
  }
  const blocks: string[] = [];
  for (const msg of res.messages) {
    const sender = msg.fromAgentId
      ? `${msg.fromKind ?? "agent"} ${msg.fromAgentId}${msg.fromWorkspaceName ? ` (${msg.fromWorkspaceName})` : ""}`
      : "external caller";
    const meta = `[${msg.receivedAt}] ${msg.status}/${msg.deliveryMethod} from ${sender}`;
    blocks.push(`${meta}\n${msg.text}`);
  }
  return blocks.join("\n\n---\n\n");
}

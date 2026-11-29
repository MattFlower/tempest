import type { AgentInboxState, AgentPendingMessageView } from "../../../../shared/ipc-types";

export function formatPendingHeadline(state: AgentInboxState): string {
  const count = state.pendingCount;
  if (count <= 0) return "";
  const kinds = new Set(
    state.messages
      .map((m) => m.fromKind?.trim())
      .filter((k): k is string => Boolean(k)),
  );
  if (count === 1) {
    const onlyKind = kinds.size === 1 ? Array.from(kinds)[0] : undefined;
    return onlyKind ? `1 pending reply from ${onlyKind}` : "1 pending agent reply";
  }
  if (kinds.size === 1) {
    return `${count} pending replies from ${Array.from(kinds)[0]}`;
  }
  return `${count} pending agent replies`;
}

export function formatPendingReasonHint(reason: AgentInboxState["reason"]): string {
  switch (reason) {
    case "typing":
      return "Paused while you're typing";
    case "needs_input":
      return "Queued while waiting for approval";
    case "working":
      return "Queued until agent is idle";
    case "held":
      return "Holding for active wait";
    default:
      return "Queued for delivery";
  }
}

export function formatSenderLabel(msg: AgentPendingMessageView): string {
  const base = msg.fromKind
    ? msg.fromKind
    : msg.fromAgentId
      ? `agent ${msg.fromAgentId.slice(0, 8)}`
      : "External caller";
  return msg.fromWorkspaceName ? `${base} · ${msg.fromWorkspaceName}` : base;
}

export function formatMessagePreview(text: string, maxChars = 110): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

export function formatShortTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

import { WorkspaceStatus, ActivityState, BranchHealthStatus } from "../../../../shared/ipc-types";
import {
  activityStateToAttention,
  higherAttentionState,
  type AgentAttentionState,
} from "../../../../shared/attention-types";

export const branchHealthColor: Record<string, string> = {
  [BranchHealthStatus.Ok]: "var(--ctp-green)",
  [BranchHealthStatus.NeedsRebase]: "var(--ctp-yellow)",
  [BranchHealthStatus.HasConflicts]: "var(--ctp-red)",
};

export const branchHealthTooltip: Record<string, string> = {
  [BranchHealthStatus.Ok]: "Up to date with trunk",
  [BranchHealthStatus.NeedsRebase]: "Branch needs rebase onto trunk",
  [BranchHealthStatus.HasConflicts]: "Branch has conflicts",
};

export const BRANCH_HEALTH_NEUTRAL = "var(--ctp-overlay1)";

export const statusDotColor: Record<string, string> = {
  [WorkspaceStatus.Working]: "var(--ctp-green)",
  [WorkspaceStatus.DoneUnseen]: "var(--ctp-blue)",
  [WorkspaceStatus.NeedsInput]: "var(--ctp-red)",
  [WorkspaceStatus.Exited]: "var(--ctp-yellow)",
  [WorkspaceStatus.Error]: "var(--ctp-red)",
  [WorkspaceStatus.Idle]: "var(--ctp-overlay0)",
};

export function effectiveWorkspaceStatus(
  baseStatus: WorkspaceStatus,
  activity: ActivityState | undefined,
  attention?: AgentAttentionState | undefined,
): WorkspaceStatus {
  const combined = higherAttentionState(attention, activityStateToAttention(activity));
  if (combined === "needs_input") return WorkspaceStatus.NeedsInput;
  if (combined === "done_unseen") return WorkspaceStatus.DoneUnseen;
  if (combined === "working") return WorkspaceStatus.Working;
  if (combined === "idle") return WorkspaceStatus.Idle;
  return baseStatus;
}

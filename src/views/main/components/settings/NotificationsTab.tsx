import { useEffect, useMemo, useState } from "react";
import {
  MACOS_SYSTEM_SOUNDS,
  resolveNotificationsConfig,
  type NotificationsConfig,
} from "../../../../shared/attention-types";
import { api } from "../../state/rpc-client";
import { useStore } from "../../state/store";

type PermissionStatus =
  | "authorized"
  | "denied"
  | "not_determined"
  | "provisional"
  | "unavailable";

interface NotificationsTabProps {
  notifications: NotificationsConfig | undefined;
  setNotifications: (next: NotificationsConfig) => void;
}

function Toggle({
  value,
  onChange,
}: {
  value: boolean;
  onChange: (next: boolean) => void;
}) {
  return (
    <button
      type="button"
      onClick={() => onChange(!value)}
      className="relative flex-shrink-0 rounded-full transition-colors"
      style={{
        width: 36,
        height: 20,
        backgroundColor: value ? "var(--ctp-green)" : "var(--ctp-surface1)",
      }}
    >
      <div
        className="absolute top-0.5 rounded-full transition-transform"
        style={{
          width: 16,
          height: 16,
          backgroundColor: "var(--ctp-text)",
          transform: value ? "translateX(18px)" : "translateX(2px)",
        }}
      />
    </button>
  );
}

export function NotificationsTab({
  notifications,
  setNotifications,
}: NotificationsTabProps) {
  const workspacesByRepo = useStore((s) => s.workspacesByRepo);
  const repos = useStore((s) => s.repos);
  const resolved = resolveNotificationsConfig(notifications);
  const [permissionStatus, setPermissionStatus] = useState<PermissionStatus | null>(null);
  const [testSent, setTestSent] = useState(false);

  useEffect(() => {
    let active = true;
    const poll = () => {
      api
        .getNotificationPermissionStatus()
        .then((res: { status: PermissionStatus }) => {
          if (active) setPermissionStatus(res.status);
        })
        .catch(() => {});
    };
    poll();
    // Refresh after a brief beat in case macOS just resolved the async settings query,
    // and again whenever the window regains focus (e.g. returning from System Settings).
    const t = setTimeout(poll, 300);
    window.addEventListener("focus", poll);
    return () => {
      active = false;
      clearTimeout(t);
      window.removeEventListener("focus", poll);
    };
  }, []);

  const handleSendTest = async () => {
    try {
      const res = await api.sendTestNotification({
        playSound: resolved.playSound,
        soundName: resolved.soundName,
      });
      setPermissionStatus(res.status);
      setTestSent(true);
      setTimeout(() => setTestSent(false), 2500);
    } catch {
      // ignore
    }
  };

  const patch = (partial: Partial<NotificationsConfig>) => {
    setNotifications({
      ...resolved,
      ...partial,
    });
  };

  const workspaceLabelByPath = useMemo(() => {
    const repoNameById = new Map(repos.map((r) => [r.id, r.name]));
    const map = new Map<string, string>();
    for (const [repoId, list] of Object.entries(workspacesByRepo)) {
      const repoName = repoNameById.get(repoId);
      for (const ws of list) {
        map.set(ws.path, repoName ? `${ws.name} (${repoName})` : ws.name);
      }
    }
    return map;
  }, [repos, workspacesByRepo]);

  const unmuteWorkspace = (wsPath: string) => {
    patch({
      mutedWorkspacePaths: resolved.mutedWorkspacePaths.filter((p) => p !== wsPath),
    });
  };

  return (
    <div className="flex flex-col gap-4">
      {/* macOS system notification permission status & quick test */}
      <div
        className="flex items-center justify-between gap-3 rounded-lg px-3.5 py-2.5"
        style={{
          backgroundColor:
            permissionStatus === "denied"
              ? "color-mix(in srgb, var(--ctp-red) 12%, var(--ctp-surface0))"
              : "var(--ctp-mantle)",
          border:
            permissionStatus === "denied"
              ? "1px solid color-mix(in srgb, var(--ctp-red) 40%, transparent)"
              : "1px solid var(--ctp-surface0)",
        }}
      >
        <div className="flex flex-col gap-0.5 min-w-0">
          <span className="text-[12px] font-medium" style={{ color: "var(--ctp-text)" }}>
            macOS Notifications:{" "}
            <span
              style={{
                color:
                  permissionStatus === "authorized" || permissionStatus === "provisional"
                    ? "var(--ctp-green)"
                    : permissionStatus === "denied"
                      ? "var(--ctp-red)"
                      : "var(--ctp-yellow)",
              }}
            >
              {permissionStatus === "authorized"
                ? "Allowed"
                : permissionStatus === "provisional"
                  ? "Provisional"
                  : permissionStatus === "denied"
                    ? "Disabled in System Settings"
                    : permissionStatus === "not_determined"
                      ? "Not yet allowed"
                      : permissionStatus === "unavailable"
                        ? "Unavailable"
                        : "Checking..."}
            </span>
          </span>
          <span className="text-[11px]" style={{ color: "var(--ctp-overlay1)" }}>
            {permissionStatus === "denied"
              ? "Enable Allow Notifications for Tempest in macOS System Settings to see banners."
              : permissionStatus === "not_determined"
                ? "Click Test Banner to prompt macOS (unsigned dev builds automatically fall back to legacy macOS notifications)."
                : "Also check macOS Focus / Do Not Disturb if banners are hidden."}
          </span>
        </div>
        <div className="flex items-center gap-1.5 flex-shrink-0">
          <button
            type="button"
            onClick={() => void api.openSystemNotificationSettings()}
            className="px-2.5 py-1 rounded text-[11px] font-medium transition-colors hover:opacity-90"
            style={{
              backgroundColor: "var(--ctp-surface0)",
              color: "var(--ctp-text)",
              border: "1px solid var(--ctp-surface1)",
            }}
          >
            macOS Settings
          </button>
          <button
            type="button"
            onClick={() => void handleSendTest()}
            className="px-2.5 py-1 rounded text-[11px] font-medium transition-colors hover:opacity-90"
            style={{
              backgroundColor: "var(--ctp-surface0)",
              color: "var(--ctp-blue)",
              border: "1px solid var(--ctp-surface1)",
            }}
          >
            {testSent ? "Sent!" : "Test Banner"}
          </button>
        </div>
      </div>

      {/* Master silence toggle (synced with top toolbar bell icon) */}
      <div
        className="flex items-center justify-between gap-4 rounded-lg px-3.5 py-3"
        style={{
          backgroundColor: "var(--ctp-surface0)",
          border: "1px solid var(--ctp-surface1)",
        }}
      >
        <div className="flex flex-col gap-0.5">
          <span className="text-[13px] font-medium" style={{ color: "var(--ctp-text)" }}>
            Silence all notifications
          </span>
          <span className="text-[11px]" style={{ color: "var(--ctp-overlay1)" }}>
            Temporarily mutes all system banners and sounds without changing your settings below. Also available from the bell icon in the top toolbar.
          </span>
        </div>
        <Toggle
          value={resolved.silenced}
          onChange={(v) => patch({ silenced: v })}
        />
      </div>

      {/* Notification events */}
      <div className="flex flex-col gap-3">
        <span
          className="text-[11px] font-semibold uppercase tracking-wider"
          style={{ color: "var(--ctp-overlay1)" }}
        >
          Events
        </span>

        <div className="flex items-center justify-between gap-4">
          <div className="flex flex-col gap-0.5">
            <span className="text-[13px]" style={{ color: "var(--ctp-text)" }}>
              Agent needs input
            </span>
            <span className="text-[11px]" style={{ color: "var(--ctp-overlay1)" }}>
              Notify when an agent asks for permission or input while you are not looking at its tab.
            </span>
          </div>
          <Toggle
            value={resolved.notifyOnNeedsInput}
            onChange={(v) => patch({ notifyOnNeedsInput: v })}
          />
        </div>

        <div className="flex items-center justify-between gap-4">
          <div className="flex flex-col gap-0.5">
            <span className="text-[13px]" style={{ color: "var(--ctp-text)" }}>
              Agent finishes a turn
            </span>
            <span className="text-[11px]" style={{ color: "var(--ctp-overlay1)" }}>
              Notify when an agent finishes working in a background tab or workspace (turns under 3s are skipped to avoid noise).
            </span>
          </div>
          <Toggle
            value={resolved.notifyOnTurnFinished}
            onChange={(v) => patch({ notifyOnTurnFinished: v })}
          />
        </div>
      </div>

      <div className="h-px" style={{ backgroundColor: "var(--ctp-surface0)" }} />

      {/* Sound & Dock badge */}
      <div className="flex flex-col gap-3">
        <span
          className="text-[11px] font-semibold uppercase tracking-wider"
          style={{ color: "var(--ctp-overlay1)" }}
        >
          Sound &amp; Badge
        </span>

        <div className="flex items-center justify-between gap-4">
          <div className="flex flex-col gap-0.5">
            <span className="text-[13px]" style={{ color: "var(--ctp-text)" }}>
              Play notification sound
            </span>
            <span className="text-[11px]" style={{ color: "var(--ctp-overlay1)" }}>
              Play a macOS sound when a notification fires (coalesced when multiple agents finish together).
            </span>
          </div>
          <Toggle
            value={resolved.playSound}
            onChange={(v) => patch({ playSound: v })}
          />
        </div>

        {resolved.playSound && (
          <div className="flex items-center gap-2 pl-0.5">
            <label
              htmlFor="tempest-notification-sound"
              className="text-[12px]"
              style={{ color: "var(--ctp-subtext0)" }}
            >
              Sound:
            </label>
            <select
              id="tempest-notification-sound"
              value={resolved.soundName}
              onChange={(e) => patch({ soundName: e.target.value })}
              className="rounded px-2 py-1 text-[12px]"
              style={{
                backgroundColor: "var(--ctp-surface0)",
                color: "var(--ctp-text)",
                border: "1px solid var(--ctp-surface1)",
              }}
            >
              {MACOS_SYSTEM_SOUNDS.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
            <button
              type="button"
              onClick={() => void api.playTestNotificationSound(resolved.soundName)}
              className="px-2.5 py-1 rounded text-[11px] font-medium transition-colors hover:opacity-90"
              style={{
                backgroundColor: "var(--ctp-surface0)",
                color: "var(--ctp-text)",
                border: "1px solid var(--ctp-surface1)",
              }}
            >
              Test
            </button>
          </div>
        )}

        <div className="flex items-center justify-between gap-4">
          <div className="flex flex-col gap-0.5">
            <span className="text-[13px]" style={{ color: "var(--ctp-text)" }}>
              Show Dock badge
            </span>
            <span className="text-[11px]" style={{ color: "var(--ctp-overlay1)" }}>
              Display the number of agents waiting on you (needs input + unseen finished) on the Tempest Dock icon.
            </span>
          </div>
          <Toggle
            value={resolved.showDockBadge}
            onChange={(v) => patch({ showDockBadge: v })}
          />
        </div>
      </div>

      <div className="h-px" style={{ backgroundColor: "var(--ctp-surface0)" }} />

      {/* Muted workspaces */}
      <div className="flex flex-col gap-2">
        <span
          className="text-[11px] font-semibold uppercase tracking-wider"
          style={{ color: "var(--ctp-overlay1)" }}
        >
          Muted Workspaces
        </span>
        {resolved.mutedWorkspacePaths.length === 0 ? (
          <p className="text-[11px]" style={{ color: "var(--ctp-overlay1)" }}>
            No muted workspaces. Right-click any workspace in the sidebar (or click the bell icon in the Attention list) to silence notifications, sounds, and Dock badge counts for that workspace.
          </p>
        ) : (
          <div className="flex flex-col gap-1.5">
            {resolved.mutedWorkspacePaths.map((wsPath) => (
              <div
                key={wsPath}
                className="flex items-center justify-between gap-2 rounded px-2.5 py-1.5"
                style={{
                  backgroundColor: "var(--ctp-surface0)",
                  border: "1px solid var(--ctp-surface1)",
                }}
              >
                <div className="flex flex-col min-w-0">
                  <span
                    className="text-[12px] font-medium truncate"
                    style={{ color: "var(--ctp-text)" }}
                  >
                    {workspaceLabelByPath.get(wsPath) ?? wsPath.split("/").pop() ?? wsPath}
                  </span>
                  <span
                    className="text-[10px] truncate"
                    style={{ color: "var(--ctp-overlay1)" }}
                  >
                    {wsPath}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => unmuteWorkspace(wsPath)}
                  className="px-2 py-0.5 rounded text-[11px] flex-shrink-0 hover:bg-[var(--ctp-surface1)]"
                  style={{ color: "var(--ctp-blue)" }}
                >
                  Unmute
                </button>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="h-px" style={{ backgroundColor: "var(--ctp-surface0)" }} />

      {/* Honest agent coverage note */}
      <div
        className="rounded-lg px-3.5 py-2.5 flex flex-col gap-1 text-[11px]"
        style={{
          backgroundColor: "var(--ctp-mantle)",
          border: "1px solid var(--ctp-surface0)",
          color: "var(--ctp-subtext0)",
        }}
      >
        <span className="font-semibold text-[var(--ctp-text)]">
          Agent signal coverage
        </span>
        <span>
          <strong>Claude Code &amp; Codex:</strong> Full support (Working, Needs input, Done unseen). Older Codex CLIs without hook trust launch without hooks.
        </span>
        <span>
          <strong>Antigravity:</strong> Working and Done unseen only. Antigravity has no permission-prompt hook, so Needs input is not reported.
        </span>
        <span>
          <strong>Pi &amp; plain shells:</strong> No turn/permission activity hooks; raw terminal OSC 9 / OSC 99 notifications still pass through.
        </span>
      </div>
    </div>
  );
}

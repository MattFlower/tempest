import { useMemo, useCallback, useState, useEffect } from "react";
import { PaneTabKind, WorkspaceStatus } from "../../../../shared/ipc-types";
import { effectiveWorkspaceStatus } from "../sidebar/workspaceIndicators";
import type { CustomScript } from "../../../../shared/ipc-types";
import { createTab } from "../../models/pane-node";
import { useStore } from "../../state/store";
import { addTab, splitPane } from "../../state/actions";
import { api } from "../../state/rpc-client";
import { DropdownButton, type DropdownItem } from "./DropdownButton";
import { StatusBadge } from "./StatusBadge";
import { ScriptDialog } from "./ScriptDialog";
import { ScriptRunDialog } from "./ScriptRunDialog";
import { editorIcons } from "./editor-icons";
import type { ScriptRunMode } from "../../../../shared/ipc-types";
import { spawnRunTab } from "../../state/run-pane-actions";

interface WorkspaceToolbarProps {
  workspacePath: string;
}

function addTabToFocusedPane(kind: PaneTabKind, label: string, overrides?: Record<string, any>) {
  const { focusedPaneId } = useStore.getState();
  if (!focusedPaneId) return;
  const tab = createTab(kind, label, {
    ...(kind === PaneTabKind.Claude || kind === PaneTabKind.Shell || kind === PaneTabKind.Pi || kind === PaneTabKind.Codex
      || kind === PaneTabKind.Antigravity
      ? { terminalId: crypto.randomUUID() }
      : {}),
    ...(kind === PaneTabKind.Browser ? { browserURL: "https://google.com" } : {}),
    ...overrides,
  });
  addTab(focusedPaneId, tab);
}

function splitWithTab(kind: PaneTabKind, label: string, overrides?: Record<string, any>) {
  splitPane("right", true);
  setTimeout(() => addTabToFocusedPane(kind, label, overrides), 0);
}

// Right-panel toggle (sidebar.right equivalent)
const SessionPanelIcon = (
  <svg className="w-3.5 h-3.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round">
    <rect x="1.5" y="2.5" width="13" height="11" rx="2" />
    <path d="M10 2.5v11" />
  </svg>
);

export function WorkspaceToolbar({ workspacePath }: WorkspaceToolbarProps) {
  const workspacesByRepo = useStore((s) => s.workspacesByRepo);
  const activity = useStore((s) => s.workspaceActivity[workspacePath]);
  const attention = useStore((s) => s.attentionByWorkspacePath[workspacePath]);

  const sessionPanelVisible = useStore((s) => s.sessionPanelVisible);
  const toggleSessionPanel = useStore((s) => s.toggleSessionPanel);

  const [showScriptDialog, setShowScriptDialog] = useState(false);
  const [customScripts, setCustomScripts] = useState<CustomScript[]>([]);
  const [runningScript, setRunningScript] = useState<CustomScript | null>(null);
  /** When set, the next ScriptRunDialog opens in params-only mode and hands
   *  its collected values to this callback instead of spawning the script
   *  itself. Used to route to the Run pane after prompting for parameters. */
  const [runningScriptHandoff, setRunningScriptHandoff] = useState<
    ((values: Record<string, string>) => void) | null
  >(null);
  const [packageScripts, setPackageScripts] = useState<Array<{ name: string; command: string }>>([]);
  const [disablePackageScripts, setDisablePackageScripts] = useState(false);
  const [hiddenPackageScripts, setHiddenPackageScripts] = useState<string[]>([]);
  const [packageScriptRunMode, setPackageScriptRunMode] = useState<Record<string, ScriptRunMode>>({});
  const [mavenScripts, setMavenScripts] = useState<Array<{ name: string; command: string }>>([]);
  const [disableMavenScripts, setDisableMavenScripts] = useState(false);
  const [hiddenMavenScripts, setHiddenMavenScripts] = useState<string[]>([]);
  const [mavenScriptRunMode, setMavenScriptRunMode] = useState<Record<string, ScriptRunMode>>({});
  const [gradleScripts, setGradleScripts] = useState<Array<{ name: string; command: string }>>([]);
  const [disableGradleScripts, setDisableGradleScripts] = useState(false);
  const [hiddenGradleScripts, setHiddenGradleScripts] = useState<string[]>([]);
  const [gradleScriptRunMode, setGradleScriptRunMode] = useState<Record<string, ScriptRunMode>>({});
  const [installedEditors, setInstalledEditors] = useState<Array<{ id: string; name: string; category: "editor" | "terminal" | "file-manager" }>>([]);

  // Find workspace object to get name and status
  const workspace = useMemo(() => {
    for (const workspaces of Object.values(workspacesByRepo)) {
      const found = workspaces.find((ws) => ws.path === workspacePath);
      if (found) return found;
    }
    return null;
  }, [workspacesByRepo, workspacePath]);

  // Load custom scripts and settings for this repo
  useEffect(() => {
    if (!workspace?.repoPath) return;
    api.getRepoSettings(workspace.repoPath).then((settings: {
      customScripts?: CustomScript[];
      disablePackageScripts?: boolean;
      hiddenPackageScripts?: string[];
      packageScriptRunMode?: Record<string, ScriptRunMode>;
      disableMavenScripts?: boolean;
      hiddenMavenScripts?: string[];
      mavenScriptRunMode?: Record<string, ScriptRunMode>;
      disableGradleScripts?: boolean;
      hiddenGradleScripts?: string[];
      gradleScriptRunMode?: Record<string, ScriptRunMode>;
    }) => {
      setCustomScripts(settings.customScripts ?? []);
      setDisablePackageScripts(settings.disablePackageScripts ?? false);
      setHiddenPackageScripts(settings.hiddenPackageScripts ?? []);
      setPackageScriptRunMode(settings.packageScriptRunMode ?? {});
      setDisableMavenScripts(settings.disableMavenScripts ?? false);
      setHiddenMavenScripts(settings.hiddenMavenScripts ?? []);
      setMavenScriptRunMode(settings.mavenScriptRunMode ?? {});
      setDisableGradleScripts(settings.disableGradleScripts ?? false);
      setHiddenGradleScripts(settings.hiddenGradleScripts ?? []);
      setGradleScriptRunMode(settings.gradleScriptRunMode ?? {});
    });
  }, [workspace?.repoPath]);

  // Load auto-detected scripts for this workspace (also refreshed on dropdown open)
  const refreshAutoDetectedScripts = useCallback(() => {
    if (!workspacePath) {
      setPackageScripts([]);
      setMavenScripts([]);
      setGradleScripts([]);
      return;
    }
    if (disablePackageScripts) {
      setPackageScripts([]);
    } else {
      api.getPackageScripts(workspacePath).then((result: { scripts: Array<{ name: string; command: string }> }) => {
        setPackageScripts(result.scripts);
      });
    }
    if (disableMavenScripts) {
      setMavenScripts([]);
    } else {
      api.getMavenScripts(workspacePath).then((result: { scripts: Array<{ name: string; command: string }> }) => {
        setMavenScripts(result.scripts);
      });
    }
    if (disableGradleScripts) {
      setGradleScripts([]);
    } else {
      api.getGradleScripts(workspacePath).then((result: { scripts: Array<{ name: string; command: string }> }) => {
        setGradleScripts(result.scripts);
      });
    }
  }, [workspacePath, disablePackageScripts, disableMavenScripts, disableGradleScripts]);

  useEffect(() => {
    refreshAutoDetectedScripts();
  }, [refreshAutoDetectedScripts]);

  const refreshInstalledEditors = useCallback(() => {
    api.getInstalledEditors().then((apps: Array<{ id: string; name: string; category: "editor" | "terminal" | "file-manager" }>) => {
      setInstalledEditors(apps);
    });
  }, []);

  const handleOpenInEditor = useCallback(
    async (editorId: string) => {
      const result = await api.openInEditor(editorId, workspacePath);
      if (result.terminalCommand) {
        // Terminal-based editor — open in a new pane
        splitWithTab(PaneTabKind.Shell, "Neovim", {
          terminalId: crypto.randomUUID(),
          shellCommand: result.terminalCommand,
        });
      }
    },
    [workspacePath],
  );

  const spawnInRunPane = useCallback(
    async (
      source:
        | { kind: "custom"; scriptId: string; paramValues?: Record<string, string> }
        | { kind: "package"; scriptName: string }
        | { kind: "maven"; scriptName: string }
        | { kind: "gradle"; scriptName: string },
      label: string,
      script: string | undefined,
      scriptPath: string | undefined,
      paramValues: Record<string, string> | undefined,
    ) => {
      if (!workspace) return;
      try {
        const resolved = await api.resolveScriptLaunch({
          repoPath: workspace.repoPath,
          workspacePath,
          workspaceName: workspace.name,
          script,
          scriptPath,
          paramValues,
        });
        spawnRunTab(workspacePath, source, label, resolved.command, resolved.cwd, resolved.env);
      } catch (err) {
        console.error("Failed to launch script in Run pane:", err);
      }
    },
    [workspace, workspacePath],
  );

  const handleRunScript = useCallback(
    async (cs: CustomScript) => {
      if (!workspace) return;
      const hasParams = (cs.parameters?.length ?? 0) > 0;
      const useRunPane = cs.runMode === "bottomPane";

      if (useRunPane) {
        if (hasParams) {
          // Collect params via the existing dialog in params-only mode, then
          // hand them to the Run pane.
          setRunningScript(cs);
          setRunningScriptHandoff(() => (values: Record<string, string>) => {
            spawnInRunPane(
              { kind: "custom", scriptId: cs.id, paramValues: values },
              cs.name,
              cs.script || undefined,
              cs.scriptPath || undefined,
              values,
            );
          });
        } else {
          spawnInRunPane(
            { kind: "custom", scriptId: cs.id },
            cs.name,
            cs.script || undefined,
            cs.scriptPath || undefined,
            undefined,
          );
        }
        return;
      }

      // Modal path (existing behavior)
      if (hasParams || cs.showOutput) {
        setRunningScript(cs);
        return;
      }
      await api.runCustomScript({
        repoPath: workspace.repoPath,
        workspacePath: workspacePath,
        workspaceName: workspace.name,
        script: cs.script || undefined,
        scriptPath: cs.scriptPath || undefined,
      });
    },
    [workspace, workspacePath, spawnInRunPane],
  );

  const handleRunPackageScript = useCallback(
    (ps: { name: string; command: string }) => {
      if (!workspace) return;
      const mode = packageScriptRunMode[ps.name] ?? "modal";
      if (mode === "bottomPane") {
        spawnInRunPane(
          { kind: "package", scriptName: ps.name },
          ps.name,
          ps.command,
          undefined,
          undefined,
        );
        return;
      }
      setRunningScript({
        id: `pkg-${ps.name}`,
        name: ps.name,
        script: ps.command,
        showOutput: true,
      });
    },
    [workspace, packageScriptRunMode, spawnInRunPane],
  );

  const handleRunMavenScript = useCallback(
    (ms: { name: string; command: string }) => {
      if (!workspace) return;
      const mode = mavenScriptRunMode[ms.name] ?? "modal";
      if (mode === "bottomPane") {
        spawnInRunPane(
          { kind: "maven", scriptName: ms.name },
          ms.name,
          ms.command,
          undefined,
          undefined,
        );
        return;
      }
      setRunningScript({
        id: `mvn-${ms.name}`,
        name: ms.name,
        script: ms.command,
        showOutput: true,
      });
    },
    [workspace, mavenScriptRunMode, spawnInRunPane],
  );

  const handleRunGradleScript = useCallback(
    (gs: { name: string; command: string }) => {
      if (!workspace) return;
      const mode = gradleScriptRunMode[gs.name] ?? "modal";
      if (mode === "bottomPane") {
        spawnInRunPane(
          { kind: "gradle", scriptName: gs.name },
          gs.name,
          gs.command,
          undefined,
          undefined,
        );
        return;
      }
      setRunningScript({
        id: `gradle-${gs.name}`,
        name: gs.name,
        script: gs.command,
        showOutput: true,
      });
    },
    [workspace, gradleScriptRunMode, spawnInRunPane],
  );


  // Derive effective status (attention/activity overrides workspace.status)
  const effectiveStatus = effectiveWorkspaceStatus(
    workspace?.status ?? WorkspaceStatus.Idle,
    activity,
    attention,
  );

  const workspaceName = workspace?.name ?? workspacePath.split("/").pop() ?? "Workspace";

  const newItems: DropdownItem[] = [
    { label: "Terminal", action: () => addTabToFocusedPane(PaneTabKind.Shell, "Shell") },
    { label: "Claude", action: () => addTabToFocusedPane(PaneTabKind.Claude, "Claude") },
    { label: "Claude (Continue)", action: () => addTabToFocusedPane(PaneTabKind.Claude, "Claude", { resume: true }) },
    { label: "Pi", action: () => addTabToFocusedPane(PaneTabKind.Pi, "Pi") },
    { label: "Pi (Continue)", action: () => addTabToFocusedPane(PaneTabKind.Pi, "Pi", { resume: true }) },
    { label: "Codex", action: () => addTabToFocusedPane(PaneTabKind.Codex, "Codex") },
    { label: "Codex (Continue)", action: () => addTabToFocusedPane(PaneTabKind.Codex, "Codex", { resume: true }) },
    { label: "Antigravity", action: () => addTabToFocusedPane(PaneTabKind.Antigravity, "Antigravity") },
    { label: "Antigravity (Continue)", action: () => addTabToFocusedPane(PaneTabKind.Antigravity, "Antigravity", { resume: true }) },
    { label: "Browser", action: () => addTabToFocusedPane(PaneTabKind.Browser, "Browser") },
    { label: "Chat History", action: () => addTabToFocusedPane(PaneTabKind.HistoryViewer, "History") },
  ];

  const splitItems: DropdownItem[] = [
    { label: "Terminal", action: () => splitWithTab(PaneTabKind.Shell, "Shell") },
    { label: "Claude", action: () => splitWithTab(PaneTabKind.Claude, "Claude") },
    { label: "Claude (Continue)", action: () => splitWithTab(PaneTabKind.Claude, "Claude", { resume: true }) },
    { label: "Pi", action: () => splitWithTab(PaneTabKind.Pi, "Pi") },
    { label: "Pi (Continue)", action: () => splitWithTab(PaneTabKind.Pi, "Pi", { resume: true }) },
    { label: "Codex", action: () => splitWithTab(PaneTabKind.Codex, "Codex") },
    { label: "Codex (Continue)", action: () => splitWithTab(PaneTabKind.Codex, "Codex", { resume: true }) },
    { label: "Antigravity", action: () => splitWithTab(PaneTabKind.Antigravity, "Antigravity") },
    { label: "Antigravity (Continue)", action: () => splitWithTab(PaneTabKind.Antigravity, "Antigravity", { resume: true }) },
    { label: "Browser", action: () => splitWithTab(PaneTabKind.Browser, "Browser") },
    { label: "Chat History", action: () => splitWithTab(PaneTabKind.HistoryViewer, "History") },
  ];

  const visiblePackageScripts = packageScripts.filter(
    (ps) => !hiddenPackageScripts.includes(ps.name)
  );
  const visibleMavenScripts = mavenScripts.filter(
    (ms) => !hiddenMavenScripts.includes(ms.name)
  );
  const visibleGradleScripts = gradleScripts.filter(
    (gs) => !hiddenGradleScripts.includes(gs.name)
  );

  const scriptsItems: DropdownItem[] = [
    ...customScripts.map((cs) => ({
      label: cs.name,
      action: () => handleRunScript(cs),
    })),
    ...(customScripts.length > 0 && visiblePackageScripts.length > 0
      ? [{ separator: true } as const]
      : []),
    ...visiblePackageScripts.map((ps) => ({
      label: ps.command,
      action: () => handleRunPackageScript(ps),
    })),
    ...((customScripts.length > 0 || visiblePackageScripts.length > 0) && visibleMavenScripts.length > 0
      ? [{ separator: true } as const]
      : []),
    ...visibleMavenScripts.map((ms) => ({
      label: ms.command,
      action: () => handleRunMavenScript(ms),
    })),
    ...((customScripts.length > 0 || visiblePackageScripts.length > 0 || visibleMavenScripts.length > 0)
      && visibleGradleScripts.length > 0
      ? [{ separator: true } as const]
      : []),
    ...visibleGradleScripts.map((gs) => ({
      label: gs.command,
      action: () => handleRunGradleScript(gs),
    })),
    ...(customScripts.length > 0
      || visiblePackageScripts.length > 0
      || visibleMavenScripts.length > 0
      || visibleGradleScripts.length > 0
      ? [{ separator: true } as const]
      : []),
    { label: "Manage Scripts", action: () => setShowScriptDialog(true) },
  ];

  const openInItems: DropdownItem[] = (() => {
    const groups: Array<"editor" | "terminal" | "file-manager"> = ["editor", "terminal", "file-manager"];
    const items: DropdownItem[] = [];
    for (const category of groups) {
      const apps = installedEditors.filter((a) => a.category === category);
      if (apps.length === 0) continue;
      if (items.length > 0) items.push({ separator: true });
      for (const app of apps) {
        items.push({
          label: app.name,
          icon: editorIcons[app.id],
          action: () => handleOpenInEditor(app.id),
        });
      }
    }
    return items;
  })();

  return (
    <>
      <div
        className="flex items-center px-4 py-1.5 flex-shrink-0 border-b border-[var(--ctp-surface0)]"
        style={{ backgroundColor: "var(--ctp-mantle)" }}
      >
        <span className="text-sm font-semibold text-[var(--ctp-text)] mr-2">
          {workspaceName}
        </span>
        <StatusBadge status={effectiveStatus} />

        <span className="flex-1" />

        <div className="flex items-center gap-1">
          <DropdownButton label="New" items={newItems} onDefaultAction={() => addTabToFocusedPane(PaneTabKind.Shell, "Shell")} />
          <DropdownButton label="Split" items={splitItems} onDefaultAction={() => splitWithTab(PaneTabKind.Shell, "Shell")} />
          <DropdownButton
            label="Open In"
            items={openInItems}
            onOpen={refreshInstalledEditors}
          />
          <DropdownButton
            label=""
            icon={<svg className="w-[1.375rem] h-[1.375rem]" viewBox="0 0 16 16" fill="var(--ctp-green)"><path d="M4 2l10 6-10 6V2z" /></svg>}
            items={scriptsItems}
            onOpen={refreshAutoDetectedScripts}
          />
          <button
            type="button"
            onClick={toggleSessionPanel}
            title={sessionPanelVisible ? "Hide session panel" : "Show session panel"}
            aria-pressed={sessionPanelVisible}
            className="ml-1 flex items-center justify-center w-7 h-7 rounded transition-colors hover:bg-[var(--ctp-surface0)]"
            style={{ color: sessionPanelVisible ? "var(--ctp-text)" : "var(--ctp-overlay1)" }}
          >
            {SessionPanelIcon}
          </button>
        </div>
      </div>

      {showScriptDialog && workspace && (
        <ScriptDialog
          repoPath={workspace.repoPath}
          workspacePath={workspacePath}
          workspaceName={workspace.name}
          scripts={customScripts}
          disablePackageScripts={disablePackageScripts}
          packageScripts={packageScripts}
          hiddenPackageScripts={hiddenPackageScripts}
          packageScriptRunMode={packageScriptRunMode}
          disableMavenScripts={disableMavenScripts}
          mavenScripts={mavenScripts}
          hiddenMavenScripts={hiddenMavenScripts}
          mavenScriptRunMode={mavenScriptRunMode}
          disableGradleScripts={disableGradleScripts}
          gradleScripts={gradleScripts}
          hiddenGradleScripts={hiddenGradleScripts}
          gradleScriptRunMode={gradleScriptRunMode}
          onChanged={setCustomScripts}
          onDisablePackageScriptsChanged={(disabled) => {
            setDisablePackageScripts(disabled);
          }}
          onHiddenPackageScriptsChanged={setHiddenPackageScripts}
          onPackageScriptRunModeChanged={setPackageScriptRunMode}
          onDisableMavenScriptsChanged={setDisableMavenScripts}
          onHiddenMavenScriptsChanged={setHiddenMavenScripts}
          onMavenScriptRunModeChanged={setMavenScriptRunMode}
          onDisableGradleScriptsChanged={setDisableGradleScripts}
          onHiddenGradleScriptsChanged={setHiddenGradleScripts}
          onGradleScriptRunModeChanged={setGradleScriptRunMode}
          onDismiss={() => setShowScriptDialog(false)}
        />
      )}

      {runningScript && workspace && (
        <ScriptRunDialog
          script={runningScript}
          repoPath={workspace.repoPath}
          workspacePath={workspacePath}
          workspaceName={workspace.name}
          onDismiss={() => {
            setRunningScript(null);
            setRunningScriptHandoff(null);
          }}
          onParamsSubmit={runningScriptHandoff ?? undefined}
        />
      )}
    </>
  );
}

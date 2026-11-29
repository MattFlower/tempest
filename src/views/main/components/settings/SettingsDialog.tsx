// ============================================================
// SettingsDialog — global application settings with tabs.
// Tabs: General (editor), Remote (HTTP server control).
// ============================================================

import { useState, useEffect, useRef, useMemo } from "react";
import QRCode from "qrcode";
import type {
  AppConfig,
  DefaultWorkspacePaneKind,
  EditorSaveActionsConfig,
  FormattingConfig,
  NetworkInterface,
  PerformanceLoggingConfig,
} from "../../../../shared/ipc-types";
import { DEFAULT_WORKSPACE_PANE_KIND } from "../../../../shared/ipc-types";
import { api } from "../../state/rpc-client";
import { useStore } from "../../state/store";
import { useOverlay } from "../../state/useOverlay";
import { applyTheme } from "../../state/theme";
import {
  resolveNotificationsConfig,
  type NotificationsConfig,
} from "../../../../shared/attention-types";
import { KeybindingsTab } from "./KeybindingsTab";
import { FormattingTab } from "./FormattingTab";
import { NotificationsTab } from "./NotificationsTab";
import {
  DEFAULT_PANE_OPTIONS,
  getDefaultPaneOption,
  isDefaultWorkspacePaneKind,
} from "../../models/default-pane";

type Tab = "general" | "notifications" | "remote" | "tools" | "appearance" | "pi" | "codex" | "antigravity" | "lsp" | "diagnostics" | "formatting" | "keybindings";

const DEFAULT_PERF_LOGGING: Required<PerformanceLoggingConfig> = {
  enabled: false,
  slowTaskThresholdMs: 500,
  eventLoopLagThresholdMs: 200,
};

function isSameKeybindings(
  a: Record<string, string | null> | undefined,
  b: Record<string, string | null>,
): boolean {
  const aKeys = Object.keys(a ?? {});
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  for (const k of bKeys) {
    if (!a || a[k] !== b[k]) return false;
  }
  return true;
}

export function SettingsDialog() {
  useOverlay();
  const toggleSettingsDialog = useStore((s) => s.toggleSettingsDialog);
  const initialTab = useStore((s) => s.settingsDialogInitialTab);
  const setHttpServerStatus = useStore((s) => s.setHttpServerStatus);

  const [config, setConfig] = useState<AppConfig | null>(null);
  const [activeTab, setActiveTab] = useState<Tab>(initialTab);

  // General tab state
  const [editor, setEditor] = useState<"nvim" | "monaco">("nvim");
  const [vimMode, setVimMode] = useState(false);
  const [subscriptionQuotasDisabled, setSubscriptionQuotasDisabled] = useState(false);
  const [keepSessionsOnQuit, setKeepSessionsOnQuit] = useState(true);
  const [defaultPaneKind, setDefaultPaneKind] = useState<DefaultWorkspacePaneKind>(
    DEFAULT_WORKSPACE_PANE_KIND,
  );

  // Notifications tab state
  const [notifications, setNotifications] = useState<NotificationsConfig | undefined>(undefined);
  const touchedNotificationKeysRef = useRef<Set<keyof NotificationsConfig>>(new Set());
  const handleNotificationsChange = (next: NotificationsConfig) => {
    const prev = resolveNotificationsConfig(notifications);
    for (const key of Object.keys(next) as Array<keyof NotificationsConfig>) {
      if (JSON.stringify(prev[key]) !== JSON.stringify(next[key])) {
        touchedNotificationKeysRef.current.add(key);
      }
    }
    setNotifications(next);
  };

  // Appearance tab state
  const [theme, setTheme] = useState<"dark" | "light">("dark");

  // MCP Tools tab state
  const [showWebpage, setShowWebpage] = useState(true);
  const [showMermaidDiagram, setShowMermaidDiagram] = useState(true);
  const [showMarkdown, setShowMarkdown] = useState(true);
  const [agentControl, setAgentControl] = useState(true);

  // LSP tab state
  const [lspDisabled, setLspDisabled] = useState(false);

  // Diagnostics tab state
  const [perfLoggingEnabled, setPerfLoggingEnabled] = useState(false);
  const [perfSlowTaskThresholdMs, setPerfSlowTaskThresholdMs] = useState(
    DEFAULT_PERF_LOGGING.slowTaskThresholdMs,
  );
  const [perfEventLoopLagThresholdMs, setPerfEventLoopLagThresholdMs] = useState(
    DEFAULT_PERF_LOGGING.eventLoopLagThresholdMs,
  );
  const [perfLogPath, setPerfLogPath] = useState("");

  // Formatting tab state — kept as the same shapes that go to disk so
  // load/save are a direct round-trip with no flattening.
  const [formatting, setFormatting] = useState<FormattingConfig | undefined>(undefined);
  const [editorSaveActions, setEditorSaveActions] = useState<EditorSaveActionsConfig | undefined>(undefined);

  // Keybindings tab state — map of commandId → override (string or null for unbound).
  // Missing entries fall back to the command's default keybinding.
  const [keybindings, setKeybindings] = useState<Record<string, string | null>>({});

  // Remote tab state
  const [httpEnabled, setHttpEnabled] = useState(false);
  const [httpPort, setHttpPort] = useState(7778);
  const [httpHostname, setHttpHostname] = useState("127.0.0.1");
  const [httpToken, setHttpToken] = useState("");
  const [httpPlanMode, setHttpPlanMode] = useState(false);
  const [httpAllowTerminalConnect, setHttpAllowTerminalConnect] = useState(false);
  const [httpAllowTerminalWrite, setHttpAllowTerminalWrite] = useState(false);
  const [serverRunning, setServerRunning] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);
  const [networkInterfaces, setNetworkInterfaces] = useState<NetworkInterface[]>([]);
  const [copied, setCopied] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    api.getConfig().then((cfg: AppConfig) => {
      setConfig(cfg);
      setEditor(cfg.editor === "monaco" ? "monaco" : "nvim");
      setVimMode(cfg.monacoVimMode ?? false);
      setDefaultPaneKind(getDefaultPaneOption(cfg.defaultPaneKind).kind);
      setTheme(cfg.theme ?? "dark");
      setHttpPlanMode(cfg.httpDefaultPlanMode ?? false);
      setHttpAllowTerminalConnect(cfg.httpAllowTerminalConnect ?? false);
      setHttpAllowTerminalWrite(cfg.httpAllowTerminalWrite ?? false);
      setShowWebpage(cfg.mcpTools?.showWebpage !== false);
      setShowMermaidDiagram(cfg.mcpTools?.showMermaidDiagram !== false);
      setShowMarkdown(cfg.mcpTools?.showMarkdown !== false);
      setAgentControl(cfg.mcpTools?.agentControl !== false);
      setLspDisabled(cfg.lspDisabled ?? false);
      setSubscriptionQuotasDisabled(cfg.subscriptionQuotasDisabled ?? false);
      setKeepSessionsOnQuit((cfg.sessionsOnQuit ?? "keep") === "keep");
      setPerfLoggingEnabled(cfg.performanceLogging?.enabled ?? false);
      setPerfSlowTaskThresholdMs(
        cfg.performanceLogging?.slowTaskThresholdMs ??
          DEFAULT_PERF_LOGGING.slowTaskThresholdMs,
      );
      setPerfEventLoopLagThresholdMs(
        cfg.performanceLogging?.eventLoopLagThresholdMs ??
          DEFAULT_PERF_LOGGING.eventLoopLagThresholdMs,
      );
      setFormatting(cfg.formatting);
      setEditorSaveActions(cfg.editorSaveActions);
      setNotifications(cfg.notifications);
      setKeybindings(cfg.keybindings ?? {});
      if (cfg.httpServer) {
        setHttpEnabled(cfg.httpServer.enabled);
        setHttpPort(cfg.httpServer.port);
        setHttpHostname(cfg.httpServer.hostname || "127.0.0.1");
        setHttpToken(cfg.httpServer.token || "");
      }
    });
    api.getHttpServerStatus().then((status: any) => {
      setServerRunning(status.running);
      if (status.running) {
        if (status.port) setHttpPort(status.port);
        if (status.hostname) setHttpHostname(status.hostname);
        if (status.token) setHttpToken(status.token);
      }
      if (status.error) setServerError(status.error);
    });
    api.getNetworkInterfaces().then((ifaces: NetworkInterface[]) => {
      setNetworkInterfaces(ifaces);
    });
    api.getPerformanceLogPath().then((path: string) => {
      setPerfLogPath(path);
    });
  }, []);

  const handleSave = async () => {
    if (!config) return;
    setSaving(true);

    const latestNotifications =
      useStore.getState().config?.notifications ?? config.notifications;
    let mergedNotifications = latestNotifications;
    if (notifications && touchedNotificationKeysRef.current.size > 0) {
      mergedNotifications = { ...latestNotifications };
      for (const key of touchedNotificationKeysRef.current) {
        (mergedNotifications as Record<string, unknown>)[key] = notifications[key];
      }
    }

    const updated: AppConfig = {
      ...config,
      editor,
      defaultPaneKind,
      monacoVimMode: vimMode,
      theme,
      httpDefaultPlanMode: httpPlanMode,
      httpAllowTerminalConnect,
      httpAllowTerminalWrite,
      mcpTools: { showWebpage, showMermaidDiagram, showMarkdown, agentControl },
      lspDisabled,
      subscriptionQuotasDisabled,
      sessionsOnQuit: keepSessionsOnQuit ? "keep" : "stop",
      performanceLogging: {
        enabled: perfLoggingEnabled,
        slowTaskThresholdMs: perfSlowTaskThresholdMs,
        eventLoopLagThresholdMs: perfEventLoopLagThresholdMs,
      },
      formatting,
      editorSaveActions,
      notifications: mergedNotifications,
      httpServer: {
        enabled: httpEnabled,
        port: httpPort,
        hostname: httpHostname,
        token: httpToken,
      },
      keybindings,
    };

    await api.saveConfig(updated);

    // Apply theme immediately and update store
    applyTheme(theme);
    useStore.getState().setConfig(updated);

    // Start or stop the HTTP server based on the toggle
    if (httpEnabled && !serverRunning) {
      const result = await api.startHttpServer({
        enabled: true,
        port: httpPort,
        hostname: httpHostname,
        token: httpToken,
      });
      setHttpToken(result.token);
      if (result.error) {
        setServerError(result.error);
        setServerRunning(false);
        setHttpServerStatus(false, result.error);
        setSaving(false);
        return;
      }
      setServerError(null);
      setServerRunning(true);
      setHttpServerStatus(true);
    } else if (httpEnabled && serverRunning) {
      // Restart with new settings
      await api.stopHttpServer();
      const result = await api.startHttpServer({
        enabled: true,
        port: httpPort,
        hostname: httpHostname,
        token: httpToken,
      });
      setHttpToken(result.token);
      if (result.error) {
        setServerError(result.error);
        setServerRunning(false);
        setHttpServerStatus(false, result.error);
        setSaving(false);
        return;
      }
      setServerError(null);
      setServerRunning(true);
      setHttpServerStatus(true);
    } else if (!httpEnabled && serverRunning) {
      await api.stopHttpServer();
      setServerRunning(false);
      setServerError(null);
      setHttpServerStatus(false);
    }

    setSaving(false);
    toggleSettingsDialog();
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      toggleSettingsDialog();
    }
    if (e.key === "s" && e.metaKey) {
      e.preventDefault();
      handleSave();
    }
  };

  const isDirty = config
    ? (config.editor ?? "nvim") !== editor ||
      (config.defaultPaneKind ?? DEFAULT_WORKSPACE_PANE_KIND) !== defaultPaneKind ||
      (config.monacoVimMode ?? false) !== vimMode ||
      (config.theme ?? "dark") !== theme ||
      (config.httpDefaultPlanMode ?? false) !== httpPlanMode ||
      (config.httpAllowTerminalConnect ?? false) !== httpAllowTerminalConnect ||
      (config.httpAllowTerminalWrite ?? false) !== httpAllowTerminalWrite ||
      (config.mcpTools?.showWebpage !== false) !== showWebpage ||
      (config.mcpTools?.showMermaidDiagram !== false) !== showMermaidDiagram ||
      (config.mcpTools?.showMarkdown !== false) !== showMarkdown ||
      (config.mcpTools?.agentControl !== false) !== agentControl ||
      (config.lspDisabled ?? false) !== lspDisabled ||
      (config.subscriptionQuotasDisabled ?? false) !== subscriptionQuotasDisabled ||
      ((config.sessionsOnQuit ?? "keep") === "keep") !== keepSessionsOnQuit ||
      (config.performanceLogging?.enabled ?? false) !== perfLoggingEnabled ||
      (config.performanceLogging?.slowTaskThresholdMs ?? DEFAULT_PERF_LOGGING.slowTaskThresholdMs) !== perfSlowTaskThresholdMs ||
      (config.performanceLogging?.eventLoopLagThresholdMs ?? DEFAULT_PERF_LOGGING.eventLoopLagThresholdMs) !== perfEventLoopLagThresholdMs ||
      JSON.stringify(config.formatting ?? null) !== JSON.stringify(formatting ?? null) ||
      JSON.stringify(config.editorSaveActions ?? null) !== JSON.stringify(editorSaveActions ?? null) ||
      JSON.stringify(config.notifications ?? null) !== JSON.stringify(notifications ?? null) ||
      (config.httpServer?.enabled ?? false) !== httpEnabled ||
      (config.httpServer?.port ?? 7778) !== httpPort ||
      (config.httpServer?.hostname ?? "127.0.0.1") !== httpHostname ||
      (config.httpServer?.token ?? "") !== httpToken ||
      !isSameKeybindings(config.keybindings, keybindings)
    : false;

  const handleGenerateToken = () => {
    const bytes = new Uint8Array(32);
    crypto.getRandomValues(bytes);
    const token = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
    setHttpToken(token);
  };

  // Compute the display host for URL — if listening on 0.0.0.0, use the first real interface
  const displayHost = useMemo(() => {
    if (httpHostname === "0.0.0.0") {
      const firstIface = networkInterfaces.find((i) => i.family === "IPv4");
      return firstIface?.address ?? "localhost";
    }
    return httpHostname;
  }, [httpHostname, networkInterfaces]);

  const serverUrl = `http://${displayHost}:${httpPort}/?token=${httpToken}`;

  const handleCopyUrl = () => {
    navigator.clipboard.writeText(serverUrl);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center"
      style={{ backgroundColor: "rgba(0,0,0,0.6)" }}
      onClick={toggleSettingsDialog}
    >
      <div
        className="flex flex-col rounded-xl shadow-2xl overflow-hidden"
        style={{
          backgroundColor: "var(--ctp-base)",
          border: "1px solid var(--ctp-surface0)",
          width: 676,
          maxHeight: "85vh",
        }}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={handleKeyDown}
      >
        {/* Title */}
        <div
          className="text-center py-4"
          style={{ borderBottom: "1px solid var(--ctp-surface0)" }}
        >
          <h2
            className="text-base font-bold"
            style={{ color: "var(--ctp-text)" }}
          >
            Settings
          </h2>
        </div>

        {/* Tabs */}
        <div
          className="flex flex-wrap px-4 pt-2 gap-1"
          style={{ borderBottom: "1px solid var(--ctp-surface0)" }}
        >
          <TabButton
            label="General"
            active={activeTab === "general"}
            onClick={() => setActiveTab("general")}
          />
          <TabButton
            label="Notifications"
            active={activeTab === "notifications"}
            onClick={() => setActiveTab("notifications")}
          />
          <TabButton
            label="Appearance"
            active={activeTab === "appearance"}
            onClick={() => setActiveTab("appearance")}
          />
          <TabButton
            label="Remote"
            active={activeTab === "remote"}
            onClick={() => setActiveTab("remote")}
          />
          <TabButton
            label="MCP Tools"
            active={activeTab === "tools"}
            onClick={() => setActiveTab("tools")}
          />
          <TabButton
            label="Pi"
            active={activeTab === "pi"}
            onClick={() => setActiveTab("pi")}
          />
          <TabButton
            label="Codex"
            active={activeTab === "codex"}
            onClick={() => setActiveTab("codex")}
          />
          <TabButton
            label="Antigravity"
            active={activeTab === "antigravity"}
            onClick={() => setActiveTab("antigravity")}
          />
          <TabButton
            label="LSP"
            active={activeTab === "lsp"}
            onClick={() => setActiveTab("lsp")}
          />
          <TabButton
            label="Diagnostics"
            active={activeTab === "diagnostics"}
            onClick={() => setActiveTab("diagnostics")}
          />
          <TabButton
            label="Formatting"
            active={activeTab === "formatting"}
            onClick={() => setActiveTab("formatting")}
          />
          <TabButton
            label="Keybindings"
            active={activeTab === "keybindings"}
            onClick={() => setActiveTab("keybindings")}
          />
        </div>

        {!config ? (
          <div
            className="text-center text-sm py-8"
            style={{ color: "var(--ctp-overlay1)" }}
          >
            Loading...
          </div>
        ) : (
          <div className="flex flex-col gap-4 p-5 overflow-y-auto">
            {activeTab === "general" && (
              <GeneralTab
                editor={editor}
                setEditor={setEditor}
                defaultPaneKind={defaultPaneKind}
                setDefaultPaneKind={setDefaultPaneKind}
                vimMode={vimMode}
                setVimMode={setVimMode}
                subscriptionQuotasDisabled={subscriptionQuotasDisabled}
                setSubscriptionQuotasDisabled={setSubscriptionQuotasDisabled}
                keepSessionsOnQuit={keepSessionsOnQuit}
                setKeepSessionsOnQuit={setKeepSessionsOnQuit}
              />
            )}
            {activeTab === "notifications" && (
              <NotificationsTab
                notifications={notifications}
                setNotifications={handleNotificationsChange}
              />
            )}
            {activeTab === "appearance" && (
              <AppearanceTab theme={theme} setTheme={setTheme} />
            )}
            {activeTab === "tools" && (
              <McpToolsTab
                showWebpage={showWebpage}
                setShowWebpage={setShowWebpage}
                showMermaidDiagram={showMermaidDiagram}
                setShowMermaidDiagram={setShowMermaidDiagram}
                showMarkdown={showMarkdown}
                setShowMarkdown={setShowMarkdown}
                agentControl={agentControl}
                setAgentControl={setAgentControl}
              />
            )}
            {activeTab === "pi" && <AgentEnvVarsTab agent="pi" />}
            {activeTab === "codex" && <AgentEnvVarsTab agent="codex" />}
            {activeTab === "antigravity" && <AgentEnvVarsTab agent="antigravity" />}
            {activeTab === "lsp" && (
              <LspTab disabled={lspDisabled} setDisabled={setLspDisabled} />
            )}
            {activeTab === "diagnostics" && (
              <DiagnosticsTab
                enabled={perfLoggingEnabled}
                setEnabled={setPerfLoggingEnabled}
                slowTaskThresholdMs={perfSlowTaskThresholdMs}
                setSlowTaskThresholdMs={setPerfSlowTaskThresholdMs}
                eventLoopLagThresholdMs={perfEventLoopLagThresholdMs}
                setEventLoopLagThresholdMs={setPerfEventLoopLagThresholdMs}
                logPath={perfLogPath}
              />
            )}
            {activeTab === "formatting" && (
              <FormattingTab
                formatting={formatting}
                setFormatting={setFormatting}
                saveActions={editorSaveActions}
                setSaveActions={setEditorSaveActions}
              />
            )}
            {activeTab === "keybindings" && (
              <KeybindingsTab
                keybindings={keybindings}
                setKeybindings={setKeybindings}
              />
            )}
            {activeTab === "remote" && (
              <RemoteTab
                enabled={httpEnabled}
                setEnabled={setHttpEnabled}
                port={httpPort}
                setPort={setHttpPort}
                hostname={httpHostname}
                setHostname={setHttpHostname}
                token={httpToken}
                onGenerateToken={handleGenerateToken}
                networkInterfaces={networkInterfaces}
                serverRunning={serverRunning}
                serverError={serverError}
                serverUrl={serverUrl}
                onCopyUrl={handleCopyUrl}
                copied={copied}
                planMode={httpPlanMode}
                setPlanMode={setHttpPlanMode}
                allowTerminalConnect={httpAllowTerminalConnect}
                setAllowTerminalConnect={setHttpAllowTerminalConnect}
                allowTerminalWrite={httpAllowTerminalWrite}
                setAllowTerminalWrite={setHttpAllowTerminalWrite}
              />
            )}
          </div>
        )}

        {/* Buttons */}
        <div
          className="flex justify-end gap-2 px-5 py-3"
          style={{ borderTop: "1px solid var(--ctp-surface0)" }}
        >
          <button
            onClick={toggleSettingsDialog}
            className="px-3 py-1.5 rounded text-sm transition-colors"
            style={{ color: "var(--ctp-overlay1)" }}
          >
            Cancel
          </button>
          <button
            onClick={handleSave}
            disabled={saving || !config}
            className="px-3 py-1.5 rounded text-sm font-semibold transition-opacity"
            style={{
              backgroundColor:
                isDirty && !saving ? "var(--ctp-blue)" : "var(--ctp-surface1)",
              color:
                isDirty && !saving ? "var(--ctp-base)" : "var(--ctp-overlay0)",
              cursor: saving ? "not-allowed" : "pointer",
            }}
          >
            {saving ? "Saving..." : "Save"}
          </button>
        </div>
      </div>
    </div>
  );
}

// --- Tab Button ---

function TabButton({
  label,
  active,
  onClick,
}: {
  label: string;
  active: boolean;
  onClick: () => void;
}) {
  return (
    <button
      onClick={onClick}
      className="px-4 py-2 text-sm font-medium transition-colors"
      style={{
        color: active ? "var(--ctp-blue)" : "var(--ctp-overlay0)",
        borderBottom: active ? "2px solid var(--ctp-blue)" : "2px solid transparent",
        marginBottom: "-1px",
      }}
    >
      {label}
    </button>
  );
}

// --- General Tab ---

function GeneralTab({
  editor,
  setEditor,
  defaultPaneKind,
  setDefaultPaneKind,
  vimMode,
  setVimMode,
  subscriptionQuotasDisabled,
  setSubscriptionQuotasDisabled,
  keepSessionsOnQuit,
  setKeepSessionsOnQuit,
}: {
  editor: "nvim" | "monaco";
  setEditor: (v: "nvim" | "monaco") => void;
  defaultPaneKind: DefaultWorkspacePaneKind;
  setDefaultPaneKind: (v: DefaultWorkspacePaneKind) => void;
  vimMode: boolean;
  setVimMode: (v: boolean) => void;
  subscriptionQuotasDisabled: boolean;
  setSubscriptionQuotasDisabled: (v: boolean) => void;
  keepSessionsOnQuit: boolean;
  setKeepSessionsOnQuit: (v: boolean) => void;
}) {
  return (
    <>
      {/* Default Editor */}
      <div className="flex flex-col gap-2">
        <label
          className="text-[11px] font-semibold"
          style={{ color: "var(--ctp-subtext0)" }}
        >
          Default File Editor
        </label>
        <p className="text-[11px]" style={{ color: "var(--ctp-overlay0)" }}>
          Choose which editor opens when you select a file.
        </p>
        <div
          className="flex rounded-lg overflow-hidden"
          style={{ border: "1px solid var(--ctp-surface1)" }}
        >
          <button
            onClick={() => setEditor("nvim")}
            className="flex-1 py-2 text-sm font-medium transition-colors"
            style={{
              backgroundColor:
                editor === "nvim"
                  ? "var(--ctp-surface1)"
                  : "var(--ctp-surface0)",
              color:
                editor === "nvim"
                  ? "var(--ctp-text)"
                  : "var(--ctp-overlay0)",
            }}
          >
            Neovim
          </button>
          <div
            className="w-px"
            style={{ backgroundColor: "var(--ctp-surface1)" }}
          />
          <button
            onClick={() => setEditor("monaco")}
            className="flex-1 py-2 text-sm font-medium transition-colors"
            style={{
              backgroundColor:
                editor === "monaco"
                  ? "var(--ctp-surface1)"
                  : "var(--ctp-surface0)",
              color:
                editor === "monaco"
                  ? "var(--ctp-text)"
                  : "var(--ctp-overlay0)",
            }}
          >
            Monaco
          </button>
        </div>
      </div>

      {/* Default Workspace Pane */}
      <div className="flex flex-col gap-2">
        <label
          className="text-[11px] font-semibold"
          style={{ color: "var(--ctp-subtext0)" }}
        >
          Default Workspace Pane
        </label>
        <p className="text-[11px]" style={{ color: "var(--ctp-overlay0)" }}>
          Choose the pane type shown when a new workspace has no saved layout.
        </p>
        <select
          value={defaultPaneKind}
          onChange={(e) => {
            if (isDefaultWorkspacePaneKind(e.target.value)) {
              setDefaultPaneKind(e.target.value);
            }
          }}
          className="w-full rounded-md px-3 py-2 text-sm outline-none"
          style={{
            backgroundColor: "var(--ctp-surface0)",
            color: "var(--ctp-text)",
            border: "1px solid var(--ctp-surface1)",
          }}
        >
          {DEFAULT_PANE_OPTIONS.map((option) => (
            <option key={option.kind} value={option.kind}>
              {option.label}
            </option>
          ))}
        </select>
        <p className="text-[11px]" style={{ color: "var(--ctp-overlay0)" }}>
          {getDefaultPaneOption(defaultPaneKind).description}
        </p>
      </div>

      {/* Vim Mode */}
      <div className="flex items-center justify-between gap-3 py-1">
        <div className="flex flex-col gap-0.5">
          <label
            className="text-[11px] font-semibold"
            style={{ color: "var(--ctp-subtext0)" }}
          >
            Vim Keybindings
          </label>
          <p className="text-[11px]" style={{ color: "var(--ctp-overlay0)" }}>
            Enable vim keybindings in the Monaco editor.
          </p>
        </div>
        <ToggleSwitch value={vimMode} onChange={setVimMode} />
      </div>

      {/* Subscription Quotas */}
      <div className="flex items-center justify-between gap-3 py-1">
        <div className="flex flex-col gap-0.5">
          <label
            className="text-[11px] font-semibold"
            style={{ color: "var(--ctp-subtext0)" }}
          >
            Subscription Quotas
          </label>
          <p className="text-[11px]" style={{ color: "var(--ctp-overlay0)" }}>
            Poll Claude, Codex, and Antigravity every 5 minutes and show quota usage in the footer.
          </p>
        </div>
        <ToggleSwitch
          value={!subscriptionQuotasDisabled}
          onChange={(enabled) => setSubscriptionQuotasDisabled(!enabled)}
        />
      </div>
      <div className="flex items-center justify-between gap-3 py-1">
        <div className="flex flex-col gap-0.5">
          <label
            className="text-[11px] font-semibold"
            style={{ color: "var(--ctp-subtext0)" }}
          >
            Keep Sessions Running on Quit
          </label>
          <p className="text-[11px]" style={{ color: "var(--ctp-overlay0)" }}>
            Terminals and agents keep running in the background when Tempest quits, and reattach the next time it opens. Turn off to stop them on quit. The Tempest menu has both kinds of Quit regardless of this setting.
          </p>
        </div>
        <ToggleSwitch value={keepSessionsOnQuit} onChange={setKeepSessionsOnQuit} />
      </div>
    </>
  );
}

// --- Appearance Tab ---

function AppearanceTab({
  theme,
  setTheme,
}: {
  theme: "dark" | "light";
  setTheme: (v: "dark" | "light") => void;
}) {
  return (
    <>
      <div className="flex flex-col gap-2">
        <label
          className="text-[11px] font-semibold"
          style={{ color: "var(--ctp-subtext0)" }}
        >
          Theme
        </label>
        <p className="text-[11px]" style={{ color: "var(--ctp-overlay0)" }}>
          Choose between dark and light appearance.
        </p>
        <div
          className="flex rounded-lg overflow-hidden"
          style={{ border: "1px solid var(--ctp-surface1)" }}
        >
          <button
            onClick={() => setTheme("dark")}
            className="flex-1 py-2 text-sm font-medium transition-colors"
            style={{
              backgroundColor:
                theme === "dark"
                  ? "var(--ctp-surface1)"
                  : "var(--ctp-surface0)",
              color:
                theme === "dark"
                  ? "var(--ctp-text)"
                  : "var(--ctp-overlay0)",
            }}
          >
            Dark
          </button>
          <div
            className="w-px"
            style={{ backgroundColor: "var(--ctp-surface1)" }}
          />
          <button
            onClick={() => setTheme("light")}
            className="flex-1 py-2 text-sm font-medium transition-colors"
            style={{
              backgroundColor:
                theme === "light"
                  ? "var(--ctp-surface1)"
                  : "var(--ctp-surface0)",
              color:
                theme === "light"
                  ? "var(--ctp-text)"
                  : "var(--ctp-overlay0)",
            }}
          >
            Light
          </button>
        </div>
      </div>
    </>
  );
}

// --- Remote Tab ---

function RemoteTab({
  enabled,
  setEnabled,
  port,
  setPort,
  hostname,
  setHostname,
  token,
  onGenerateToken,
  networkInterfaces,
  serverRunning,
  serverError,
  serverUrl,
  onCopyUrl,
  copied,
  planMode,
  setPlanMode,
  allowTerminalConnect,
  setAllowTerminalConnect,
  allowTerminalWrite,
  setAllowTerminalWrite,
}: {
  enabled: boolean;
  setEnabled: (v: boolean) => void;
  port: number;
  setPort: (v: number) => void;
  hostname: string;
  setHostname: (v: string) => void;
  token: string;
  onGenerateToken: () => void;
  networkInterfaces: NetworkInterface[];
  serverRunning: boolean;
  serverError: string | null;
  serverUrl: string;
  onCopyUrl: () => void;
  copied: boolean;
  planMode: boolean;
  setPlanMode: (v: boolean) => void;
  allowTerminalConnect: boolean;
  setAllowTerminalConnect: (v: boolean) => void;
  allowTerminalWrite: boolean;
  setAllowTerminalWrite: (v: boolean) => void;
}) {
  // Build address options
  const addressOptions = useMemo(() => {
    const opts: { label: string; value: string }[] = [
      { label: "Localhost only (127.0.0.1)", value: "127.0.0.1" },
      { label: "All interfaces (0.0.0.0)", value: "0.0.0.0" },
    ];
    for (const iface of networkInterfaces) {
      opts.push({
        label: `${iface.name} (${iface.address})`,
        value: iface.address,
      });
    }
    return opts;
  }, [networkInterfaces]);

  return (
    <>
      <p className="text-[11px]" style={{ color: "var(--ctp-overlay0)" }}>
        Start an HTTP server to control Tempest remotely from a browser or phone.
      </p>

      {/* Enable toggle */}
      <div className="flex items-center justify-between gap-3 py-1">
        <div className="flex flex-col gap-0.5">
          <label
            className="text-[11px] font-semibold"
            style={{ color: "var(--ctp-subtext0)" }}
          >
            Enable Remote Server
          </label>
          <p className="text-[11px]" style={{ color: "var(--ctp-overlay0)" }}>
            {serverRunning ? (
              <span style={{ color: "var(--ctp-green)" }}>Running</span>
            ) : serverError ? (
              <span style={{ color: "var(--ctp-red)" }}>Error</span>
            ) : (
              "Not running"
            )}
          </p>
        </div>
        <ToggleSwitch value={enabled} onChange={setEnabled} />
      </div>

      {serverError && (
        <div
          className="rounded-md px-3 py-2 text-[11px]"
          style={{
            background: "color-mix(in srgb, var(--ctp-red) 15%, transparent)",
            border: "1px solid var(--ctp-red)",
            color: "var(--ctp-red)",
          }}
        >
          {serverError}
        </div>
      )}

      {/* Default Plan Mode */}
      <div className="flex items-center justify-between gap-3 py-1">
        <div className="flex flex-col gap-0.5">
          <label
            className="text-[11px] font-semibold"
            style={{ color: "var(--ctp-subtext0)" }}
          >
            Default Plan Mode
          </label>
          <p className="text-[11px]" style={{ color: "var(--ctp-overlay0)" }}>
            Start new HTTP-created workspaces in plan mode by default.
          </p>
        </div>
        <ToggleSwitch value={planMode} onChange={setPlanMode} />
      </div>

      {/* Allow Terminal Connect */}
      <div className="flex items-center justify-between gap-3 py-1">
        <div className="flex flex-col gap-0.5">
          <label
            className="text-[11px] font-semibold"
            style={{ color: "var(--ctp-subtext0)" }}
          >
            Allow Terminal Connect
          </label>
          <p className="text-[11px]" style={{ color: "var(--ctp-overlay0)" }}>
            Expose a Connect button on the remote dashboard that lets you attach to running terminals in a workspace. View-only by default.
          </p>
        </div>
        <ToggleSwitch
          value={allowTerminalConnect}
          onChange={setAllowTerminalConnect}
        />
      </div>

      {/* Allow Terminal Write */}
      <div
        className="flex items-center justify-between gap-3 py-1"
        style={{ opacity: allowTerminalConnect ? 1 : 0.5 }}
      >
        <div className="flex flex-col gap-0.5">
          <label
            className="text-[11px] font-semibold"
            style={{ color: "var(--ctp-subtext0)" }}
          >
            Allow Terminal Write
          </label>
          <p className="text-[11px]" style={{ color: "var(--ctp-overlay0)" }}>
            When connect is enabled, also let remote viewers send keystrokes and resize events into the shared terminal. Requires Allow Terminal Connect.
          </p>
        </div>
        <ToggleSwitch
          value={allowTerminalConnect && allowTerminalWrite}
          onChange={(v) => {
            if (!allowTerminalConnect) return;
            setAllowTerminalWrite(v);
          }}
        />
      </div>

      {/* Listen Address */}
      <div className="flex flex-col gap-1">
        <label
          className="text-[11px] font-semibold"
          style={{ color: "var(--ctp-subtext0)" }}
        >
          Listen Address
        </label>
        <select
          value={hostname}
          onChange={(e) => setHostname(e.target.value)}
          className="rounded-md px-3 py-1.5 text-sm"
          style={{
            backgroundColor: "var(--ctp-surface0)",
            color: "var(--ctp-text)",
            border: "1px solid var(--ctp-surface1)",
            outline: "none",
          }}
        >
          {addressOptions.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </select>
      </div>

      {/* Port */}
      <div className="flex flex-col gap-1">
        <label
          className="text-[11px] font-semibold"
          style={{ color: "var(--ctp-subtext0)" }}
        >
          Port
        </label>
        <input
          type="number"
          min={1024}
          max={65535}
          value={port}
          onChange={(e) => {
            const parsed = parseInt(e.target.value, 10);
            if (!Number.isFinite(parsed)) {
              setPort(7778);
              return;
            }
            setPort(Math.min(65535, Math.max(1024, parsed)));
          }}
          className="rounded-md px-3 py-1.5 text-sm w-28"
          style={{
            backgroundColor: "var(--ctp-surface0)",
            color: "var(--ctp-text)",
            border: "1px solid var(--ctp-surface1)",
            outline: "none",
          }}
        />
      </div>

      {/* Token */}
      <div className="flex flex-col gap-1">
        <label
          className="text-[11px] font-semibold"
          style={{ color: "var(--ctp-subtext0)" }}
        >
          Access Token
        </label>
        <div className="flex gap-2 items-center">
          <input
            type="text"
            value={token}
            readOnly
            className="flex-1 rounded-md px-3 py-1.5 text-[11px] font-mono"
            style={{
              backgroundColor: "var(--ctp-surface0)",
              color: "var(--ctp-subtext0)",
              border: "1px solid var(--ctp-surface1)",
              outline: "none",
            }}
            onClick={(e) => (e.target as HTMLInputElement).select()}
          />
          <button
            onClick={onGenerateToken}
            className="px-3 py-1.5 rounded-md text-[11px] font-medium whitespace-nowrap"
            style={{
              backgroundColor: "var(--ctp-surface1)",
              color: "var(--ctp-text)",
            }}
          >
            Generate
          </button>
        </div>
      </div>

      {/* URL + Copy */}
      {token && (
        <div className="flex flex-col gap-2">
          <label
            className="text-[11px] font-semibold"
            style={{ color: "var(--ctp-subtext0)" }}
          >
            Server URL
          </label>
          <div className="flex gap-2 items-center">
            <div
              className="flex-1 rounded-md px-3 py-1.5 text-[11px] font-mono truncate"
              style={{
                backgroundColor: "var(--ctp-surface0)",
                color: "var(--ctp-subtext0)",
                border: "1px solid var(--ctp-surface1)",
              }}
              title={serverUrl}
            >
              {serverUrl}
            </div>
            <button
              onClick={onCopyUrl}
              className="px-3 py-1.5 rounded-md text-[11px] font-medium whitespace-nowrap"
              style={{
                backgroundColor: copied
                  ? "var(--ctp-green)"
                  : "var(--ctp-surface1)",
                color: copied ? "var(--ctp-base)" : "var(--ctp-text)",
              }}
            >
              {copied ? "Copied!" : "Copy"}
            </button>
          </div>

          {/* QR Code */}
          <div className="flex flex-col items-center gap-2 pt-2">
            <label
              className="text-[11px] font-semibold"
              style={{ color: "var(--ctp-subtext0)" }}
            >
              Scan to open on your phone
            </label>
            <QRCodeCanvas text={serverUrl} />
          </div>
        </div>
      )}
    </>
  );
}

// --- Agent Env Vars Tab (Pi / Codex / Antigravity) ---

const ENV_VAR_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

type AgentEnvKind = "pi" | "codex" | "antigravity";

function AgentEnvVarsTab({ agent }: { agent: AgentEnvKind }) {
  const [names, setNames] = useState<string[] | null>(null);
  const [newName, setNewName] = useState("");
  const [newValue, setNewValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [replacing, setReplacing] = useState<string | null>(null);
  const [replaceValue, setReplaceValue] = useState("");

  const apiBindings =
    agent === "codex"
      ? {
          list: api.listCodexEnvVarNames,
          set: api.setCodexEnvVar,
          del: api.deleteCodexEnvVar,
        }
      : agent === "antigravity"
      ? {
          list: api.listAntigravityEnvVarNames,
          set: api.setAntigravityEnvVar,
          del: api.deleteAntigravityEnvVar,
        }
      : {
          list: api.listPiEnvVarNames,
          set: api.setPiEnvVar,
          del: api.deletePiEnvVar,
        };
  const agentLabel = agent === "codex" ? "Codex" : agent === "antigravity" ? "Antigravity" : "Pi";

  useEffect(() => {
    apiBindings.list().then((result: string[]) => setNames(result));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agent]);

  const handleAdd = async () => {
    const name = newName.trim();
    const value = newValue;
    if (!ENV_VAR_NAME_PATTERN.test(name)) {
      setError("Name must match [A-Za-z_][A-Za-z0-9_]*");
      return;
    }
    if (value.length === 0) {
      setError("Value cannot be empty");
      return;
    }
    setBusy(true);
    setError(null);
    const result = await apiBindings.set(name, value);
    setBusy(false);
    if (!result.success) {
      setError(result.error ?? "Failed to save");
      return;
    }
    const refreshed = await apiBindings.list();
    setNames(refreshed);
    setNewName("");
    setNewValue("");
  };

  const handleReplaceStart = (name: string) => {
    setReplacing(name);
    setReplaceValue("");
    setError(null);
  };

  const handleReplaceCancel = () => {
    setReplacing(null);
    setReplaceValue("");
  };

  const handleReplaceSave = async () => {
    if (replacing === null || replaceValue.length === 0) return;
    setBusy(true);
    setError(null);
    const result = await apiBindings.set(replacing, replaceValue);
    setBusy(false);
    if (!result.success) {
      setError(result.error ?? "Failed to update");
      return;
    }
    setReplacing(null);
    setReplaceValue("");
  };

  const handleDelete = async (name: string) => {
    setBusy(true);
    setError(null);
    const result = await apiBindings.del(name);
    setBusy(false);
    if (!result.success) {
      setError(result.error ?? "Failed to delete");
      return;
    }
    const refreshed = await apiBindings.list();
    setNames(refreshed);
  };

  return (
    <>
      <p className="text-[11px]" style={{ color: "var(--ctp-overlay0)" }}>
        Environment variables passed to the {agentLabel} coding agent at launch.
        Values are stored in the macOS Keychain and are never written to
        configuration files. Changes take effect for new {agentLabel} sessions.
      </p>

      {names === null ? (
        <div className="text-[11px]" style={{ color: "var(--ctp-overlay1)" }}>
          Loading...
        </div>
      ) : (
        <div className="flex flex-col gap-1">
          {names.length === 0 ? (
            <div
              className="text-[11px] italic"
              style={{ color: "var(--ctp-overlay0)" }}
            >
              No env vars configured.
            </div>
          ) : (
            names.map((name) => (
              <div
                key={name}
                className="flex items-center gap-2 rounded-md px-3 py-1.5"
                style={{
                  backgroundColor: "var(--ctp-surface0)",
                  border: "1px solid var(--ctp-surface1)",
                }}
              >
                <span
                  className="flex-1 text-[12px] font-mono"
                  style={{ color: "var(--ctp-text)" }}
                >
                  {name}
                </span>
                {replacing === name ? (
                  <>
                    <input
                      type="password"
                      autoFocus
                      placeholder="new value"
                      value={replaceValue}
                      onChange={(e) => setReplaceValue(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          handleReplaceSave();
                        } else if (e.key === "Escape") {
                          e.preventDefault();
                          handleReplaceCancel();
                        }
                      }}
                      className="rounded-md px-2 py-1 text-[11px] font-mono"
                      style={{
                        backgroundColor: "var(--ctp-base)",
                        color: "var(--ctp-text)",
                        border: "1px solid var(--ctp-surface1)",
                        outline: "none",
                        width: 140,
                      }}
                    />
                    <button
                      onClick={handleReplaceSave}
                      disabled={busy || replaceValue.length === 0}
                      className="px-2 py-1 rounded text-[11px] font-medium"
                      style={{
                        backgroundColor: "var(--ctp-blue)",
                        color: "var(--ctp-base)",
                        cursor:
                          busy || replaceValue.length === 0
                            ? "not-allowed"
                            : "pointer",
                      }}
                    >
                      Save
                    </button>
                    <button
                      onClick={handleReplaceCancel}
                      disabled={busy}
                      className="px-2 py-1 rounded text-[11px] font-medium"
                      style={{
                        backgroundColor: "var(--ctp-surface1)",
                        color: "var(--ctp-overlay1)",
                      }}
                    >
                      Cancel
                    </button>
                  </>
                ) : (
                  <>
                    <span
                      className="text-[11px] font-mono"
                      style={{ color: "var(--ctp-overlay0)" }}
                    >
                      ••••••••
                    </span>
                    <button
                      onClick={() => handleReplaceStart(name)}
                      disabled={busy}
                      className="px-2 py-1 rounded text-[11px] font-medium"
                      style={{
                        backgroundColor: "var(--ctp-surface1)",
                        color: "var(--ctp-text)",
                        cursor: busy ? "not-allowed" : "pointer",
                      }}
                    >
                      Replace
                    </button>
                    <button
                      onClick={() => handleDelete(name)}
                      disabled={busy}
                      className="px-2 py-1 rounded text-[11px] font-medium"
                      style={{
                        backgroundColor: "var(--ctp-surface1)",
                        color: "var(--ctp-red)",
                        cursor: busy ? "not-allowed" : "pointer",
                      }}
                    >
                      Delete
                    </button>
                  </>
                )}
              </div>
            ))
          )}
        </div>
      )}

      <div
        className="flex flex-col gap-2 pt-3"
        style={{ borderTop: "1px solid var(--ctp-surface0)" }}
      >
        <label
          className="text-[11px] font-semibold"
          style={{ color: "var(--ctp-subtext0)" }}
        >
          Add env var
        </label>
        <div className="flex gap-2">
          <input
            type="text"
            placeholder="NAME"
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            className="flex-1 rounded-md px-3 py-1.5 text-[12px] font-mono"
            style={{
              backgroundColor: "var(--ctp-surface0)",
              color: "var(--ctp-text)",
              border: "1px solid var(--ctp-surface1)",
              outline: "none",
            }}
          />
          <input
            type="password"
            placeholder="value"
            value={newValue}
            onChange={(e) => setNewValue(e.target.value)}
            className="flex-1 rounded-md px-3 py-1.5 text-[12px] font-mono"
            style={{
              backgroundColor: "var(--ctp-surface0)",
              color: "var(--ctp-text)",
              border: "1px solid var(--ctp-surface1)",
              outline: "none",
            }}
          />
          <button
            onClick={handleAdd}
            disabled={busy || !newName.trim() || newValue.length === 0}
            className="px-3 py-1.5 rounded-md text-[11px] font-semibold"
            style={{
              backgroundColor:
                !busy && newName.trim() && newValue.length > 0
                  ? "var(--ctp-blue)"
                  : "var(--ctp-surface1)",
              color:
                !busy && newName.trim() && newValue.length > 0
                  ? "var(--ctp-base)"
                  : "var(--ctp-overlay0)",
              cursor:
                busy || !newName.trim() || newValue.length === 0
                  ? "not-allowed"
                  : "pointer",
            }}
          >
            Add
          </button>
        </div>
        {error && (
          <div
            className="rounded-md px-3 py-2 text-[11px]"
            style={{
              background: "color-mix(in srgb, var(--ctp-red) 15%, transparent)",
              border: "1px solid var(--ctp-red)",
              color: "var(--ctp-red)",
            }}
          >
            {error}
          </div>
        )}
      </div>
    </>
  );
}

// --- MCP Tools Tab ---

function McpToolsTab({
  showWebpage,
  setShowWebpage,
  showMermaidDiagram,
  setShowMermaidDiagram,
  showMarkdown,
  setShowMarkdown,
  agentControl,
  setAgentControl,
}: {
  showWebpage: boolean;
  setShowWebpage: (v: boolean) => void;
  showMermaidDiagram: boolean;
  setShowMermaidDiagram: (v: boolean) => void;
  showMarkdown: boolean;
  setShowMarkdown: (v: boolean) => void;
  agentControl: boolean;
  setAgentControl: (v: boolean) => void;
}) {
  return (
    <>
      <p className="text-[11px]" style={{ color: "var(--ctp-overlay0)" }}>
        Configure MCP tools available to coding agent sessions (Claude, Codex, Antigravity).
        Disabling a tool takes effect immediately; newly enabled tools appear in new sessions.
      </p>

      <div className="flex items-center justify-between gap-3 py-1">
        <div className="flex flex-col gap-0.5">
          <label
            className="text-[11px] font-semibold"
            style={{ color: "var(--ctp-subtext0)" }}
          >
            Show Webpage
          </label>
          <p className="text-[11px]" style={{ color: "var(--ctp-overlay0)" }}>
            Allow agents to display HTML content in a browser pane for visual discussions.
          </p>
        </div>
        <ToggleSwitch value={showWebpage} onChange={setShowWebpage} />
      </div>

      <div className="flex items-center justify-between gap-3 py-1">
        <div className="flex flex-col gap-0.5">
          <label
            className="text-[11px] font-semibold"
            style={{ color: "var(--ctp-subtext0)" }}
          >
            Show Mermaid Diagram
          </label>
          <p className="text-[11px]" style={{ color: "var(--ctp-overlay0)" }}>
            Allow agents to render Mermaid diagrams (flowcharts, sequence diagrams, state machines) in a browser pane.
          </p>
        </div>
        <ToggleSwitch value={showMermaidDiagram} onChange={setShowMermaidDiagram} />
      </div>

      <div className="flex items-center justify-between gap-3 py-1">
        <div className="flex flex-col gap-0.5">
          <label
            className="text-[11px] font-semibold"
            style={{ color: "var(--ctp-subtext0)" }}
          >
            Show Markdown
          </label>
          <p className="text-[11px]" style={{ color: "var(--ctp-overlay0)" }}>
            Allow agents to render Markdown (design notes, summaries, code walkthroughs) in a browser pane.
          </p>
        </div>
        <ToggleSwitch value={showMarkdown} onChange={setShowMarkdown} />
      </div>

      <div className="flex items-center justify-between gap-3 py-1">
        <div className="flex flex-col gap-0.5">
          <label
            className="text-[11px] font-semibold"
            style={{ color: "var(--ctp-subtext0)" }}
          >
            Agent Control
          </label>
          <p className="text-[11px]" style={{ color: "var(--ctp-overlay0)" }}>
            Allow agents to list/create workspaces, launch sibling agents, send/reply to messages, wait for completion, and read agent output via MCP (works inside sandboxed shells).
          </p>
        </div>
        <ToggleSwitch value={agentControl} onChange={setAgentControl} />
      </div>
    </>
  );
}

// --- LSP Tab ---

function LspTab({
  disabled,
  setDisabled,
}: {
  disabled: boolean;
  setDisabled: (v: boolean) => void;
}) {
  return (
    <>
      <p className="text-[11px]" style={{ color: "var(--ctp-overlay0)" }}>
        Tempest can run language servers (LSP) in the background to provide
        hover info, go-to-definition, and diagnostics in the Monaco editor.
        Per-repository overrides live in each repository's settings.
      </p>

      <div className="flex items-center justify-between gap-3 py-1">
        <div className="flex flex-col gap-0.5">
          <label
            className="text-[11px] font-semibold"
            style={{ color: "var(--ctp-subtext0)" }}
          >
            Disable LSP Globally
          </label>
          <p className="text-[11px]" style={{ color: "var(--ctp-overlay0)" }}>
            When enabled, no language servers spawn in any workspace. Editing
            still works — you just won't get IntelliSense.
          </p>
        </div>
        <ToggleSwitch value={disabled} onChange={setDisabled} />
      </div>
    </>
  );
}

// --- Diagnostics Tab ---

function DiagnosticsTab({
  enabled,
  setEnabled,
  slowTaskThresholdMs,
  setSlowTaskThresholdMs,
  eventLoopLagThresholdMs,
  setEventLoopLagThresholdMs,
  logPath,
}: {
  enabled: boolean;
  setEnabled: (v: boolean) => void;
  slowTaskThresholdMs: number;
  setSlowTaskThresholdMs: (v: number) => void;
  eventLoopLagThresholdMs: number;
  setEventLoopLagThresholdMs: (v: number) => void;
  logPath: string;
}) {
  const clampThreshold = (raw: string, fallback: number) => {
    const parsed = parseInt(raw, 10);
    if (!Number.isFinite(parsed)) return fallback;
    return Math.min(60_000, Math.max(0, parsed));
  };
  const thresholdsAreDefault =
    slowTaskThresholdMs === DEFAULT_PERF_LOGGING.slowTaskThresholdMs &&
    eventLoopLagThresholdMs === DEFAULT_PERF_LOGGING.eventLoopLagThresholdMs;
  const resetThresholds = () => {
    setSlowTaskThresholdMs(DEFAULT_PERF_LOGGING.slowTaskThresholdMs);
    setEventLoopLagThresholdMs(DEFAULT_PERF_LOGGING.eventLoopLagThresholdMs);
  };

  return (
    <>
      <p className="text-[11px]" style={{ color: "var(--ctp-overlay0)" }}>
        Record slow backend work in release builds without opening developer tools.
      </p>

      <div className="flex items-center justify-between gap-3 py-1">
        <div className="flex flex-col gap-0.5">
          <label
            className="text-[11px] font-semibold"
            style={{ color: "var(--ctp-subtext0)" }}
          >
            Background Performance Log
          </label>
          <p className="text-[11px]" style={{ color: "var(--ctp-overlay0)" }}>
            Writes JSONL entries for slow background tasks and event-loop stalls.
          </p>
        </div>
        <ToggleSwitch value={enabled} onChange={setEnabled} />
      </div>

      <div className="grid grid-cols-2 gap-3">
        <div className="flex flex-col gap-1">
          <label
            className="text-[11px] font-semibold"
            style={{ color: "var(--ctp-subtext0)" }}
          >
            Slow Task Threshold
          </label>
          <div className="flex items-center gap-2">
            <input
              type="number"
              min={0}
              max={60000}
              step={50}
              value={slowTaskThresholdMs}
              onChange={(e) =>
                setSlowTaskThresholdMs(
                  clampThreshold(
                    e.target.value,
                    DEFAULT_PERF_LOGGING.slowTaskThresholdMs,
                  ),
                )
              }
              className="rounded-md px-3 py-1.5 text-sm w-28"
              style={{
                backgroundColor: "var(--ctp-surface0)",
                color: "var(--ctp-text)",
                border: "1px solid var(--ctp-surface1)",
                outline: "none",
              }}
            />
            <span className="text-[11px]" style={{ color: "var(--ctp-overlay0)" }}>
              ms
            </span>
          </div>
        </div>

        <div className="flex flex-col gap-1">
          <label
            className="text-[11px] font-semibold"
            style={{ color: "var(--ctp-subtext0)" }}
          >
            Event Loop Lag Threshold
          </label>
          <div className="flex items-center gap-2">
            <input
              type="number"
              min={0}
              max={60000}
              step={50}
              value={eventLoopLagThresholdMs}
              onChange={(e) =>
                setEventLoopLagThresholdMs(
                  clampThreshold(
                    e.target.value,
                    DEFAULT_PERF_LOGGING.eventLoopLagThresholdMs,
                  ),
                )
              }
              className="rounded-md px-3 py-1.5 text-sm w-28"
              style={{
                backgroundColor: "var(--ctp-surface0)",
                color: "var(--ctp-text)",
                border: "1px solid var(--ctp-surface1)",
                outline: "none",
              }}
            />
            <span className="text-[11px]" style={{ color: "var(--ctp-overlay0)" }}>
              ms
            </span>
          </div>
        </div>
      </div>

      <div className="flex justify-end">
        <button
          onClick={resetThresholds}
          disabled={thresholdsAreDefault}
          className="rounded-md px-3 py-1.5 text-xs font-medium transition-opacity"
          style={{
            backgroundColor: thresholdsAreDefault
              ? "var(--ctp-surface0)"
              : "var(--ctp-surface1)",
            color: thresholdsAreDefault
              ? "var(--ctp-overlay0)"
              : "var(--ctp-text)",
            border: "1px solid var(--ctp-surface1)",
            cursor: thresholdsAreDefault ? "default" : "pointer",
            opacity: thresholdsAreDefault ? 0.65 : 1,
          }}
        >
          Reset Thresholds
        </button>
      </div>

      <div
        className="rounded-md px-3 py-2 text-[11px] break-all"
        style={{
          backgroundColor: "var(--ctp-surface0)",
          border: "1px solid var(--ctp-surface1)",
          color: "var(--ctp-subtext0)",
        }}
      >
        {logPath || "Performance log path unavailable"}
      </div>
    </>
  );
}

// --- Toggle Switch ---

function ToggleSwitch({
  value,
  onChange,
}: {
  value: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <button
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

// --- QR Code Component ---

function QRCodeCanvas({ text }: { text: string }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    QRCode.toCanvas(canvas, text, {
      width: 200,
      margin: 2,
      color: {
        dark: "#1e1e2e",
        light: "#ffffff",
      },
      errorCorrectionLevel: "M",
    }).catch(() => {
      // If QR generation fails, show fallback
      canvas.width = 200;
      canvas.height = 200;
      const ctx = canvas.getContext("2d");
      if (ctx) {
        ctx.fillStyle = "#313244";
        ctx.fillRect(0, 0, 200, 200);
        ctx.fillStyle = "#cdd6f4";
        ctx.font = "12px sans-serif";
        ctx.textAlign = "center";
        ctx.fillText("QR generation failed", 100, 100);
      }
    });
  }, [text]);

  return (
    <canvas
      ref={canvasRef}
      className="rounded-lg"
      style={{ width: 200, height: 200 }}
    />
  );
}

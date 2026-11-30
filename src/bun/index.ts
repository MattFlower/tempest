// ============================================================
// Bun process entry point.
// Creates the main window, wires RPC handlers, sets up menus.
// All 5 streams integrated.
// ============================================================

import { mkdirSync, readFileSync, watch, type FSWatcher } from "node:fs";
import { ActivityState, VCSType } from "../shared/ipc-types";
import { readdir, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { homedir, networkInterfaces } from "node:os";
import Electrobun, { BrowserWindow, BrowserView, ApplicationMenu, Utils, BuildConfig } from "electrobun/main";
import { PtyManager } from "./pty-manager";
import { DaemonBackend, computeDaemonBuild, resolveDaemonScriptPath } from "./pty-daemon-client";
import { daemonDir } from "../daemon/paths";
import { TEMPEST_DIR } from "./config/paths";
import { SessionManager } from "./session-manager";
import { MacKeychain, isValidEnvVarName } from "./keychain";
import { BookmarkManager } from "./browser/bookmark-manager";
import { WorkspaceManager } from "./workspace-manager";
import { filterSessionStateForKnownWorkspaces, SessionStateManager } from "./session-state-manager";
import { ScrollbackStore } from "./scrollback-store";
import { workspacePathForHookCwd } from "./hooks/hook-cwd";
import { HookEventListener, normalizeHookPayload } from "./hooks/hook-event-listener";
import type { HookEvent } from "../shared/ipc-types";
import type { PersistedTerminalRecord } from "./control/control-service";
import { HookSettingsBuilder } from "./hooks/hook-settings-builder";
import { cleanupStaleAntigravityInjectionDirs } from "./hooks/antigravity-hook-config";
import { SessionActivityTracker } from "./hooks/session-activity-tracker";
import { AttentionManager } from "./attention/attention-manager";
import { createMacOSAttentionBridge } from "./native/macos-attention";
import { DEFAULT_NOTIFICATION_SOUND } from "../shared/attention-types";
import { McpHttpServer } from "./mcp/mcp-http-server";
import { isAgentControlMcpToolName } from "./mcp/mcp-agent-control-tools";

import { lookupSessionID, findSessionIDs, lookupPlanPath } from "./session-id-lookup";
import { CodexSessionWatcher } from "./codex-session-watcher";
import { loadConfig, saveConfig as saveConfigFile, defaultConfig } from "./config/app-config";
import { runMigration } from "./config/migrate";
import { PathResolver } from "./config/path-resolver";
import { TempestHttpServer, generateToken, consumePendingData } from "./http-server";
import { RemoteTerminalHub } from "./remote-terminal-hub";
import { ControlService } from "./control/control-service";
import { ControlHttpServer } from "./control/control-server";
import { installCliShim } from "./control/cli-shim";
import { perfTrace } from "./perf-trace";
import { getUsageData } from "./usage/usage-service";
import { getSubscriptionUsage } from "./usage/subscription-service";
import { ScheduledWorkManager } from "./scheduled-work/scheduled-work-manager";
import { HistoryStore } from "./history/history-store";
import { PiHistoryStore } from "./history/pi-history-store";
import { CodexHistoryStore } from "./history/codex-history-store";
import { AntigravityHistoryStore } from "./history/antigravity-history-store";
import { HistoryAggregator } from "./history/history-aggregator";
import {
  readMarkdownFile,
  watchMarkdownFile,
  unwatchMarkdownFile,
  unwatchAll as unwatchAllMarkdown,
} from "./markdown/markdown-service";
import {
  listDir,
  watchDirectoryTree,
  unwatchDirectoryTree,
  unwatchAllDirectoryTrees,
  deletePath,
  createEmptyFile,
  createDirectory,
} from "./file-tree/file-tree-service";
import { buildEditorCommand } from "./editor/editor-command";
import { LspRpc } from "./lsp/lsp-rpc";
import { FormatterService } from "./formatters/formatter-service";
import { getInstalledEditors, openInEditor } from "./editor/open-in";
import { readFileForEditor, writeFileForEditor, resolveModulePath } from "./editor/file-service";
import { readImageFile } from "./editor/image-service";
import { FindInFilesSearcher } from "./find-in-files/searcher";
import { AIContextProvider } from "./ai-context/ai-context-provider";
import { SessionInsightsService } from "./session-insights/session-insights-service";
import { PRMonitor } from "./pr/pr-monitor";
import { lookupPRUrl } from "./pr/pr-url-lookup";
import { getPRDetail, getPRDetailCached, clearPRDetailCache, getWorkspaceMeta, setWorkspaceLastOpened, resolveWorkspaceCreatedAt, resolveSessionPlanPath } from "./pr/pr-detail";
import { getDefaultTitleAndBody, openPR as openPRAction, updatePR as updatePRAction } from "./pr/pr-open";
import {
  addCodeReviewReviewer,
  buildAgentPrompt,
  checkoutPRWorkspace,
  getCodeReviewDetail,
  getCodeReviewDiff,
  getCodeReviewLists,
  markCodeReviewPRReady,
  mergeCodeReviewPR,
  isAgentKind as isCodeReviewAgentKind,
  memoizeFor,
  repoSlugsFromVCS,
  workspaceContainsCommit,
  submitCodeReview,
  type CheckoutDeps,
  type LocalWorkspaceLookup,
} from "./pr/code-review";
import { startPRReview } from "./pr/pr-review-coordinator";
import {
  getVCSStatus,
  vcsStageFiles,
  vcsUnstageFiles,
  vcsStageAll,
  vcsUnstageAll,
  vcsRevertFiles,
  vcsCommit,
  vcsPush,
  vcsGetFileDiff,
  gitGetRecentCommits,
  gitGetScopedFiles,
  gitGetScopedFileDiff,
  gitListBranchesAndRemotes,
  gitPull,
  gitFetchAll,
  gitPushBranch,
  gitMergeBranch,
  gitRebaseOnto,
} from "./vcs/git-commit-provider";
import {
  jjLog,
  jjNew,
  jjFetch,
  jjPush,
  jjUndo,
  jjDescribe,
  jjAbandon,
  jjGetChangedFiles,
  jjGetFileDiff,
  jjGetBookmarks,
  jjEdit,
  jjBookmarkSet,
  jjRebase,
  jjGetRestorePreview,
  jjRestore,
  jjGetRangeChangedFiles,
  jjGetRangeFileDiff,
} from "./vcs/jj-commit-provider";

// --- Find in Files ---
const findInFilesSearcher = new FindInFilesSearcher();

// --- Stream A: Terminal + Session ---
const ptyManager = new PtyManager();
// Host terminals in tempest-ptyd when it is available. Any failure here or
// later leaves terminals in-process, exactly as before the daemon existed.
// TEMPEST_NO_DAEMON=1 turns the daemon off.
try {
  const daemonScript = process.env.TEMPEST_NO_DAEMON === "1" ? null : resolveDaemonScriptPath();
  if (daemonScript) {
    const daemonOptions = {
      dir: daemonDir(TEMPEST_DIR, BuildConfig.getSync().channel),
      build: computeDaemonBuild(daemonScript),
      scriptPath: daemonScript,
      // Terminals outlive the app. Whether a normal quit stops them is
      // decided in shutdown() from the `sessionsOnQuit` setting.
      onDisconnect: "keep" as const,
    };
    ptyManager.setDaemonBackend(new DaemonBackend(daemonOptions), daemonOptions);
  } else {
    console.log("[main] tempest-ptyd disabled or not bundled; terminals run in-process");
  }
} catch (err) {
  console.error("[main] tempest-ptyd setup failed; terminals run in-process:", err);
}
// Terminals a previous run of the app left running. Resolved before the
// webview is given its restored layout, so live tabs reattach instead of
// starting a second copy of the agent.
// Hook events can arrive (as a replay of what happened while Tempest was
// closed) before the workspace list they are matched against has loaded.
// They are held here until the hook handler is installed.
type DaemonHookSink = (
  payload: string,
  replayed: boolean,
  attended: boolean,
  historyLost: boolean,
) => void;
let hookSink: DaemonHookSink | null = null;
const heldHookPayloads: Array<Parameters<DaemonHookSink>> = [];
ptyManager.onHook((...args) => {
  if (hookSink) hookSink(...args);
  else heldHookPayloads.push(args);
});
/**
 * Journal entry the app itself adds (not an agent hook): the user answered
 * the prompt a terminal was waiting on. Claude fires no hook for that, so
 * without it a relaunch would replay the permission request as still open.
 */
const INPUT_RESPONSE_EVENT = "tempest_input_response";
/**
 * True while applying a replayed hook event that an earlier run of the app
 * was connected for. Such events rebuild state but are not news: they must
 * not mark a tab "done, unseen" or announce a prompt again.
 */
let applyingSeenHookHistory = false;
let markHooksCaughtUp!: () => void;
/** Resolves once hook events from before this launch have been applied. */
const hooksCaughtUp = new Promise<void>((resolve) => (markHooksCaughtUp = resolve));
// Never let a startup failure leave callers waiting on this.
setTimeout(() => markHooksCaughtUp(), 10_000);

const adoptedTerminals: Promise<string[]> = ptyManager
  .adoptRunningTerminals()
  .then(async (ids) => {
    if (ids.length > 0) console.log(`[main] Found ${ids.length} terminal(s) still running`);
    // Have this build's daemon up before any agent command line is built, so
    // agents are given its hook socket rather than the app's.
    await ptyManager.startDaemon();
    return ids;
  })
  .catch((err) => {
    console.error("[main] Looking for running terminals failed:", err);
    return [];
  });
// Keychain for Pi agent secrets (macOS only; other platforms throw on use).
const keychain = new MacKeychain();
// SessionManager starts with defaults, updated with real config after async load
const sessionManager = new SessionManager(defaultConfig(), keychain);

// --- Stream C: Bookmark Managers ---
const bookmarkManagers = new Map<string, BookmarkManager>();
function getBookmarkManager(repoPath: string): BookmarkManager {
  let mgr = bookmarkManagers.get(repoPath);
  if (!mgr) {
    mgr = new BookmarkManager(repoPath);
    bookmarkManagers.set(repoPath, mgr);
  }
  return mgr;
}

// --- Stream D: Backend Managers ---
const workspaceManager = new WorkspaceManager();
const sessionStateManager = new SessionStateManager();
const scheduledWorkManager = new ScheduledWorkManager(
  workspaceManager,
  sessionManager,
  (data) => {
    try {
      win.webview.rpc.send.scheduledWorkChanged(data);
    } catch { /* webview not ready yet */ }
  },
);
// The app's own hook socket serves in-process terminals. Daemon-hosted
// agents report to the daemon's socket, which keeps accepting (and keeps a
// journal) while the app is closed.
const hookListener = new HookEventListener(HookSettingsBuilder.appSocketPath);
HookSettingsBuilder.socketPathProvider = () => ptyManager.daemonHookSocketPath();
const mcpServer = new McpHttpServer({
  // Consult workspaceManager at request time so settings toggles take effect
  // immediately (next tools/list call) without restarting the MCP server.
  isToolEnabled: (name) => {
    const tools = workspaceManager.getConfig().mcpTools;
    if (!tools) return true; // undefined config = all-on default
    if (name === "show_webpage") return tools.showWebpage !== false;
    if (name === "show_mermaid_diagram") return tools.showMermaidDiagram !== false;
    if (name === "show_markdown") return tools.showMarkdown !== false;
    if (isAgentControlMcpToolName(name)) return tools.agentControl !== false;
    return true;
  },
});
// Both cleanups delete by age. A session can now outlive the age limit, and
// its agent may still read the files it was started with, so they are
// skipped while any session that old is running.
function cleanupStaleInjectionFiles(): void {
  const sixDaysMs = 6 * 24 * 60 * 60 * 1000;
  if (ptyManager.daemonTerminals().some((t) => Date.now() - t.startedAt > sixDaysMs)) {
    console.log("[main] Skipping stale hook/MCP file cleanup: a long-running session may use them");
    return;
  }
  HookSettingsBuilder.cleanupStaleSettingsFiles().catch((err) =>
    console.error("[main] Settings cleanup failed:", err),
  );
  cleanupStaleAntigravityInjectionDirs().catch((err) =>
    console.error("[main] Antigravity injection dir cleanup failed:", err),
  );
}
void adoptedTerminals.then(cleanupStaleInjectionFiles);
const activityTracker = new SessionActivityTracker();
/** Last Antigravity conversation id sent to the webview, per terminal. */
const antigravityConversationByTerminal = new Map<string, string>();
/** Hook-active flag recorded by build*Command keyed by terminalId for OSC 9/99 deduplication. */
const hooksActiveByTerminal = new Map<string, boolean>();
/**
 * Guards persisting unseenDone into SessionStateManager until the webview has
 * finished restoring pane trees with fresh terminalIds. Prevents early hook
 * snapshots from erasing saved unseenDone markers under the previous run's IDs.
 */
let sessionStateRestored = false;
/** Set true once BrowserWindow fires its first native focus/blur event. */
let nativeFocusEventSeen = false;

const nativeAttentionBridge = createMacOSAttentionBridge(
  (target) => {
    try {
      if (win.isMinimized?.()) win.unminimize?.();
      win.activate?.();
      win.webview.rpc.send.focusAgentTab(target);
    } catch { /* webview not ready yet */ }
  },
  (req) => {
    Utils.showNotification({
      title: req.title,
      subtitle: req.subtitle,
      body: req.body,
      silent: !req.playDefaultSound,
    });
  },
);

const attentionManager = new AttentionManager({
  getConfig: () => workspaceManager.getConfig(),
  findTerminalByPid: (pid) => ptyManager.findTerminalByPid(pid),
  getWorkspaceName: (wsPath) => workspaceManager.findWorkspaceByPath(wsPath)?.name,
  getFallbackCwdStates: () => activityTracker.allCWDStates(),
  onRemoveTrackedPid: (pid) => activityTracker.removeSession(pid),
  isHooksActiveForTerminal: (terminalId) => hooksActiveByTerminal.get(terminalId) === true,
  postNotification: (req) => {
    nativeAttentionBridge.postNotification(req);
  },
  removeNotification: (id) => {
    nativeAttentionBridge.removeNotification(id);
  },
  setDockBadge: (label) => {
    nativeAttentionBridge.setDockBadge(label);
  },
  playSound: (soundName) => {
    nativeAttentionBridge.playSound(soundName);
  },
  onSnapshotChanged: (snapshot) => {
    if (!isShuttingDown && sessionStateRestored) {
      const unseenIds = new Set<string>();
      for (const [id, rec] of Object.entries(snapshot.byTerminalId)) {
        if (rec.state === "done_unseen") unseenIds.add(id);
      }
      if (sessionStateManager.updateUnseenDone(unseenIds)) {
        void sessionStateManager.flush();
      }
    }
    try {
      win.webview.rpc.send.attentionStateChanged(snapshot);
    } catch { /* webview not ready yet */ }
  },
});

activityTracker.onEvent((event, snapshot) => {
  attentionManager.handleActivityEvent(event, snapshot, undefined, {
    alreadySeen: applyingSeenHookHistory,
  });
});

// --- Stream G: History ---
const historyStore = new HistoryStore();
const piHistoryStore = new PiHistoryStore();
const codexHistoryStore = new CodexHistoryStore();
const antigravityHistoryStore = new AntigravityHistoryStore();
const codexSessionWatcher = new CodexSessionWatcher();
const historyAggregator = new HistoryAggregator();
historyAggregator.register(historyStore);
historyAggregator.register(piHistoryStore);
historyAggregator.register(codexHistoryStore);
historyAggregator.register(antigravityHistoryStore);
const aiContextProvider = new AIContextProvider(historyAggregator);
const sessionInsightsService = new SessionInsightsService(historyAggregator, {
  artifactFile: (kind, id) => (kind === "published" ? undefined : mcpServer.previewFileFor(kind, id)),
});

let workspaceManagerInitializePromise: Promise<void> | null = null;

function ensureWorkspaceManagerInitialized(): Promise<void> {
  if (!workspaceManagerInitializePromise) {
    workspaceManagerInitializePromise = (async () => {
      try {
        workspaceManager.setCollapsedResolver((repoId) =>
          sessionStateManager.isRepoCollapsed(repoId),
        );
        await workspaceManager.initialize();
        perfTrace.configure(workspaceManager.getConfig().performanceLogging);
        console.log("[main] WorkspaceManager initialized");
      } catch (err) {
        console.error("[main] WorkspaceManager init failed:", err);
      }
    })();
  }
  return workspaceManagerInitializePromise;
}

// --- Stream H: PR Feedback ---
const prMonitor = new PRMonitor();

// --- Terminal scrollback cache (webview sends periodic updates) ---
// In-memory only. Persistence lives in ScrollbackStore (one file per terminal).
// The cache is here so remote terminal clients can attach without a disk read.
const scrollbackCache = new Map<string, { scrollback: string; cwd?: string }>();
const scrollbackStore = new ScrollbackStore();
let scrollbackGcTimer: ReturnType<typeof setInterval> | null = null;

// --- Remote terminal hub: fans out PTY output to Tempest Remote WS clients ---
const remoteHub = new RemoteTerminalHub();

// --- HTTP Remote Control Server ---
const httpServer = new TempestHttpServer({
  workspaceManager,
  activityTracker,
  getConfig: loadConfig,
  ptyManager,
  sessionStateManager,
  scrollbackCache,
  remoteHub,
  writeTerminalInput: (terminalId, data) => {
    controlService.handleHumanTerminalInput(terminalId, data);
  },
});

// --- Local-only Agent Control API + CLI shim ---
try {
  const shim = installCliShim();
  ptyManager.setExtraPathDir(shim.binDir);
  console.log(`[control] Installed tempest CLI shim at ${shim.shimPath}`);
} catch (err) {
  console.error("[control] Failed to install CLI shim:", err);
}

/**
 * The MCP address and master token new agents are given. With tempest-ptyd
 * this is the daemon's front door, which keeps the same port and tokens for
 * as long as the agent lives and forwards to whichever app is running.
 * Without it, agents talk to this app's MCP server directly, as before.
 */
function mcpConnectionForAgents(): { port: number; token: string } | null {
  const viaDaemon = ptyManager.daemonMcpEndpoint();
  if (viaDaemon) return { port: viaDaemon.port, token: viaDaemon.secret };
  return mcpServer.getPort() > 0 && mcpServer.getToken()
    ? { port: mcpServer.getPort(), token: mcpServer.getToken() }
    : null;
}

let controlInfoPath: string | null = null;
const controlService = new ControlService({
  workspaceManager,
  sessionManager,
  ptyManager,
  sessionStateManager,
  activityTracker,
  scrollbackCache,
  getMcpConnection: () => mcpConnectionForAgents(),
  openTerminalTab: (payload) => {
    attentionManager.registerTerminal({
      terminalId: payload.tab.terminalId,
      workspacePath: payload.workspacePath,
      tabKind: payload.tab.kind,
      tabLabel: payload.tab.label,
    });
    try {
      win.webview.rpc.send.openTerminalTab(payload);
    } catch { /* webview not ready yet */ }
  },
  onAgentInboxChanged: (state) => {
    try {
      win.webview.rpc.send.agentInboxChanged(state);
    } catch { /* webview not ready yet */ }
  },
  readWebviewTerminalOutput: async (params) => {
    try {
      return await (win.webview.rpc as any).request.readTerminalOutput(params);
    } catch {
      return null;
    }
  },
  getControlInfoPath: () => controlInfoPath,
  // Kept with the terminal in tempest-ptyd, so it lasts exactly as long as
  // the agent does and is handed back after an app restart.
  persistTerminalRecord: (terminalId, record) => ptyManager.setTerminalMeta(terminalId, record),
});
const controlServer = new ControlHttpServer(controlService);

// --- Code Review: map PRs to local repos / workspaces ---
const codeReviewLookup: LocalWorkspaceLookup = {
  getRepos: () => workspaceManager.getRepos(),
  getWorkspaces: (repoId) => workspaceManager.getWorkspaces(repoId),
  // Short-lived cache: clicking through PRs asks for every workspace's branch.
  getBranch: memoizeFor(5_000, (workspacePath) => workspaceManager.getBranchName(workspacePath)),
  getRepoSlugs: (repoPath) => repoSlugsFromVCS(repoPath),
  containsCommit: (workspacePath, vcsType, oid) => workspaceContainsCommit(workspacePath, vcsType, oid),
};

const codeReviewCheckoutDeps: CheckoutDeps = {
  getDetail: (owner, repo, number) => getCodeReviewDetail(codeReviewLookup, owner, repo, number),
  startPRReview: (repoId, number) => startPRReview(workspaceManager, repoId, number),
};

controlInfoPath = controlServer.getInfoFilePath();
ptyManager.setDefaultEnvProvider(() => ({
  TEMPEST_CONTROL_INFO: controlServer.getInfoFilePath(),
}));

// --- Stream E: listFiles ---
const IGNORE_DIRS = new Set([
  "node_modules", ".git", ".jj", "dist", "build", ".next",
  ".cache", ".turbo", "coverage", "__pycache__", ".venv",
  "target", ".idea", ".vscode",
]);

async function listFilesInDir(dirPath: string): Promise<string[]> {
  const results: string[] = [];
  try {
    const glob = new Bun.Glob("**/*");
    for await (const entry of glob.scan({
      cwd: dirPath,
      onlyFiles: true,
      dot: true,
      followSymlinks: false,
    })) {
      const parts = entry.split("/");
      if (parts.some((p) => IGNORE_DIRS.has(p))) continue;
      results.push(`${dirPath}/${entry}`);
      if (results.length >= 5000) break;
    }
  } catch (e) {
    console.error("[listFiles] error:", e);
  }
  return results;
}

async function browsePath(
  query: string,
  workspacePath: string,
): Promise<{
  kind: "file" | "directory" | "not_found" | "error";
  resolvedPath: string;
  entries?: string[];
  error?: string;
}> {
  const home = homedir();

  let resolved: string;
  if (query.startsWith("~/") || query === "~") {
    resolved = query.replace(/^~/, home);
  } else if (query.startsWith("/")) {
    resolved = query;
  } else {
    resolved = resolve(workspacePath, query);
  }

  // Normalize trailing slashes (keep root "/" intact)
  if (resolved.length > 1 && resolved.endsWith("/")) {
    resolved = resolved.slice(0, -1);
  }

  try {
    const s = await stat(resolved);

    if (s.isFile()) {
      return { kind: "file", resolvedPath: resolved };
    }

    if (s.isDirectory()) {
      return { kind: "directory", resolvedPath: resolved, entries: await listDirEntries(resolved) };
    }

    return { kind: "not_found", resolvedPath: resolved };
  } catch (e: any) {
    if (e.code === "ENOENT") {
      // Path doesn't exist — try parent directory with partial filename prefix
      const lastSlash = resolved.lastIndexOf("/");
      if (lastSlash >= 0) {
        const parentDir = lastSlash === 0 ? "/" : resolved.slice(0, lastSlash);
        const partial = resolved.slice(lastSlash + 1).toLowerCase();
        try {
          const ps = await stat(parentDir);
          if (ps.isDirectory()) {
            const entries = await listDirEntries(parentDir, partial);
            return { kind: "directory", resolvedPath: parentDir, entries };
          }
        } catch {
          // parent doesn't exist either
        }
      }
      return { kind: "not_found", resolvedPath: resolved };
    }
    if (e.code === "EACCES") {
      return { kind: "error", resolvedPath: resolved, error: "Permission denied" };
    }
    return { kind: "error", resolvedPath: resolved, error: e.message ?? "Unknown error" };
  }
}

async function listDirEntries(dirPath: string, prefix?: string): Promise<string[]> {
  const dirents = await readdir(dirPath, { withFileTypes: true });
  const dirs: string[] = [];
  const files: string[] = [];

  for (const d of dirents) {
    if (prefix !== undefined && !d.name.toLowerCase().startsWith(prefix)) continue;
    const full = resolve(dirPath, d.name);
    if (d.isDirectory()) {
      if (!IGNORE_DIRS.has(d.name)) dirs.push(full + "/");
    } else if (d.isFile() || d.isSymbolicLink()) {
      files.push(full);
    }
  }

  dirs.sort();
  files.sort();
  return [...dirs, ...files];
}

/**
 * Find a live Codex terminal whose workspace matches `cwd`. Prefers tabs
 * that don't yet have a sessionID assigned so repeated launches in the
 * same workspace each get a fresh rollout mapping.
 */
function findCodexTerminalByCwd(cwd: string): string | null {
  // Prefer unassigned codex tabs so each new rollout picks up a different
  // terminal when multiple Codex tabs are open in one workspace.
  let assignedFallback: string | null = null;
  const walk = (node: any, workspacePath: string): string | null => {
    if (!node) return null;
    if (node.type === "leaf" && node.pane?.tabs) {
      for (const tab of node.pane.tabs) {
        if (tab.kind !== "codex") continue;
        if (!tab.terminalId) continue;
        if (workspacePath !== cwd) continue;
        if (!ptyManager.isRunning(tab.terminalId)) continue;
        if (!tab.sessionID && !tab.sessionId) return tab.terminalId;
        assignedFallback = assignedFallback ?? tab.terminalId;
      }
      return null;
    }
    if (node.type === "split" && node.children) {
      for (const child of node.children) {
        const hit = walk(child, workspacePath);
        if (hit) return hit;
      }
    }
    return null;
  };

  const state = sessionStateManager.getAllPaneStates?.() ?? {};
  for (const [wsPath, tree] of Object.entries(state)) {
    const hit = walk(tree, wsPath);
    if (hit) return hit;
  }
  return assignedFallback;
}

/**
 * Walk a PaneNodeState tree and populate sessionID on claude tabs
 * by looking up PID → ~/.claude/sessions/{PID}.json.
 * Falls back to cwd-based matching if PID lookup fails.
 * Mutates the tree in place (it's a transient object about to be saved).
 */
function enrichTreeWithSessionIds(node: any, workspacePath: string): void {
  if (!node) return;
  if (node.type === "leaf" && node.pane?.tabs) {
    for (const tab of node.pane.tabs) {
      if (tab.kind === "claude") {
        // Try PID-based lookup first
        if (tab.terminalId) {
          const pid = ptyManager.getPid(tab.terminalId);
          if (pid) {
            const sessionFile = join(homedir(), ".claude", "sessions", `${pid}.json`);
            try {
              const data = readFileSync(sessionFile, "utf-8");
              const session = JSON.parse(data);
              if (session.sessionId) {
                tab.sessionID = session.sessionId;
                continue;
              }
            } catch {
              // File not found or parse error — fall through to cwd-based lookup
            }
          }
        }
        // Fallback: cwd-based matching
        if (!tab.sessionID) {
          const matches = findSessionIDs(workspacePath);
          if (matches.length > 0) {
            tab.sessionID = matches[0];
          }
        }
      }
      // NOTE: no save-time enrichment for `kind === "codex"`. Codex
      // sessionIDs are assigned by the watcher (`sessionIdResolved` RPC)
      // when a new rollout's cwd matches an unassigned terminal. Running
      // `lookupLatestByCwd` here would pre-fill the sessionID of a brand
      // new Codex tab with the previous tab's rollout id, which then
      // defeats the watcher's "prefer unassigned" matching and inverts
      // the mapping for concurrent tabs in the same workspace. Startup
      // hydration of persisted tabs without a sessionID happens once in
      // `enrichStateForWebview` instead.
    }
  } else if (node.type === "split" && node.children) {
    for (const child of node.children) {
      enrichTreeWithSessionIds(child, workspacePath);
    }
  }
}

/**
 * Walk a PaneNodeState tree and populate shellCwd on terminal tabs using
 * the scrollback cache (populated by the webview). Scrollback itself is
 * persisted per-terminal by ScrollbackStore, not inlined in the tree.
 */
function enrichTreeWithShellCwds(node: any): void {
  if (!node) return;
  if (node.type === "leaf" && node.pane?.tabs) {
    for (const tab of node.pane.tabs) {
      if (
        tab.kind !== "shell"
        && tab.kind !== "claude"
        && tab.kind !== "pi"
        && tab.kind !== "codex"
        && tab.kind !== "antigravity"
      ) continue;
      if (!tab.terminalId) continue;
      const cached = scrollbackCache.get(tab.terminalId);
      if (cached?.cwd) tab.shellCwd = cached.cwd;
    }
  } else if (node.type === "split" && node.children) {
    for (const child of node.children) {
      enrichTreeWithShellCwds(child);
    }
  }
}

/**
 * Inject persisted scrollback into a state object before returning it to
 * the webview. The on-disk session-state.json never contains scrollback;
 * the webview still expects `scrollbackContent` on each tab for restore.
 */
async function enrichStateForWebview(state: any): Promise<any> {
  if (!state?.workspaces) return state;

  await adoptedTerminals;

  const ids = new Set<string>();
  const hydrateCodexAndCollectTerminalIds = (node: any, workspacePath: string): void => {
    if (!node) return;
    if (node.type === "leaf" && node.pane?.tabs) {
      for (const tab of node.pane.tabs) {
        // One-shot Codex session-id hydration for persisted tabs that
        // predate their rollout being seen by the watcher (e.g. Tempest
        // was killed before the header was written, or this is the first
        // run after upgrading). We only do this here, not on every save,
        // because `latestByCwd` is shared across tabs and reapplying it
        // on every paneTreeChanged would steal ids between concurrent
        // Codex tabs. See C2 in the review of 48092888.
        if (tab.kind === "codex" && !tab.sessionID) {
          const id = codexSessionWatcher.lookupLatestByCwd(workspacePath);
          if (id) tab.sessionID = id;
        }
        if (tab.terminalId) {
          ids.add(tab.terminalId);
          // Still running from before this launch: the webview keeps the
          // terminal id and attaches, instead of resuming by session id.
          if (ptyManager.isRunning(tab.terminalId)) tab.live = true;
        }
      }
    } else if (node.type === "split" && node.children) {
      for (const child of node.children) {
        hydrateCodexAndCollectTerminalIds(child, workspacePath);
      }
    }
  };
  for (const [wsPath, ws] of Object.entries<any>(state.workspaces)) {
    hydrateCodexAndCollectTerminalIds(ws.paneTree, wsPath);
  }

  if (ids.size === 0) return state;
  const records = await scrollbackStore.readMany(ids);
  if (records.size === 0) return state;

  const inject = (node: any): void => {
    if (!node) return;
    if (node.type === "leaf" && node.pane?.tabs) {
      for (const tab of node.pane.tabs) {
        if (!tab.terminalId) continue;
        const rec = records.get(tab.terminalId);
        if (rec) {
          tab.scrollbackContent = rec.scrollback;
          if (rec.cwd && !tab.shellCwd) tab.shellCwd = rec.cwd;
        }
      }
    } else if (node.type === "split" && node.children) {
      for (const child of node.children) inject(child);
    }
  };
  for (const ws of Object.values<any>(state.workspaces)) {
    inject(ws.paneTree);
  }

  return state;
}

// Persistent watcher on ~/.claude/sessions/ — resolves session IDs for all
// Claude terminals as soon as Claude writes the PID file.
let sessionsWatcher: FSWatcher | null = null;
let sessionsWatcherRetryTimer: ReturnType<typeof setTimeout> | null = null;
let isShuttingDown = false;

function scheduleSessionsWatcherRetry(sessionsPath: string, reason: unknown): void {
  if (isShuttingDown) return;
  if (sessionsWatcherRetryTimer) return;
  console.warn(`[session] Retrying watcher start for ${sessionsPath} in 5s`, reason);
  sessionsWatcherRetryTimer = setTimeout(() => {
    sessionsWatcherRetryTimer = null;
    startSessionsWatcher();
  }, 5000);
}

function clearSessionsWatcherRetry(): void {
  if (!sessionsWatcherRetryTimer) return;
  clearTimeout(sessionsWatcherRetryTimer);
  sessionsWatcherRetryTimer = null;
}

function startSessionsWatcher(): void {
  if (isShuttingDown) return;
  const sessionsPath = join(homedir(), ".claude", "sessions");
  if (sessionsWatcher) return;

  try {
    // Ensure the directory exists so first-time users still get live session resolution.
    mkdirSync(sessionsPath, { recursive: true });
  } catch (err) {
    console.error(`[session] Failed to create ${sessionsPath}:`, err);
    scheduleSessionsWatcherRetry(sessionsPath, err);
    return;
  }

  try {
    sessionsWatcher = watch(sessionsPath, (_eventType, filename) => {
      if (!filename?.endsWith(".json")) return;
      const pid = parseInt(filename.replace(".json", ""), 10);
      if (isNaN(pid)) return;

      // Only care about PIDs that belong to one of our terminals
      const terminalId = ptyManager.findTerminalByPid(pid);
      if (!terminalId) return;

      try {
        const data = readFileSync(join(sessionsPath, filename), "utf-8");
        const session = JSON.parse(data);
        if (session.sessionId) {
          console.log(`[session] Resolved session ${session.sessionId} for terminal ${terminalId} (PID ${pid})`);
          try {
            win.webview.rpc.send.sessionIdResolved({ terminalId, sessionId: session.sessionId });
          } catch { /* webview not ready */ }
        }
      } catch {
        // File may be partially written — next event will retry
      }
    });

    sessionsWatcher.on("error", (err) => {
      console.error(`[session] Watcher error for ${sessionsPath}:`, err);
      try {
        sessionsWatcher?.close();
      } catch {
        // no-op
      }
      sessionsWatcher = null;
      scheduleSessionsWatcherRetry(sessionsPath, err);
    });

    clearSessionsWatcherRetry();
    console.log(`[session] Watching ${sessionsPath} for session files`);
  } catch (err) {
    sessionsWatcher = null;
    console.error(`[session] Failed to watch ${sessionsPath}:`, err);
    scheduleSessionsWatcherRetry(sessionsPath, err);
  }
}

// --- LSP (Stream J): typed wrapper around the language-server registry ---
// pushDiagnostics/pushServerState/pushMemorySamples are populated lazily after
// `win` is constructed below; the LspRpc surface uses them via the indirection
// in `lspPush`, which gracefully no-ops before the webview is attached.
const lspPush: {
  diagnostics: (uri: string, diagnostics: any) => void;
  serverState: (state: any) => void;
  memorySamples: (samples: any) => void;
} = {
  diagnostics: () => { /* wired after window construction */ },
  serverState: () => { /* wired after window construction */ },
  memorySamples: () => { /* wired after window construction */ },
};
const lspRpc = new LspRpc({
  workspaceManager,
  getConfig: () => workspaceManager.getConfig(),
  pushDiagnostics: (uri, diagnostics) => lspPush.diagnostics(uri, diagnostics),
  pushServerState: (state) => lspPush.serverState(state),
  pushMemorySamples: (samples) => lspPush.memorySamples(samples),
});
const formatterService = new FormatterService({
  rpc: lspRpc,
  hasFormattingCapability: (workspacePath, languageId, range) =>
    lspRpc.hasFormattingCapability(workspacePath, languageId, range),
  anyRunningServerAdvertisesFormatting: (languageId) =>
    lspRpc.anyRunningServerAdvertisesFormatting(languageId),
  getConfig: () => workspaceManager.getConfig(),
  getRepoSettingsFor: (workspacePath) => {
    if (!workspacePath) return undefined;
    const ws = workspaceManager.findWorkspaceByPath(workspacePath);
    if (!ws?.repoPath) return undefined;
    return workspaceManager.getRepoSettings(ws.repoPath);
  },
});

function openExternalUrl(url: string): { success: boolean; error?: string } {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return { success: false, error: "Only http(s) URLs can be opened externally" };
    }

    if (process.platform === "darwin") {
      Bun.spawn(["open", url], { stderr: "ignore", stdout: "ignore" });
      return { success: true };
    }
    if (process.platform === "linux") {
      Bun.spawn(["xdg-open", url], { stderr: "ignore", stdout: "ignore" });
      return { success: true };
    }
    if (process.platform === "win32") {
      Bun.spawn(["rundll32", "url.dll,FileProtocolHandler", url], {
        stderr: "ignore",
        stdout: "ignore",
      });
      return { success: true };
    }

    return { success: false, error: `Unsupported platform: ${process.platform}` };
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * A session can be running with no tab showing it: the app crashed before
 * the layout that contained it was saved, or it was started moments before a
 * quit. Give each one a tab again so nothing runs out of sight. Runs once,
 * after the webview has restored the saved layout.
 */
let untabbedSessionsHandled = false;
/** Sessions that could not be given a tab (their workspace is gone, or nothing is known about them). */
let unplacedSessionCount = 0;

async function reopenUntabbedSessions(): Promise<void> {
  if (untabbedSessionsHandled) return;
  untabbedSessionsHandled = true;
  await adoptedTerminals;
  await ensureWorkspaceManagerInitialized();

  // Only sessions found running at launch: one started since then has a tab
  // on its way already.
  const foundAtLaunch = new Set(await adoptedTerminals);
  const tabbed = sessionStateManager.collectLiveTerminalIds();
  const metaById = new Map(ptyManager.adoptedTerminalMeta().map((t) => [t.id, t.meta]));
  const agentKinds = new Set(["claude", "codex", "pi", "antigravity"]);

  for (const terminal of ptyManager.daemonTerminals()) {
    if (!foundAtLaunch.has(terminal.id) || tabbed.has(terminal.id)) continue;
    const meta = metaById.get(terminal.id) as PersistedTerminalRecord | undefined;
    const workspacePath = meta?.workspacePath;
    const workspace = workspacePath ? workspaceManager.findWorkspaceByPath(workspacePath) : undefined;
    if (!meta || !workspace) {
      unplacedSessionCount++;
      console.warn(
        `[main] Session ${terminal.id} (pid ${terminal.pid}) is running but has no workspace to show it in`,
      );
      continue;
    }
    const kind = agentKinds.has(meta.kind) ? meta.kind : "shell";
    console.log(`[main] Reopening a tab for running session ${terminal.id} in ${workspace.path}`);
    try {
      win.webview.rpc.send.openTerminalTab({
        workspacePath: workspace.path,
        tab: {
          id: crypto.randomUUID(),
          kind,
          label: meta.agent ? meta.label : "Shell",
          terminalId: terminal.id,
          prestarted: true,
        },
        focus: false,
      });
    } catch (err) {
      unplacedSessionCount++;
      console.warn(`[main] Could not reopen a tab for session ${terminal.id}:`, err);
    }
  }

  if (unplacedSessionCount > 0) {
    Utils.showNotification({
      title: "Tempest",
      body:
        `${unplacedSessionCount} background session${unplacedSessionCount === 1 ? " is" : "s are"} ` +
        "running without a tab. Run `tempest sessions` to see or stop them.",
    });
  }

  // Sessions held by a daemon whose protocol this build cannot speak keep
  // running but cannot be shown; say so rather than leave them out of sight.
  const incompatible = ptyManager.incompatibleTerminals().length;
  if (incompatible > 0) {
    console.warn(`[main] ${incompatible} session(s) belong to an incompatible daemon`);
    Utils.showNotification({
      title: "Tempest",
      body:
        `${incompatible} session${incompatible === 1 ? "" : "s"} from an earlier version of Tempest ` +
        `${incompatible === 1 ? "is" : "are"} still running but cannot be shown in this version. ` +
        "Run `tempest sessions` to see or stop them.",
    });
  }
}

// Define RPC — all streams' handlers combined
const rpc: any = (BrowserView.defineRPC as any)({
  handlers: {
    requests: {
      // --- Terminal (Stream A) ---
      createTerminal: async (params: any) => {
        const contextEnv = controlService.buildPtyContextEnv({
          terminalId: params.id,
          cwd: params.cwd,
          workspacePath: params.workspacePath,
          kind: params.kind,
        });
        const res = await ptyManager.create({
          ...params,
          env: { ...contextEnv, ...params.env },
        });
        if (res.success) {
          controlService.registerUiTerminal({
            id: params.id,
            kind: params.kind,
            workspacePath: params.workspacePath,
            cwd: params.cwd,
          });
          attentionManager.registerTerminal({
            terminalId: params.id,
            workspacePath: params.workspacePath ?? params.cwd,
            tabKind: params.kind,
            hooksActive: hooksActiveByTerminal.get(params.id),
          });
        }
        return res;
      },
      attachTerminal: async (params: any) => {
        // First attach to a terminal that was already running at launch:
        // fetch its output from the daemon before replaying it.
        const adopted = await ptyManager.syncAdopted(params.id);
        if (ptyManager.isRunning(params.id)) {
          if (adopted) {
            console.log(
              `[main] Reattached terminal ${params.id} (pid ${ptyManager.getPid(params.id)}${adopted.truncated ? ", older output dropped" : ""})`,
            );
          }
          if (adopted && params.kind) {
            controlService.registerUiTerminal({
              id: params.id,
              kind: params.kind,
              workspacePath: params.workspacePath,
              cwd: params.cwd ?? params.workspacePath,
            });
          }
          const buffered = ptyManager.getBufferedOutput(params.id);
          const sameSize = adopted?.cols === params.cols && adopted?.rows === params.rows;
          if (adopted?.truncated && adopted.altScreen && sameSize && params.rows > 1) {
            // The replay starts partway through a full-screen program's
            // output and the size is unchanged, so nothing would make it
            // repaint. A resize away and back does.
            ptyManager.resize(params.id, params.cols, params.rows - 1);
          }
          ptyManager.resize(params.id, params.cols, params.rows);
          return {
            success: true,
            replayBase64: buffered ? Buffer.from(buffered.data).toString("base64") : "",
            seq: buffered?.seq ?? 0,
            exited: false,
          };
        }
        const buffered = ptyManager.getBufferedOutput(params.id);
        const exitCode = ptyManager.getExitCode(params.id);
        if (buffered || exitCode !== undefined) {
          return {
            success: true,
            replayBase64: buffered ? Buffer.from(buffered.data).toString("base64") : "",
            seq: buffered?.seq ?? 0,
            exited: true,
            exitCode: exitCode ?? -1,
          };
        }
        return { success: false, error: `Terminal ${params.id} is not running` };
      },
      resizeTerminal: (params: any) => {
        ptyManager.resize(params.id, params.cols, params.rows);
      },
      killTerminal: (params: any) => {
        const pid = ptyManager.getPid(params.id);
        ptyManager.kill(params.id);
        if (pid !== undefined) {
          activityTracker.removeSession(pid);
        }
        controlService.handleTerminalClosed(params.id);
        hooksActiveByTerminal.delete(params.id);
        if (!isShuttingDown) {
          attentionManager.handleTerminalExit(params.id);
        }
        void sessionManager.cleanupSessionArtifacts(params.id);
      },
      // --- Session ID Lookup (PID → Claude session) ---
      lookupTerminalSessionId: async (params: any) => {
        const { terminalId, workspacePath } = params as {
          terminalId: string;
          workspacePath: string;
        };
        // Try PID-based lookup first
        const pid = ptyManager.getPid(terminalId);
        if (pid) {
          const sessionId = await lookupSessionID(pid);
          if (sessionId) return { sessionId };
        }
        // Fallback: scan all session files matching this workspace cwd
        const matches = findSessionIDs(workspacePath);
        if (matches.length > 0) return { sessionId: matches[0] };
        return { sessionId: null };
      },

      getSessionPlanPath: (params: any) => {
        const { sessionId, workspacePath } = params as {
          sessionId: string;
          workspacePath: string;
        };
        const planPath = lookupPlanPath(sessionId, workspacePath);
        return { planPath };
      },

      buildClaudeCommand: async (params: any) => {
        const res = await sessionManager.buildClaudeCommand({
          ...params,
          mcpPort: mcpConnectionForAgents()?.port,
          mcpToken: mcpConnectionForAgents()?.token,
        });
        if (params.terminalId && res.hooksActive !== undefined) {
          hooksActiveByTerminal.set(params.terminalId, res.hooksActive);
        }
        if (params.workspacePath && res.hooksActive !== undefined) {
          controlService.recordPendingHookStatus(
            params.workspacePath,
            "claude",
            res.hooksActive,
          );
        }
        return res;
      },
      buildShellCommand: (params: any) => sessionManager.buildShellCommand(params),
      buildPiCommand: (params: any) => sessionManager.buildPiCommand(params),
      buildCodexCommand: async (params: any) => {
        const res = await sessionManager.buildCodexCommand({
          ...params,
          mcpPort: mcpConnectionForAgents()?.port,
          mcpToken: mcpConnectionForAgents()?.token,
        });
        if (params.terminalId && res.hooksActive !== undefined) {
          hooksActiveByTerminal.set(params.terminalId, res.hooksActive);
        }
        if (params.workspacePath && res.hooksActive !== undefined) {
          controlService.recordPendingHookStatus(
            params.workspacePath,
            "codex",
            res.hooksActive,
            res.hooksDisabledReason,
          );
        }
        return { command: res.command };
      },
      buildAntigravityCommand: async (params: any) => {
        const res = await sessionManager.buildAntigravityCommand({
          ...params,
          mcpPort: mcpConnectionForAgents()?.port,
          mcpToken: mcpConnectionForAgents()?.token,
        });
        if (params.terminalId && res.hooksActive !== undefined) {
          hooksActiveByTerminal.set(params.terminalId, res.hooksActive);
        }
        if (params.workspacePath && res.hooksActive !== undefined) {
          controlService.recordPendingHookStatus(
            params.workspacePath,
            "antigravity",
            res.hooksActive,
            res.hooksDisabledReason,
          );
        }
        return { command: res.command };
      },
      buildEditorCommand: async (params: any) => {
        const config = await loadConfig();
        const editor = config.editor ?? "nvim";
        if (editor === "monaco") {
          throw new Error("Monaco editor is handled in the webview — buildEditorCommand should not be called");
        }
        return buildEditorCommand(editor, params.filePath, params.lineNumber);
      },

      // --- Repos & Workspaces (Stream D) ---
      getRepos: () => workspaceManager.getRepos(),
      addRepo: async (_params: any) => {
        return await workspaceManager.addRepo(_params.path);
      },
      removeRepo: async (_params: any) => {
        await workspaceManager.removeRepo(_params.repoId);
      },
      cloneRepo: async (_params: any) => {
        return await workspaceManager.cloneRepo(_params);
      },
      getBranches: async (_params: any) => {
        return await workspaceManager.getBranches(_params.repoId);
      },
      getWorkspaces: (_params: any) => {
        return workspaceManager.getWorkspaces(_params.repoId);
      },
      createWorkspace: async (_params: any) => {
        return await workspaceManager.createWorkspace(
          _params.repoId,
          _params.name,
          _params.branch,
          _params.useExistingBranch,
        );
      },
      archiveWorkspace: async (_params: any) => {
        let archivedPath: string | undefined;
        for (const repo of workspaceManager.getRepos()) {
          const found = workspaceManager
            .getWorkspaces(repo.id)
            .find((w) => w.id === _params.workspaceId);
          if (found) {
            archivedPath = found.path;
            break;
          }
        }
        const result = await workspaceManager.archiveWorkspace(_params.workspaceId);
        if (result.success) {
          if (archivedPath) {
            const cfg = workspaceManager.getConfig();
            const muted = cfg.notifications?.mutedWorkspacePaths;
            if (muted?.includes(archivedPath)) {
              await workspaceManager.saveConfig({
                ...cfg,
                notifications: {
                  ...cfg.notifications,
                  mutedWorkspacePaths: muted.filter((p) => p !== archivedPath),
                },
              });
              attentionManager.handleConfigChanged();
            }
          }
          await sessionStateManager.flush();
        }
        return result;
      },
      renameWorkspace: async (_params: any) => {
        const result = await workspaceManager.renameWorkspace(
          _params.workspaceId,
          _params.newName,
        );
        if (result.success && result.oldPath && result.newPath && result.repoId) {
          sessionStateManager.migrateWorkspacePath(result.oldPath, result.newPath);
          attentionManager.migrateWorkspacePath(
            result.oldPath,
            result.newPath,
            result.workspace?.name,
          );
          const cfg = workspaceManager.getConfig();
          const muted = cfg.notifications?.mutedWorkspacePaths;
          if (muted?.includes(result.oldPath)) {
            await workspaceManager.saveConfig({
              ...cfg,
              notifications: {
                ...cfg.notifications,
                mutedWorkspacePaths: Array.from(
                  new Set(muted.map((p) => (p === result.oldPath ? result.newPath! : p))),
                ),
              },
            });
            attentionManager.handleConfigChanged();
          }
          await sessionStateManager.flush();
          try {
            win.webview.rpc.send.workspaceRenamed({
              repoId: result.repoId,
              oldPath: result.oldPath,
              newPath: result.newPath,
              workspace: result.workspace!,
            });
          } catch { /* webview not ready yet */ }
        }
        return {
          success: result.success,
          error: result.error,
          workspace: result.workspace,
          oldPath: result.oldPath,
          newPath: result.newPath,
        };
      },
      refreshWorkspaces: async (_params: any) => {
        return await workspaceManager.refreshWorkspaces(_params.repoId);
      },

      // --- Sidebar (Stream D) ---
      getSidebarInfo: async (_params: any) => {
        return await workspaceManager.getSidebarInfo(_params.workspacePath);
      },
      getVCSType: (_params: any) => {
        return workspaceManager.getVCSType(_params.repoPath);
      },

      // --- Config (Stream D) ---
      getConfig: () => workspaceManager.getConfig(),
      saveConfig: async (_params: any) => {
        await workspaceManager.saveConfig(_params);
      },
      getPerformanceLogPath: () => perfTrace.logPath(),

      // --- Pi env vars (keychain-backed) ---
      listPiEnvVarNames: () => {
        return workspaceManager.getConfig().piEnvVarNames ?? [];
      },
      setPiEnvVar: async (_params: any) => {
        const { name, value } = _params as { name: string; value: string };
        if (!isValidEnvVarName(name)) {
          return { success: false, error: `Invalid env var name: ${name}` };
        }
        try {
          await keychain.setSecret(name, value);
          const config = workspaceManager.getConfig();
          const existing = config.piEnvVarNames ?? [];
          if (!existing.includes(name)) {
            await workspaceManager.saveConfig({
              ...config,
              piEnvVarNames: [...existing, name].sort(),
            });
          }
          return { success: true };
        } catch (err: any) {
          return { success: false, error: err?.message ?? String(err) };
        }
      },
      deletePiEnvVar: async (_params: any) => {
        const { name } = _params as { name: string };
        try {
          await keychain.deleteSecret(name);
          const config = workspaceManager.getConfig();
          const existing = config.piEnvVarNames ?? [];
          if (existing.includes(name)) {
            await workspaceManager.saveConfig({
              ...config,
              piEnvVarNames: existing.filter((n) => n !== name),
            });
          }
          return { success: true };
        } catch (err: any) {
          return { success: false, error: err?.message ?? String(err) };
        }
      },

      // --- Codex env vars (keychain-backed) ---
      listCodexEnvVarNames: () => {
        return workspaceManager.getConfig().codexEnvVarNames ?? [];
      },
      setCodexEnvVar: async (_params: any) => {
        const { name, value } = _params as { name: string; value: string };
        if (!isValidEnvVarName(name)) {
          return { success: false, error: `Invalid env var name: ${name}` };
        }
        try {
          await keychain.setSecret(name, value);
          const config = workspaceManager.getConfig();
          const existing = config.codexEnvVarNames ?? [];
          if (!existing.includes(name)) {
            await workspaceManager.saveConfig({
              ...config,
              codexEnvVarNames: [...existing, name].sort(),
            });
          }
          return { success: true };
        } catch (err: any) {
          return { success: false, error: err?.message ?? String(err) };
        }
      },
      deleteCodexEnvVar: async (_params: any) => {
        const { name } = _params as { name: string };
        try {
          await keychain.deleteSecret(name);
          const config = workspaceManager.getConfig();
          const existing = config.codexEnvVarNames ?? [];
          if (existing.includes(name)) {
            await workspaceManager.saveConfig({
              ...config,
              codexEnvVarNames: existing.filter((n) => n !== name),
            });
          }
          return { success: true };
        } catch (err: any) {
          return { success: false, error: err?.message ?? String(err) };
        }
      },

      // --- Antigravity (agy) env vars (keychain-backed) ---
      listAntigravityEnvVarNames: () => {
        return workspaceManager.getConfig().antigravityEnvVarNames ?? [];
      },
      setAntigravityEnvVar: async (_params: any) => {
        const { name, value } = _params as { name: string; value: string };
        if (!isValidEnvVarName(name)) {
          return { success: false, error: `Invalid env var name: ${name}` };
        }
        try {
          await keychain.setSecret(name, value);
          const config = workspaceManager.getConfig();
          const existing = config.antigravityEnvVarNames ?? [];
          if (!existing.includes(name)) {
            await workspaceManager.saveConfig({
              ...config,
              antigravityEnvVarNames: [...existing, name].sort(),
            });
          }
          return { success: true };
        } catch (err: any) {
          return { success: false, error: err?.message ?? String(err) };
        }
      },
      deleteAntigravityEnvVar: async (_params: any) => {
        const { name } = _params as { name: string };
        try {
          await keychain.deleteSecret(name);
          const config = workspaceManager.getConfig();
          const existing = config.antigravityEnvVarNames ?? [];
          if (existing.includes(name)) {
            await workspaceManager.saveConfig({
              ...config,
              antigravityEnvVarNames: existing.filter((n) => n !== name),
            });
          }
          return { success: true };
        } catch (err: any) {
          return { success: false, error: err?.message ?? String(err) };
        }
      },

      // --- Repo Settings ---
      getRepoSettings: (_params: any) => {
        return workspaceManager.getRepoSettings(_params.repoPath);
      },
      saveRepoSettings: async (_params: any) => {
        const previous = workspaceManager.getRepoSettings(_params.repoPath);
        await workspaceManager.saveRepoSettings(_params.repoPath, _params.settings);
        // Tear down running LSP servers under this repo when LSP is freshly
        // disabled. Toggling back on doesn't eagerly respawn — next file open
        // brings servers up lazily.
        if (_params.settings?.disableLsp && !previous?.disableLsp) {
          void lspRpc.tearDownForRepo(_params.repoPath);
        }
      },
      testPrepareScript: async (_params: any) => {
        return await workspaceManager.runPrepareScript(_params.script, _params.repoPath);
      },
      testArchiveScript: async (_params: any) => {
        return await workspaceManager.runPrepareScript(_params.script, _params.repoPath);
      },

      // --- Custom Scripts ---
      runCustomScript: async (_params: any) => {
        return await workspaceManager.runCustomScript(_params);
      },
      resolveScriptLaunch: async (_params: any) => {
        const resolved = await workspaceManager.resolveScriptLaunch(_params);
        if (!resolved) {
          throw new Error("No script or scriptPath provided");
        }
        return resolved;
      },
      getPackageScripts: async (_params: any) => {
        return await workspaceManager.getPackageScripts(_params.workspacePath);
      },
      getMavenScripts: async (_params: any) => {
        return await workspaceManager.getMavenScripts(_params.workspacePath);
      },
      getGradleScripts: async (_params: any) => {
        return await workspaceManager.getGradleScripts(_params.workspacePath);
      },
      browseFile: async (_params: any) => {
        const { startingFolder } = (_params ?? {}) as { startingFolder?: string };
        const home = Bun.env.HOME ?? "/";
        const resolved = (startingFolder || "~/").replace(/^~(?=\/|$)/, home);
        const paths = await Utils.openFileDialog({
          startingFolder: resolved,
          canChooseFiles: true,
          canChooseDirectory: false,
          allowsMultipleSelection: false,
        });
        return { path: paths.length > 0 ? paths[0] : null };
      },
      getRemoteRepos: async (_params: any) => {
        return await workspaceManager.getRemoteRepos(_params.repoPath);
      },

      // --- Bookmarks (Stream C) ---
      getBookmarks: async ({ repoPath }: { repoPath: string }) =>
        getBookmarkManager(repoPath).getAll(),
      addBookmark: async ({ repoPath, url, label }: { repoPath: string; url: string; label: string }) => {
        await getBookmarkManager(repoPath).add(url, label);
      },
      removeBookmark: async ({ repoPath, bookmarkId }: { repoPath: string; bookmarkId: string }) => {
        await getBookmarkManager(repoPath).remove(bookmarkId);
      },
      updateBookmark: async ({ repoPath, bookmarkId, label, url }: { repoPath: string; bookmarkId: string; label: string; url?: string }) => {
        await getBookmarkManager(repoPath).update(bookmarkId, label, url);
      },

      // --- Activity State ---
      getActivityState: async () => {
        // Wait for anything agents did while Tempest was closed, so the
        // first answer is already correct for sessions that kept running.
        await hooksCaughtUp;
        activityTracker.cleanStale();
        return activityTracker.allCWDStates();
      },
      getAttentionState: () => {
        activityTracker.cleanStale();
        return attentionManager.getSnapshot();
      },
      playTestNotificationSound: (params: any) => {
        nativeAttentionBridge.playSound(params?.soundName || DEFAULT_NOTIFICATION_SOUND);
      },
      getNotificationPermissionStatus: () => {
        nativeAttentionBridge.refreshPermissionStatus();
        return { status: nativeAttentionBridge.getPermissionStatus() };
      },
      openSystemNotificationSettings: () => {
        if (process.platform === "darwin") {
          Bun.spawn(
            ["open", "x-apple.systempreferences:com.apple.Notifications-Settings.extension"],
            { stdout: "ignore", stderr: "ignore" },
          );
        }
      },
      sendTestNotification: (params: any) => {
        nativeAttentionBridge.refreshPermissionStatus();
        nativeAttentionBridge.postNotification({
          identifier: `tempest-test-${Date.now()}`,
          title: "Tempest · Test notification",
          body: "Notifications are working. Click to bring Tempest forward.",
          playDefaultSound: false,
        });
        if (params?.playSound) {
          nativeAttentionBridge.playSound(params?.soundName || DEFAULT_NOTIFICATION_SOUND);
        }
        return { status: nativeAttentionBridge.getPermissionStatus() };
      },

      // --- Session State (Stream D) ---
      loadSessionState: async () => {
        const state = await sessionStateManager.load();
        await ensureWorkspaceManagerInitialized();
        const knownWorkspacePaths = workspaceManager.getAllWorkspaces().map((ws) => ws.path);
        const filteredState = filterSessionStateForKnownWorkspaces(
          state,
          knownWorkspacePaths,
        );
        if (!filteredState || Object.keys(filteredState.workspaces).length === 0) {
          sessionStateRestored = true;
        }
        return await enrichStateForWebview(filteredState);
      },
      savePaneState: (_params: any) => {
        enrichTreeWithSessionIds(_params.paneTree, _params.workspacePath);
        sessionStateManager.savePaneState(_params.workspacePath, _params.paneTree);
        sessionStateManager.setSelectedWorkspacePath(_params.workspacePath);
      },
      setRepoExpanded: async (_params: any) => {
        const { repoId, isExpanded } = _params as { repoId: string; isExpanded: boolean };
        workspaceManager.setRepoExpanded(repoId, isExpanded);
        sessionStateManager.setRepoCollapsed(repoId, !isExpanded);
        await sessionStateManager.flush();
      },
      setWorkspaceHidden: async (_params: any) => {
        const { workspacePath, hidden } = _params as { workspacePath: string; hidden: boolean };
        sessionStateManager.setWorkspaceHidden(workspacePath, hidden);
        await sessionStateManager.flush();
      },
      saveFileTreeState: (_params: any) => {
        sessionStateManager.saveFileTreeState(_params);
      },

      // --- Files (Stream E) ---
      listFiles: async (params: any) => {
        return listFilesInDir((params as { workspacePath: string }).workspacePath);
      },
      getRecentFiles: (params: any) => {
        const { workspacePath } = params as { workspacePath: string };
        return sessionStateManager.getRecentFiles(workspacePath);
      },
      notifyFileOpened: (params: any) => {
        const { workspacePath, filePath } = params as { workspacePath: string; filePath: string };
        sessionStateManager.recordRecentFile(workspacePath, filePath);
      },
      browsePath: async (params: any) => {
        const { query, workspacePath } = params as { query: string; workspacePath: string };
        return browsePath(query, workspacePath);
      },
      findInFiles: async (params: any) => {
        return findInFilesSearcher.search({
          workspacePath: params.workspacePath,
          query: params.query,
          isRegex: !!params.isRegex,
          caseSensitive: !!params.caseSensitive,
          maxResults: params.maxResults ?? 500,
        });
      },

      // --- File tree (sidebar) ---
      listDir: async (params: any) => {
        const { dirPath, workspacePath } = params as {
          dirPath: string;
          workspacePath?: string;
        };
        return await listDir(dirPath, workspacePath);
      },
      watchDirectoryTree: (params: any) => {
        const { workspacePath } = params as { workspacePath: string };
        return watchDirectoryTree(workspacePath, (wsPath, changedDirPath, kind) => {
          try {
            win.webview.rpc.send.directoryChanged({
              workspacePath: wsPath,
              changedDirPath,
              changeKind: kind,
            });
          } catch {
            // webview not ready — swallow
          }
        });
      },
      unwatchDirectoryTree: (params: any) => {
        const { workspacePath } = params as { workspacePath: string };
        unwatchDirectoryTree(workspacePath);
      },
      unwatchAllDirectoryTrees: () => {
        unwatchAllDirectoryTrees();
      },
      revealInFinder: (params: any) => {
        const { path } = params as { path: string };
        // macOS "open -R <path>" reveals the item in Finder (highlights it in
        // its parent directory). For directories, -R likewise selects the
        // folder in its parent. If the path doesn't exist, open emits an
        // error to stderr which we swallow.
        try {
          Bun.spawn(["open", "-R", path], { stderr: "ignore", stdout: "ignore" });
        } catch (err) {
          console.warn("[revealInFinder] failed:", err);
        }
      },
      deletePath: async (params: any) => {
        const { targetPath } = params as { targetPath: string };
        return await deletePath(targetPath);
      },
      createEmptyFile: async (params: any) => {
        const { dirPath, name } = params as { dirPath: string; name: string };
        return await createEmptyFile(dirPath, name);
      },
      createDirectory: async (params: any) => {
        const { dirPath, name } = params as { dirPath: string; name: string };
        return await createDirectory(dirPath, name);
      },

      // --- Onboarding (Stream F) ---
      checkBinaries: () => {
        const config = workspaceManager.getConfig();
        const resolver = new PathResolver();
        const canResolve = (name: string, configuredPath?: string) => {
          try {
            resolver.resolve(name, configuredPath);
            return true;
          } catch {
            return false;
          }
        };
        return {
          git: canResolve("git", config.gitPath),
          jj: canResolve("jj", config.jjPath),
          claude: canResolve("claude", config.claudePath),
          gh: canResolve("gh", config.ghPath),
          codex: canResolve("codex", config.codexPath),
          agy: canResolve("agy", config.antigravityPath),
        };
      },
      setWorkspaceRoot: async (_params: any) => {
        const { path } = _params as { path: string };
        const config = workspaceManager.getConfig();
        const updated = { ...config, workspaceRoot: path };
        await workspaceManager.saveConfig(updated);
      },
      browseDirectory: async (_params: any) => {
        const { startingFolder } = (_params ?? {}) as { startingFolder?: string };
        const home = Bun.env.HOME ?? "/";
        const resolved = (startingFolder || "~/").replace(/^~(?=\/|$)/, home);
        const paths = await Utils.openFileDialog({
          startingFolder: resolved,
          canChooseFiles: false,
          canChooseDirectory: true,
          allowsMultipleSelection: false,
        });
        return { path: paths.length > 0 ? paths[0] : null };
      },

      // --- Usage Tracking (Stream F) ---
      getUsageData: async (_params: any) => {
        return await getUsageData(_params?.since);
      },
      getSubscriptionUsage: async (params: any) => {
        const config = workspaceManager.getConfig();
        if (config.subscriptionQuotasDisabled) {
          return { providers: [], fetchedAt: null, isRefreshing: false };
        }
        return await getSubscriptionUsage({
          forceRefresh: Boolean(params?.forceRefresh),
          paths: {
            codexPath: config.codexPath,
            antigravityPath: config.antigravityPath,
            codexEnvVarNames: config.codexEnvVarNames,
            antigravityEnvVarNames: config.antigravityEnvVarNames,
            keychain,
          },
        });
      },

      // --- History (Stream G) ---
      getHistorySessions: async (params: any) => {
        const provider = historyAggregator.provider(params.provider ?? "claude");
        return provider.getSessions(params.scope, params.workspacePath);
      },
      searchHistory: async (params: any) => {
        const provider = historyAggregator.provider(params.provider ?? "claude");
        return provider.searchSessions(
          params.query,
          params.scope,
          params.workspacePath,
        );
      },
      getSessionMessages: async (params: any) => {
        return historyAggregator.getMessages(params.sessionFilePath);
      },
      isHistorySearchAvailable: async (params: any) => {
        const provider = historyAggregator.provider(params?.provider ?? "claude");
        return provider.isSearchAvailable;
      },
      resolveCodexSessionId: async (params: any) => {
        const { sessionFilePath } = params as { sessionFilePath: string };
        const id = await codexHistoryStore.resolveCodexSessionId(sessionFilePath);
        return { codexSessionId: id ?? null };
      },
      resolveAntigravitySessionId: async (params: any) => {
        const { sessionFilePath } = params as { sessionFilePath: string };
        const id = antigravityHistoryStore.resolveConversationId(sessionFilePath);
        return { conversationId: id ?? null };
      },

      // --- Markdown (Feature 4) ---
      readMarkdownFile: async (params: any) => {
        return readMarkdownFile(params.filePath);
      },
      watchMarkdownFile: (params: any) => {
        watchMarkdownFile(params.filePath, (filePath, content, deleted) => {
          try {
            win.webview.rpc.send.markdownFileChanged({ filePath, content, deleted });
          } catch { /* webview not ready yet */ }
        });
      },
      unwatchMarkdownFile: (params: any) => {
        unwatchMarkdownFile(params.filePath);
      },

      // --- File operations (for Monaco editor) ---
      readFileForEditor: async (params: any) => {
        return await readFileForEditor(params.filePath);
      },
      readImageFile: async (params: any) => {
        return await readImageFile(params.filePath);
      },
      writeFileForEditor: async (params: any) => {
        await writeFileForEditor(params.filePath, params.content);
      },
      resolveModulePath: (params: any) => {
        return resolveModulePath(params.specifier, params.fromFilePath);
      },

      // --- AI Context ---
      getAIContextForFile: async (params: any) => {
        return await aiContextProvider.contextForFile(params.filePath, params.projectPath);
      },
      getAITimelineForFile: async (params: any) => {
        return await aiContextProvider.timelineForFile(params.filePath, params.projectPath);
      },

      // --- Session insights (right toolbar) ---
      getSessionInsights: async (params: any) => {
        return await sessionInsightsService.getInsights(params);
      },
      getSessionFileBaseline: async (params: any) => {
        return await sessionInsightsService.getFileBaseline(params);
      },

      // --- PR URL Lookup ---
      getRepoGitHubUrl: async (params: any) => {
        return await workspaceManager.getRepoGitHubUrl(params.workspacePath);
      },

      lookupPRUrl: async (params: any) => {
        const vcsInfo = await workspaceManager.getWorkspaceVCSInfo(params.workspacePath);
        if (!vcsInfo) {
          return { error: "No branch or bookmark found for the current workspace." };
        }
        return await lookupPRUrl(vcsInfo.repoPath, vcsInfo.branch);
      },

      // --- Open PR (push + create draft PR) ---
      getDefaultPRTitleBody: async (params: any) => {
        try {
          const ws = workspaceManager.findWorkspaceByPath(params.workspacePath);
          if (!ws) return { error: "Workspace not found." };
          const vcsType = workspaceManager.getVCSType(ws.repoPath);
          return await getDefaultTitleAndBody(
            params.workspacePath, ws.repoPath, vcsType,
          );
        } catch (err: any) {
          return { error: err.message ?? String(err) };
        }
      },
      openPR: async (params: any) => {
        try {
          const ws = workspaceManager.findWorkspaceByPath(params.workspacePath);
          if (!ws) return { error: "Workspace not found." };
          const vcsType = workspaceManager.getVCSType(ws.repoPath);
          const prURL = await openPRAction(
            params.workspacePath, ws.repoPath, vcsType,
            params.bookmarkName, params.title, params.body, params.draft ?? true,
          );
          // Persist PR state
          sessionStateManager.savePRState(params.workspacePath, {
            bookmarkName: params.bookmarkName,
            prURL,
          });
          return { prURL };
        } catch (err: any) {
          return { error: err.message ?? String(err) };
        }
      },
      updatePR: async (params: any) => {
        try {
          const ws = workspaceManager.findWorkspaceByPath(params.workspacePath);
          if (!ws) return { success: false, error: "Workspace not found." };
          const vcsType = workspaceManager.getVCSType(ws.repoPath);
          const prState = sessionStateManager.getPRState(params.workspacePath);
          await updatePRAction(params.workspacePath, vcsType, prState?.bookmarkName);
          return { success: true };
        } catch (err: any) {
          return { success: false, error: err.message ?? String(err) };
        }
      },
      getOpenPRState: async (params: any) => {
        return sessionStateManager.getPRState(params.workspacePath);
      },
      setOpenPRState: async (params: any) => {
        sessionStateManager.savePRState(params.workspacePath, params.prState);
      },

      // --- Progress View ---
      getProgressData: async (params: any) => {
        const forceRefresh = params?.forceRefresh ?? false;
        if (forceRefresh) clearPRDetailCache();

        const repos = workspaceManager.getRepos();
        const results: any[] = [];
        const allActivityStates = activityTracker.allCWDStates();
        const backgroundRefreshes: Promise<void>[] = [];

        for (const repo of repos) {
          const workspaces = workspaceManager.getWorkspaces(repo.id);
          for (const ws of workspaces) {
            const sidebarInfo = await workspaceManager.getSidebarInfo(ws.path);
            const prState = sessionStateManager.getPRState(ws.path);
            const monitorConfig = prMonitor.getMonitorConfig(ws.path);
            const activity = allActivityStates[ws.path];
            const hasDiffChanges =
              (sidebarInfo.diffStats?.additions ?? 0) +
              (sidebarInfo.diffStats?.deletions ?? 0) >
              0;

            // Determine stage
            let stage: string;
            let prDetail = undefined;
            let prURL = prState?.prURL;
            const branch = sidebarInfo.bookmarkName;

            if (forceRefresh && branch) {
              // Force refresh: fetch fresh PR data synchronously for all workspaces with branches
              const detail = await getPRDetail(ws.repoPath, branch);
              if (detail) {
                prDetail = detail;
                prURL = prURL ?? detail.prURL;
                stage = detail.state === "merged" ? "merged" : "pullRequest";
              } else if (prState?.prURL) {
                stage = "pullRequest";
              } else if (hasDiffChanges || activity !== undefined) {
                stage = "inDevelopment";
              } else {
                stage = "new";
              }
            } else {
              // Normal path: use cached PR data for instant response
              const cachedPR = branch ? getPRDetailCached(ws.repoPath, branch) : null;

              if (prState?.prURL || cachedPR) {
                if (cachedPR) {
                  prDetail = cachedPR;
                  prURL = prURL ?? cachedPR.prURL;
                  stage = cachedPR.state === "merged" ? "merged" : "pullRequest";
                } else if (branch) {
                  stage = "pullRequest";
                  backgroundRefreshes.push(
                    getPRDetail(ws.repoPath, branch).then(() => { }),
                  );
                } else {
                  stage = "pullRequest";
                }
              } else if (hasDiffChanges || activity !== undefined) {
                stage = "inDevelopment";
                if (branch) {
                  backgroundRefreshes.push(
                    getPRDetail(ws.repoPath, branch).then(() => { }),
                  );
                }
              } else {
                stage = "new";
              }
            }

            // Workspace metadata (created date from filesystem, last opened from cache)
            const meta = getWorkspaceMeta(ws.path);
            const createdAt = await resolveWorkspaceCreatedAt(ws.path);

            // Plan file lookup — derives sessionId from the persisted pane
            // tree (in-memory) and uses a permanent sessionId→slug cache so
            // the hot path is one map lookup + one existsSync per workspace.
            let planPath: string | undefined;
            const claudeSessionId = sessionStateManager.getFirstClaudeSessionId(ws.path);
            if (claudeSessionId) {
              planPath = resolveSessionPlanPath(claudeSessionId, ws.path) ?? undefined;
            }

            results.push({
              workspaceId: ws.id,
              workspacePath: ws.path,
              workspaceName: ws.name,
              repoName: repo.name,
              repoPath: ws.repoPath,
              stage,
              branchName: sidebarInfo.bookmarkName,
              diffStats: sidebarInfo.diffStats,
              activityState: activity,
              prDetail,
              isMonitored: !!monitorConfig,
              prURL,
              createdAt,
              lastOpenedAt: meta.lastOpenedAt,
              planPath,
            });
          }
        }

        // Let background fetches run without blocking the response
        if (backgroundRefreshes.length > 0) {
          Promise.all(backgroundRefreshes).catch(() => { });
        }

        return results;
      },
      getPRDetail: async (params: any) => {
        return await getPRDetail(params.repoPath, params.branch);
      },
      notifyWorkspaceOpened: (params: any) => {
        setWorkspaceLastOpened(params.workspacePath);
        if (params?.workspacePath) {
          sessionStateManager.setSelectedWorkspacePath(params.workspacePath);
          void sessionStateManager.flush();
        }
      },

      // --- Scheduled Work ---
      getScheduledWorkData: async () => {
        return await scheduledWorkManager.data();
      },
      createScheduledTask: async (params: any) => {
        return await scheduledWorkManager.createTask(params);
      },
      updateScheduledTask: async (params: any) => {
        return await scheduledWorkManager.updateTask(params.taskId, params.patch);
      },
      deleteScheduledTask: async (params: any) => {
        return await scheduledWorkManager.deleteTask(params.taskId);
      },
      runScheduledTaskNow: async (params: any) => {
        return await scheduledWorkManager.runTaskNow(params.taskId);
      },
      cancelScheduledRun: async (params: any) => {
        return await scheduledWorkManager.cancelRun(params.runId);
      },

      // --- PR Review (create workspace for PR) ---
      startPRReview: async (params: any) => {
        return await startPRReview(workspaceManager, params.repoId, params.prNumber);
      },

      // --- Code Review view ---
      getCodeReviewLists: async (params: any) => {
        return await getCodeReviewLists(!!params?.forceRefresh);
      },
      getCodeReviewDetail: async (params: any) => {
        return await getCodeReviewDetail(codeReviewLookup, params.owner, params.repo, params.number);
      },
      getCodeReviewDiff: async (params: any) => {
        return await getCodeReviewDiff(params.owner, params.repo, params.number);
      },
      submitCodeReview: async (params: any) => {
        return await submitCodeReview(params.owner, params.repo, params.number, params.event, params.body ?? "");
      },
      mergeCodeReviewPR: async (params: any) => {
        return await mergeCodeReviewPR(params.owner, params.repo, params.number, params.method, params.headOid);
      },
      markCodeReviewPRReady: async (params: any) => {
        return await markCodeReviewPRReady(params.owner, params.repo, params.number);
      },
      addCodeReviewReviewer: async (params: any) => {
        return await addCodeReviewReviewer(params.owner, params.repo, params.number, params.login);
      },
      checkoutCodeReviewPR: async (params: any) => {
        const res = await checkoutPRWorkspace(codeReviewCheckoutDeps, params.owner, params.repo, params.number);
        return res.ok ? { ok: true as const, workspacePath: res.workspacePath, warning: res.warning } : res;
      },
      askAgentAboutPR: async (params: any) => {
        if (!isCodeReviewAgentKind(params.agent)) {
          return { ok: false as const, error: "Unknown agent." };
        }
        const checkout = await checkoutPRWorkspace(codeReviewCheckoutDeps, params.owner, params.repo, params.number);
        if (!checkout.ok) return checkout;
        let agentId: string;
        try {
          const launched = await controlService.launchAgent({
            agent: params.agent,
            workspace: checkout.workspacePath,
            prompt: buildAgentPrompt(
              {
                owner: params.owner,
                repo: params.repo,
                number: params.number,
                url: `https://github.com/${params.owner}/${params.repo}/pull/${params.number}`,
                title: checkout.title,
                headRefOid: checkout.headRefOid,
                upToDate: checkout.upToDate,
              },
              typeof params.question === "string" ? params.question : "",
            ),
            label: `PR #${params.number}`,
            // The webview moves the user to the tab itself, and only if they
            // are still on this PR when the (possibly slow) checkout finishes.
            focus: false,
          });
          agentId = launched.id;
        } catch (err: any) {
          return { ok: false as const, error: err?.message ?? String(err) };
        }
        return {
          ok: true as const,
          workspacePath: checkout.workspacePath,
          agentId,
          warning: checkout.warning,
        };
      },

      // --- PR Feedback (Feature 3) ---
      getPRMonitorStatus: (params: any) => {
        const config = prMonitor.getMonitorConfig(params.workspacePath);
        if (!config) return null;
        return {
          monitoring: true as const,
          prNumber: config.prNumber,
          prURL: config.prURL,
          owner: config.owner,
          repo: config.repo,
        };
      },
      startPRMonitor: async (params: any) => {
        await prMonitor.startMonitor({
          workspacePath: params.workspacePath,
          prNumber: params.prNumber,
          prURL: params.prURL,
          owner: params.owner,
          repo: params.repo,
        });
      },
      stopPRMonitor: (params: any) => {
        prMonitor.stopMonitor(params.workspacePath);
      },
      getPRDrafts: (params: any) => {
        return prMonitor.getDrafts(params.workspacePath);
      },
      approveDraft: async (params: any) => {
        return await prMonitor.approveDraft(params.draftId);
      },
      dismissDraft: (params: any) => {
        prMonitor.dismissDraft(params.draftId, params.abandon);
      },
      pollNow: async (params: any) => {
        await prMonitor.pollNow(params.workspacePath);
      },
      getLastPoll: (params: any) => {
        return prMonitor.getLastPoll(params.workspacePath);
      },
      updateDraftText: (params: any) => {
        prMonitor.updateDraftText(params.draftId, params.text);
      },

      // --- VCS Commit View ---
      getVCSStatus: async (params: any) => {
        // For JJ, "changed" means files in the current @ change (what
        // `jj status` reports). JJ tracks every edit as part of the working-
        // copy change, so Git-style uncommitted-vs-committed doesn't apply.
        const ws = workspaceManager.findWorkspaceByPath(params.workspacePath);
        if (ws && workspaceManager.getVCSType(ws.repoPath) === VCSType.JJ) {
          const changedFiles = await jjGetChangedFiles(params.workspacePath, "@");
          return {
            branch: "",
            ahead: 0,
            behind: 0,
            files: changedFiles.map((f) => ({
              path: f.path,
              changeType: f.changeType,
              staged: false,
            })),
          };
        }
        return await getVCSStatus(params.workspacePath);
      },
      vcsStageFiles: async (params: any) => {
        await vcsStageFiles(params.workspacePath, params.paths);
      },
      vcsUnstageFiles: async (params: any) => {
        await vcsUnstageFiles(params.workspacePath, params.paths);
      },
      vcsStageAll: async (params: any) => {
        await vcsStageAll(params.workspacePath);
      },
      vcsUnstageAll: async (params: any) => {
        await vcsUnstageAll(params.workspacePath);
      },
      vcsRevertFiles: async (params: any) => {
        return await vcsRevertFiles(params.workspacePath, params.paths);
      },
      vcsCommit: async (params: any) => {
        return await vcsCommit(params.workspacePath, params.message, params.amend);
      },
      vcsPush: async (params: any) => {
        return await vcsPush(params.workspacePath);
      },
      vcsGetFileDiff: async (params: any) => {
        return await vcsGetFileDiff(params.workspacePath, params.filePath, params.staged);
      },

      // --- Git Commit/Scope Selection ---
      gitGetRecentCommits: async (params: any) => {
        return await gitGetRecentCommits(params.workspacePath, params.count);
      },
      gitGetScopedFiles: async (params: any) => {
        return await gitGetScopedFiles(params.workspacePath, params.scope, params.commitRef);
      },
      gitGetScopedFileDiff: async (params: any) => {
        return await gitGetScopedFileDiff(params.workspacePath, params.scope, params.filePath, params.commitRef);
      },

      // --- Git Branch / Remote Operations ---
      gitListBranchesAndRemotes: async (params: any) => {
        return await gitListBranchesAndRemotes(params.workspacePath);
      },
      gitPull: async (params: any) => {
        return await gitPull(params.workspacePath);
      },
      gitFetchAll: async (params: any) => {
        return await gitFetchAll(params.workspacePath);
      },
      gitPushBranch: async (params: any) => {
        return await gitPushBranch(params.workspacePath, params.branch, params.remote);
      },
      gitMergeBranch: async (params: any) => {
        return await gitMergeBranch(params.workspacePath, params.branch);
      },
      gitRebaseOnto: async (params: any) => {
        return await gitRebaseOnto(params.workspacePath, params.branch);
      },

      // --- JJ (Jujutsu) VCS View ---
      jjLog: async (params: any) => {
        return await jjLog(params.workspacePath, params.revset);
      },
      jjNew: async (params: any) => {
        return await jjNew(params.workspacePath, params.revisions);
      },
      jjFetch: async (params: any) => {
        return await jjFetch(params.workspacePath, params.remote, params.allRemotes);
      },
      jjPush: async (params: any) => {
        return await jjPush(params.workspacePath, params.bookmark, params.allTracked);
      },
      jjUndo: async (params: any) => {
        return await jjUndo(params.workspacePath);
      },
      jjDescribe: async (params: any) => {
        return await jjDescribe(params.workspacePath, params.revision, params.description);
      },
      jjAbandon: async (params: any) => {
        return await jjAbandon(params.workspacePath, params.revision);
      },
      jjGetChangedFiles: async (params: any) => {
        return await jjGetChangedFiles(params.workspacePath, params.revision);
      },
      jjGetFileDiff: async (params: any) => {
        return await jjGetFileDiff(params.workspacePath, params.revision, params.filePath);
      },
      jjGetBookmarks: async (params: any) => {
        return await jjGetBookmarks(params.workspacePath);
      },
      jjEdit: async (params: any) => {
        return await jjEdit(params.workspacePath, params.revision);
      },
      jjBookmarkSet: async (params: any) => {
        return await jjBookmarkSet(params.workspacePath, params.revision, params.name, params.track);
      },
      jjRebase: async (params: any) => {
        return await jjRebase(params.workspacePath, params.revision, params.destination);
      },
      jjGetRestorePreview: async (params: any) => {
        return await jjGetRestorePreview(
          params.workspacePath, params.targetRevision,
          params.sourceRevision, params.filePath,
        );
      },
      jjRestore: async (params: any) => {
        return await jjRestore(
          params.workspacePath, params.targetRevision,
          params.sourceRevision, params.filePath,
        );
      },
      jjGetRangeChangedFiles: async (params: any) => {
        return await jjGetRangeChangedFiles(params.workspacePath, params.fromRevision, params.toRevision);
      },
      jjGetRangeFileDiff: async (params: any) => {
        return await jjGetRangeFileDiff(params.workspacePath, params.fromRevision, params.toRevision, params.filePath);
      },

      // --- Open In (external editors) ---
      getInstalledEditors: () => getInstalledEditors(),
      openInEditor: (params: any) => openInEditor(params.editorId, params.directory),
      openExternalUrl: (params: any) => openExternalUrl(params.url),

      // --- Browser DNS ---
      // Uses Bun.dns.lookup (getaddrinfo) rather than Bun.dns.resolve (c-ares).
      // Why: c-ares bypasses macOS's System Configuration framework, so it ignores
      // VPN-injected scoped/split-DNS resolvers — making VPN-only hostnames appear
      // unresolvable even when WKWebView (which uses NSURLSession + the system
      // resolver) can reach them fine.
      resolveDns: async (params: any) => {
        try {
          await (Bun.dns as any).lookup(params.hostname);
          return { ok: true };
        } catch (err: any) {
          return { ok: false, error: err?.code ?? err?.message ?? "DNS lookup failed" };
        }
      },

      // --- HTTP Remote Control Server ---
      startHttpServer: (params: any) => {
        const config = {
          enabled: true,
          port: params.port ?? 7778,
          hostname: params.hostname ?? "127.0.0.1",
          token: params.token || generateToken(),
        };
        return httpServer.start(config);
      },
      stopHttpServer: () => {
        httpServer.stop();
      },
      getHttpServerStatus: () => {
        if (httpServer.isRunning()) {
          return {
            running: true,
            port: httpServer.getPort(),
            hostname: httpServer.getHostname(),
            token: httpServer.getToken(),
          };
        }
        const lastError = httpServer.getLastError();
        return { running: false, ...(lastError ? { error: lastError } : {}) };
      },
      consumePendingPrompt: (params: any) => {
        const data = consumePendingData(params.workspacePath);
        return { prompt: data?.prompt ?? null, planMode: data?.planMode ?? null };
      },
      getNetworkInterfaces: () => {
        const ifaces = networkInterfaces();
        const results: Array<{ name: string; address: string; family: string }> = [];
        for (const [name, entries] of Object.entries(ifaces)) {
          if (!entries) continue;
          for (const entry of entries) {
            if (entry.family === "IPv4" && !entry.internal) {
              results.push({ name, address: entry.address, family: "IPv4" });
            }
          }
        }
        return results;
      },

      // --- LSP (Stream J) ---
      lspListServers: () => lspRpc.listServers(),
      lspRestartServer: (params: any) => lspRpc.restartServer(params.serverId),
      lspStopServer: (params: any) => lspRpc.stopServer(params.serverId),
      lspGetServerLog: (params: any) => lspRpc.getServerLog(params.serverId),
      lspMemoryWatchStart: () => lspRpc.memoryWatchStart(),
      lspMemoryWatchStop: () => { lspRpc.memoryWatchStop(); },
      lspDidOpen: (params: any) => lspRpc.didOpen(params),
      lspDidChange: (params: any) => lspRpc.didChange(params),
      lspDidClose: (params: any) => { lspRpc.didClose(params); },
      lspHover: (params: any) => lspRpc.hover(params),
      lspDefinition: (params: any) => lspRpc.definition(params),
      lspCompletion: (params: any) => lspRpc.completion(params),
      lspReferences: (params: any) => lspRpc.references(params),
      lspDocumentSymbols: (params: any) => lspRpc.documentSymbols(params),
      lspPrepareRename: (params: any) => lspRpc.prepareRename(params),
      lspRename: (params: any) => lspRpc.rename(params),
      lspSignatureHelp: (params: any) => lspRpc.signatureHelp(params),
      lspInlayHints: (params: any) => lspRpc.inlayHints(params),
      lspCodeActions: (params: any) => lspRpc.codeActions(params),
      lspExecuteCommand: (params: any) => lspRpc.executeCommand(params),
      lspFormatting: (params: any) => lspRpc.formatting(params),
      lspRangeFormatting: (params: any) => lspRpc.rangeFormatting(params),

      // --- Formatters (Phase 2: provider-tier formatBuffer) ---
      formatBuffer: async (params: any) => ({ result: await formatterService.formatBuffer(params) }),
      listFormattersForLanguage: (params: any) => formatterService.listFormattersForLanguage(params),
      resolveSaveConfig: (params: any) => formatterService.resolveSaveConfig(params),
      getEditorconfig: (params: any) => formatterService.getEditorconfig(params),

      // --- Agent inbox (deferred / queued incoming agent replies) ---
      getAgentPendingMessages: (params: any) =>
        controlService.getPendingInboxState(params.terminalId),
      deliverAgentPendingMessages: (params: any) =>
        controlService.deliverPendingMessagesNow(params.terminalId, params.messageId),
      dismissAgentPendingMessages: (params: any) =>
        controlService.dismissPendingMessages(params.terminalId, params.messageId),
    },
    messages: {
      // --- Terminal I/O (Stream A) ---
      writeToTerminal: (msg: any) => {
        if (typeof msg?.id === "string" && typeof msg?.data === "string") {
          if (attentionManager.handleTerminalInput(msg.id, msg.data)) {
            const pid = ptyManager.getPid(msg.id);
            if (pid !== undefined) {
              ptyManager.noteHookEvent(msg.id, { event_type: INPUT_RESPONSE_EVENT, pid });
            }
          }
          controlService.handleHumanTerminalInput(msg.id, msg.data);
        } else {
          ptyManager.write(msg.id, msg.data);
        }
      },
      clipboardWrite: (msg: any) => {
        const proc = Bun.spawn(["pbcopy"], { stdin: "pipe" });
        proc.stdin.write(msg.text);
        proc.stdin.end();
      },
      showNotification: (msg: any) => {
        Utils.showNotification({ title: msg.title, body: msg.body });
      },
      terminalOscNotification: (msg: any) => {
        attentionManager.handleOscNotification({
          terminalId: msg.terminalId,
          workspacePath: msg.workspacePath,
          tabKind: msg.tabKind,
          title: msg.title,
          body: msg.body,
        });
      },
      attentionVisibilityChanged: (msg: any) => {
        // Native BrowserWindow focus/blur (and NSApplication.isActive) is the
        // single source of truth for window focus, so clicking into a split
        // <electrobun-webview> browser pane never marks Tempest as unfocused.
        attentionManager.updateVisibleTerminals(
          Array.isArray(msg.visibleTerminalIds) ? msg.visibleTerminalIds : [],
        );
      },
      markTerminalSeen: (msg: any) => {
        if (msg?.terminalId) attentionManager.markTerminalSeen(msg.terminalId);
      },
      markAllSeen: () => {
        attentionManager.markAllSeen();
      },
      restoreUnseenTerminals: async (msg: any) => {
        // Hook history from sessions that kept running is applied first: it
        // ends seen turns as idle, and the saved markers go on top of that.
        await hooksCaughtUp;
        sessionStateRestored = true;
        if (!nativeFocusEventSeen) {
          const active = nativeAttentionBridge.isAppActive();
          attentionManager.setWindowFocused(active);
          try {
            win.webview.rpc.send.windowFocusChanged({ focused: active });
          } catch { /* webview not ready yet */ }
        }
        if (Array.isArray(msg?.entries) && msg.entries.length > 0) {
          attentionManager.restoreUnseenTerminals(msg.entries);
        }
        const snap = attentionManager.getSnapshot();
        const unseenIds = new Set<string>();
        for (const [id, rec] of Object.entries(snap.byTerminalId)) {
          if (rec.state === "done_unseen") unseenIds.add(id);
        }
        sessionStateManager.updateUnseenDone(unseenIds);
        void sessionStateManager.flush();
      },
      syncTerminalMetadata: (msg: any) => {
        if (Array.isArray(msg?.entries)) {
          attentionManager.syncTerminalMetadata(msg.entries);
        }
      },

      // --- Pane state sync (Stream B + D) ---
      paneTreeChanged: (_msg: any) => {
        enrichTreeWithSessionIds(_msg.tree, _msg.workspacePath);
        enrichTreeWithShellCwds(_msg.tree);
        if (sessionStateRestored) {
          const snap = attentionManager.getSnapshot();
          const stampUnseen = (node: any): void => {
            if (!node) return;
            if (node.type === "leaf" && node.pane?.tabs) {
              for (const tab of node.pane.tabs) {
                if (!tab.terminalId) continue;
                if (snap.byTerminalId[tab.terminalId]?.state === "done_unseen") {
                  tab.unseenDone = true;
                } else {
                  delete tab.unseenDone;
                }
              }
            } else if (node.type === "split" && node.children) {
              for (const child of node.children) stampUnseen(child);
            }
          };
          stampUnseen(_msg.tree);
        }
        sessionStateManager.savePaneState(_msg.workspacePath, _msg.tree);
        if (!_msg.keepSelectedWorkspace) {
          sessionStateManager.setSelectedWorkspacePath(_msg.workspacePath);
        }

        // Some updates (e.g. Pi session path discovery) should be persisted
        // immediately to reduce loss risk on abrupt shutdown.
        if (_msg.flushNow) {
          void sessionStateManager.flush();
        }
      },

      paneTreesRestored: (msg: any) => {
        for (const entry of msg?.trees ?? []) {
          enrichTreeWithSessionIds(entry.tree, entry.workspacePath);
          sessionStateManager.savePaneState(entry.workspacePath, entry.tree);
        }
        void sessionStateManager.flush();
        void reopenUntabbedSessions();
      },

      // --- Terminal scrollback persistence ---
      terminalScrollbackUpdate: (msg: any) => {
        const { entries } = msg as {
          entries: Array<{ terminalId: string; scrollback: string; cwd?: string }>;
        };
        const cwds = new Map<string, string>();
        for (const entry of entries) {
          scrollbackCache.set(entry.terminalId, {
            scrollback: entry.scrollback,
            cwd: entry.cwd,
          });
          void scrollbackStore
            .write(entry.terminalId, { scrollback: entry.scrollback, cwd: entry.cwd })
            .catch((err) =>
              console.log(
                `[main] ScrollbackStore.write failed for ${entry.terminalId}: ${err}`,
              ),
            );
          if (entry.cwd) cwds.set(entry.terminalId, entry.cwd);
        }
        if (cwds.size > 0) sessionStateManager.updateShellCwds(cwds);
      },

      // --- Window controls ---
      windowClose: () => { win.close(); },
      windowMinimize: () => { win.minimize(); },
      windowMaximize: () => {
        if (win.isMaximized()) {
          win.unmaximize();
        } else {
          win.maximize();
        }
      },

      // --- Stats (optional) ---
      saveLatencyStats: (_msg: any) => { },
    },
  },
});

// Create the main window
const win: any = new BrowserWindow({
  title: "Tempest",
  url: "views://main/index.html",
  frame: { width: 1400, height: 900, x: 100, y: 100 },
  titleBarStyle: "hiddenInset",
  rpc,
});

// Vertically align the macOS traffic-light buttons with the icons in the
// ViewModeBar (sidebar toggle on the left, HTTP indicator on the right).
// (x, y) is the top-left of the close button, measured from the window's
// top-left. The ViewModeBar is ~34px tall (pt-2.5 pb-1 around a 28px button,
// see components/layout/ViewModeBar.tsx), and its icons render with their
// visible centers near y≈22 — pulling the lights up from the AppKit default
// keeps them level with those icons instead of drifting below.
win.setWindowButtonPosition(12, 12);

win.on("focus", () => {
  nativeFocusEventSeen = true;
  nativeAttentionBridge.refreshPermissionStatus();
  attentionManager.setWindowFocused(true);
  try {
    win.webview.rpc.send.windowFocusChanged({ focused: true });
  } catch { /* webview not ready yet */ }
});
win.on("blur", () => {
  nativeFocusEventSeen = true;
  attentionManager.setWindowFocused(false);
  try {
    win.webview.rpc.send.windowFocusChanged({ focused: false });
  } catch { /* webview not ready yet */ }
});

// --- Stream A: Wire PTY output/exit to webview ---
// Before the webview attaches, RPC sends throw synchronously — swallow those
// silently. Once we've seen one successful send we flip `webviewSendReady` and
// any later failure is a real bug (serialization, transport, post-shutdown),
// so we log it instead of hiding it.
let webviewSendReady = false;

ptyManager.onOutput((id, data, seq) => {
  try {
    win.webview.rpc.send.terminalOutput({ id, data, seq });
    webviewSendReady = true;
  } catch (err) {
    if (webviewSendReady) {
      console.warn("[main] terminalOutput send failed:", err);
    }
  }
});

ptyManager.onExit((id, exitCode) => {
  antigravityConversationByTerminal.delete(id);
  hooksActiveByTerminal.delete(id);
  if (!isShuttingDown) {
    attentionManager.handleTerminalExit(id);
  }
  controlService.handleTerminalExit(id, exitCode);
  void sessionManager.cleanupSessionArtifacts(id);
  try {
    win.webview.rpc.send.terminalExit({ id, exitCode });
    webviewSendReady = true;
  } catch (err) {
    if (webviewSendReady) {
      console.warn("[main] terminalExit send failed:", err);
    }
  }
});

// --- Stream A (remote): Fan-out PTY output/exit to Tempest Remote WS clients ---
ptyManager.onOutput((id, data, seq) => {
  remoteHub.broadcast(id, data, seq);
});

ptyManager.onExit((id, exitCode) => {
  remoteHub.notifyExit(id, exitCode);
});

// --- Stream D: Wire push notifications ---
workspaceManager.onWorkspacesChanged = (repoId, workspaces) => {
  try {
    win.webview.rpc.send.workspacesChanged({ repoId, workspaces });
  } catch { /* webview not ready yet */ }
};
workspaceManager.onSidebarInfoUpdated = (workspacePath, info) => {
  try {
    win.webview.rpc.send.sidebarInfoUpdated({ workspacePath, info });
  } catch { /* webview not ready yet */ }
};
workspaceManager.onConfigChanged = (config) => {
  perfTrace.configure(config.performanceLogging);
  attentionManager.handleConfigChanged();
  try {
    win.webview.rpc.send.configChanged(config);
  } catch { /* webview not ready yet */ }
  // Tear down running LSP servers when the master switch flips on. Re-enabling
  // doesn't eagerly respawn — servers come back lazily on the next file open.
  if (config.lspDisabled) {
    void lspRpc.tearDownAll();
  }
};

// --- Stream J: Wire LSP push notifications ---
lspPush.diagnostics = (uri, diagnostics) => {
  try {
    win.webview.rpc.send.lspDiagnostics({ uri, diagnostics });
  } catch { /* webview not ready yet */ }
};
lspPush.serverState = (state) => {
  try {
    win.webview.rpc.send.lspServerStateChanged({ state });
  } catch { /* webview not ready yet */ }
};
lspPush.memorySamples = (samples) => {
  try {
    win.webview.rpc.send.lspMemoryUpdate({ samples });
  } catch { /* webview not ready yet */ }
};

// --- Stream H: Wire PR feedback push notifications ---
prMonitor.onDraftsChanged = (workspacePath) => {
  try {
    const drafts = prMonitor.getDrafts(workspacePath);
    win.webview.rpc.send.prDraftsChanged({ workspacePath, drafts });
  } catch { /* webview not ready yet */ }
};

// --- Stream I: Wire custom script output push notifications ---
workspaceManager.onScriptOutput = (runId, data) => {
  try {
    win.webview.rpc.send.scriptOutput({ runId, data });
  } catch { /* webview not ready yet */ }
};
workspaceManager.onScriptExit = (runId, exitCode) => {
  try {
    win.webview.rpc.send.scriptExit({ runId, exitCode });
  } catch { /* webview not ready yet */ }
};

// --- HTTP Server: Wire push notifications ---
httpServer.onSelectWorkspace = (workspacePath) => {
  try {
    win.webview.rpc.send.selectWorkspace({ workspacePath });
  } catch { /* webview not ready yet */ }
};

// --- Stream E: Application Menu ---
ApplicationMenu.setApplicationMenu([
  {
    label: "Tempest",
    submenu: [
      { role: "about" },
      { label: "Settings...", action: "settings", accelerator: "Cmd+," },
      { type: "separator" },
      { role: "hide" },
      { role: "hideOthers" },
      { role: "showAll" },
      { type: "separator" },
      // Plain Quit follows the "When Tempest quits" setting. These two say
      // which outcome you want regardless of it.
      { role: "quit" },
      { label: "Quit and Keep Sessions Running", action: "quit-keep-sessions" },
      { label: "Quit and Stop All Sessions", action: "quit-stop-sessions", accelerator: "Cmd+Alt+Q" },
    ],
  },
  {
    label: "File",
    submenu: [
      { label: "New Workspace", action: "new-workspace", accelerator: "Cmd+N" },
      { label: "Add Repository...", action: "add-repo", accelerator: "Cmd+O" },
      { label: "Open File...", action: "open-file", accelerator: "Cmd+P" },
      { type: "separator" },
      { role: "close" },
    ],
  },
  {
    label: "Edit",
    submenu: [
      { role: "undo" },
      { role: "redo" },
      { type: "separator" },
      { role: "cut" },
      { role: "copy" },
      { role: "paste" },
      { role: "selectAll" },
    ],
  },
  {
    label: "View",
    submenu: [
      { label: "Toggle Sidebar", action: "toggle-sidebar" },
      { label: "Command Palette", action: "command-palette", accelerator: "Cmd+Shift+P" },
      { type: "separator" },
      { label: "Progress", action: "view-progress", accelerator: "Cmd+5" },
      { label: "Scheduled Work", action: "view-scheduled-work" },
      { label: "Terminal", action: "view-terminal", accelerator: "Cmd+1" },
      { label: "VCS", action: "view-vcs", accelerator: "Cmd+2" },
      { label: "Code Review", action: "view-code-review", accelerator: "Cmd+4" },
      { type: "separator" },
      { label: "Toggle Developer Tools", action: "toggle-devtools", accelerator: "Cmd+Alt+I" },
    ],
  },
  {
    label: "Window",
    submenu: [
      { role: "minimize" },
      { role: "zoom" },
      { type: "separator" },
      { role: "bringAllToFront" },
    ],
  },
  {
    label: "Help",
    submenu: [
      { label: "Keymap", action: "show-keymap" },
    ],
  },
]);

ApplicationMenu.on("application-menu-clicked", (event: any) => {
  const action = event?.action ?? event?.data?.action;
  if (action === "quit-keep-sessions") {
    quitTempest("keep");
    return;
  }
  if (action === "quit-stop-sessions") {
    quitTempest("stop");
    return;
  }
  if (action && typeof action === "string") {
    (rpc.send as any).menuAction({ action });
  }
});

// --- Async initialization ---
(async () => {
  // Migrate data from legacy directories (~/.tempest, ~/Library/Application Support/Tempest)
  // into ~/.config/tempest. Safe to remove after a few versions.
  runMigration();

  // Load config and update SessionManager
  try {
    const config = await loadConfig();
    perfTrace.configure(config.performanceLogging);
    sessionManager.updateConfig(config);
    console.log("[main] Config loaded:", config.workspaceRoot, "claudeArgs:", config.claudeArgs);
  } catch (err) {
    console.error("[main] Config load failed, using defaults:", err);
  }

  try {
    await sessionStateManager.load();

    // Migrate pre-split state: old session-state.json had scrollbackContent
    // inlined on terminal tabs. Move any such entries into ScrollbackStore
    // files and strip them from the in-memory tree. The next flush writes
    // out the slimmed session-state.json.
    const legacy = sessionStateManager.extractInlineScrollback();
    if (legacy.size > 0) {
      console.log(
        `[main] Migrating ${legacy.size} inline scrollback entries to ScrollbackStore`,
      );
      await Promise.all(
        Array.from(legacy, ([id, rec]) =>
          scrollbackStore
            .write(id, rec)
            .catch((err) =>
              console.warn(`[main] Migration write failed for ${id}: ${err}`),
            ),
        ),
      );
      await sessionStateManager.flush();
    }

    // Initial GC now that state is fully loaded, then every 60s thereafter.
    const liveIds = sessionStateManager.collectLiveTerminalIds();
    const { deleted } = await perfTrace.measure(
      "scrollback.initialGc",
      { terminalCount: liveIds.size },
      () => scrollbackStore.gc(liveIds),
    );
    if (deleted > 0) {
      console.log(`[main] ScrollbackStore GC removed ${deleted} orphaned file(s)`);
    }

    // Warm the in-memory cache so remote clients attaching before the
    // webview's first scrollback update still get persisted scrollback.
    const warmup = await scrollbackStore.readMany(liveIds);
    for (const [id, rec] of warmup) {
      if (!scrollbackCache.has(id)) scrollbackCache.set(id, rec);
    }

    scrollbackGcTimer = setInterval(() => {
      const ids = sessionStateManager.collectLiveTerminalIds();
      // Also prune in-memory cache of terminals no longer in any tree.
      for (const cachedId of scrollbackCache.keys()) {
        if (!ids.has(cachedId)) scrollbackCache.delete(cachedId);
      }
      void perfTrace
        .measure("scrollback.gc", { terminalCount: ids.size }, () =>
          scrollbackStore.gc(ids),
        )
        .catch((err) => console.log(`[main] ScrollbackStore GC failed: ${err}`));
    }, 60_000);
  } catch (err) {
    console.error("[main] SessionStateManager preload failed:", err);
  }

  await ensureWorkspaceManagerInitialized();
  await scheduledWorkManager.start();

  // `replayed` is true for events from tempest-ptyd's journal, handed over on
  // connect. They update state exactly like live events but are not
  // forwarded as fresh activity. The journal covers the daemon's whole life,
  // so `attended` separates what an earlier run of the app already showed
  // from what happened while Tempest was closed.
  const handleHookEvent = (
    event: HookEvent,
    replayed: boolean,
    attended = true,
    historyLost = false,
  ): void => {
      // The app's own note that a prompt was answered. Live, it is an echo
      // of something already applied; replayed, it closes the prompt again.
      if (event.eventType === INPUT_RESPONSE_EVENT) {
        if (replayed) {
          const terminalId = ptyManager.findTerminalByPid(event.pid);
          if (terminalId) attentionManager.clearNeedsInput(terminalId);
        }
        return;
      }
      // A journal that has dropped this agent's early events has dropped its
      // user_prompt with them; that much activity means it was in real use.
      if (replayed && historyLost) activityTracker.assumeActivated(event.pid);

      // Pi session discovery: the Tempest-owned Pi extension fires this
      // event on session_start with transcriptPath = the .jsonl session
      // file. We resolve the terminalId from Pi's PID and route the path
      // through the same sessionIdResolved RPC Claude's watcher uses.
      if (event.eventType === "pi_session_start") {
        const terminalId = ptyManager.findTerminalByPid(event.pid);
        const sessionPath = event.transcriptPath;
        if (terminalId && sessionPath) {
          try {
            win.webview.rpc.send.sessionIdResolved({
              terminalId,
              sessionId: sessionPath,
            });
          } catch { /* webview not ready yet */ }
        }
        return;
      }

      if (event.cwd) {
        event.cwd = workspacePathForHookCwd(
          event.cwd,
          workspaceManager.getAllWorkspaces().map((ws) => ws.path),
        );
      }

      // Antigravity: every hook payload carries the conversation id, so
      // session-id discovery rides on the activity hooks. Re-sent only
      // when it changes (e.g. after /new or /fork in the same tab).
      if (event.agent === "antigravity" && event.sessionId) {
        if (event.cwd) antigravityHistoryStore.recordWorkspace(event.sessionId, event.cwd);
        const terminalId = ptyManager.findTerminalByPid(event.pid);
        if (terminalId && antigravityConversationByTerminal.get(terminalId) !== event.sessionId) {
          antigravityConversationByTerminal.set(terminalId, event.sessionId);
          try {
            win.webview.rpc.send.sessionIdResolved({
              terminalId,
              sessionId: event.sessionId,
            });
          } catch { /* webview not ready yet */ }
        }
      }

      applyingSeenHookHistory = replayed && attended;
      try {
        activityTracker.handleEvent(event);
      } finally {
        applyingSeenHookHistory = false;
      }
      if (!replayed) {
        try {
          win.webview.rpc.send.hookEvent(event);
        } catch { /* webview not ready yet */ }
      }

      // Push aggregated activity state for the workspace this event belongs to
      if (event.cwd) {
        const pids = activityTracker.pidsForCWD(event.cwd);
        const state = activityTracker.aggregateState(pids);
        try {
          win.webview.rpc.send.workspaceActivityChanged({
            workspacePath: event.cwd,
            activityState: state ?? null,
            pid: event.pid,
          });
        } catch { /* webview not ready yet */ }
      }
  };

  try {
    hookListener.start((event) => handleHookEvent(event, false));
  } catch (err) {
    console.error("[main] HookEventListener start failed:", err);
  }

  // Daemon-hosted agents: apply what was held during startup, then go live.
  await adoptedTerminals;
  // Sessions that outlived the last quit get their agent-control state back
  // (kind, parent and sender links, inbox, queued messages).
  for (const { id, meta } of ptyManager.adoptedTerminalMeta()) {
    controlService.restoreTerminalRecord(id, meta as PersistedTerminalRecord);
  }
  hookSink = (payload, replayed, attended, historyLost) => {
    try {
      handleHookEvent(normalizeHookPayload(JSON.parse(payload)), replayed, attended, historyLost);
    } catch {
      // Ignore malformed messages
    }
  };
  for (const held of heldHookPayloads.splice(0)) hookSink(...held);
  // Only now is the replay history for the next launch: an app that died
  // before this point has shown none of it.
  ptyManager.confirmHooksSeen();
  markHooksCaughtUp();

  // Start MCP HTTP server for preview + agent-control tools
  try {
    const findWorkspaceByKey = (workspaceKey: string) => {
      const all = workspaceManager.getAllWorkspaces();
      return all.find(
        (w) =>
          w.id === workspaceKey
          || w.name === workspaceKey
          || w.path.endsWith(`/${workspaceKey}`),
      );
    };
    const resolveWorkspacePath = (workspaceKey: string): string =>
      findWorkspaceByKey(workspaceKey)?.path ?? workspaceKey;

    mcpServer.setControlService(
      controlService,
      // Strict workspace-id match for agent control (never fall back to ambiguous name/suffix);
      // if a workspace was renamed, mcp-agent-control-tools falls back via caller agentId.
      (workspaceKey) =>
        workspaceManager.getAllWorkspaces().find((w) => w.id === workspaceKey)?.path,
    );
    mcpServer.onShowWebpage = (workspaceKey, title, filePath, pageId) => {
      const workspacePath = resolveWorkspacePath(workspaceKey);
      try {
        win.webview.rpc.send.showWebpage({ title, filePath, workspacePath, pageId });
      } catch { /* webview not ready */ }
    };
    mcpServer.onShowMermaidDiagram = (workspaceKey, title, filePath, diagramId) => {
      const workspacePath = resolveWorkspacePath(workspaceKey);
      try {
        win.webview.rpc.send.showMermaidDiagram({ title, filePath, workspacePath, diagramId });
      } catch { /* webview not ready */ }
    };
    mcpServer.onShowMarkdown = (workspaceKey, title, filePath, markdownId) => {
      const workspacePath = resolveWorkspacePath(workspaceKey);
      try {
        win.webview.rpc.send.showMarkdown({ title, filePath, workspacePath, markdownId });
      } catch { /* webview not ready */ }
    };
    mcpServer.start();
    // Daemon-hosted agents reach this server through the daemon's front door.
    ptyManager.setMcpUpstream(mcpServer.getPort(), mcpServer.getToken());
  } catch (err) {
    console.error("[main] McpHttpServer start failed:", err);
  }

  // Start local-only Control API Unix socket server (independent of Tempest Remote)
  try {
    controlServer.start();
    controlInfoPath = controlServer.getInfoFilePath();
    ptyManager.setDefaultEnvProvider(() => ({
      TEMPEST_CONTROL_INFO: controlServer.getInfoFilePath(),
    }));
  } catch (err) {
    console.error("[main] ControlHttpServer start failed:", err);
  }

  activityTracker.startCleanupTimer();
  startSessionsWatcher();
  sessionStateManager.startAutoSave();

  // Codex: watch ~/.codex/sessions and route session-id discovery back
  // to the webview by matching the rollout's cwd to a live terminal.
  codexSessionWatcher.start((event) => {
    const terminalId = findCodexTerminalByCwd(event.cwd);
    if (!terminalId) return;
    try {
      win.webview.rpc.send.sessionIdResolved({
        terminalId,
        sessionId: event.sessionId,
      });
    } catch { /* webview not ready */ }
  });

  try {
    await historyAggregator.initializeAll();
    historyAggregator.startRefreshTimers();
    console.log("[main] History providers initialized");
  } catch (err) {
    console.error("[main] History providers init failed:", err);
  }

  // Auto-start HTTP server if configured
  try {
    const config = await loadConfig();
    if (config.httpServer?.enabled) {
      httpServer.start(config.httpServer);
    }
  } catch (err) {
    console.error("[main] HTTP server auto-start failed:", err);
  }
})();

// --- Shutdown cleanup (Stream A + D) ---
let shutdownPromise: Promise<void> | null = null;

/**
 * `sessions` says what happens to running terminals: "keep" leaves them in
 * tempest-ptyd for the next launch, "stop" ends them. Defaults to the
 * `sessionsOnQuit` setting.
 */
async function shutdown(sessions?: "keep" | "stop") {
  if (shutdownPromise) return shutdownPromise;

  shutdownPromise = (async () => {
    console.log("[main] Shutting down...");
    isShuttingDown = true;
    clearSessionsWatcherRetry();
    sessionsWatcher?.close();
    sessionsWatcher = null;

    // Collect final scrollback from webview before killing PTYs
    try {
      // The window may already be gone (quit by closing the last window), in
      // which case this request would never be answered.
      const result = await Promise.race([
        (win.webview.rpc as any).request.getTerminalScrollback(),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 2000)),
      ]);
      if (result?.entries) {
        const cwds = new Map<string, string>();
        const writes: Array<Promise<void>> = [];
        for (const entry of result.entries) {
          scrollbackCache.set(entry.terminalId, {
            scrollback: entry.scrollback,
            cwd: entry.cwd,
          });
          writes.push(
            scrollbackStore
              .write(entry.terminalId, {
                scrollback: entry.scrollback,
                cwd: entry.cwd,
              })
              .catch((err) =>
                console.warn(
                  `[main] ScrollbackStore.write (shutdown) failed for ${entry.terminalId}: ${err}`,
                ),
              ),
          );
          if (entry.cwd) cwds.set(entry.terminalId, entry.cwd);
        }
        await Promise.all(writes);
        if (cwds.size > 0) sessionStateManager.updateShellCwds(cwds);
      }
    } catch (e) {
      console.warn("[main] Failed to collect scrollback at shutdown:", e);
    }

    if (scrollbackGcTimer) {
      clearInterval(scrollbackGcTimer);
      scrollbackGcTimer = null;
    }

    // By default terminals keep running in tempest-ptyd and the next launch
    // reattaches. In-process terminals (no daemon) end with this process
    // either way.
    // The layout is saved first: stopping sessions can take several seconds,
    // and the quit must not be forced through before the state is on disk.
    await sessionStateManager.flush();
    if ((sessions ?? workspaceManager.getConfig().sessionsOnQuit ?? "keep") === "stop") {
      const remaining = await ptyManager.stopAll();
      if (remaining !== 0) {
        console.warn(`[main] ${remaining} terminal(s) could not be confirmed stopped`);
      }
    } else {
      ptyManager.detach();
    }
    await sessionStateManager.flush();
    sessionStateManager.stopAutoSave();
    hookListener.stop();
    codexSessionWatcher.stop();
    activityTracker.stopCleanupTimer();
    await scheduledWorkManager.stop();
    workspaceManager.stopSidebarRefresh();
    historyAggregator.stopRefreshTimers();
    unwatchAllMarkdown();
    unwatchAllDirectoryTrees();
    prMonitor.shutdown();
    httpServer.stop();
    controlServer.stop();
    controlService.dispose();
    attentionManager.dispose();
    nativeAttentionBridge.dispose();
    mcpServer.stop();
  })();

  return shutdownPromise;
}

// Every way of quitting (Cmd+Q, closing the last window, SIGINT/SIGTERM)
// reaches Electrobun's quit(), which raises `before-quit` and then exits
// natively without waiting for anything asynchronous. So the first request
// is declined, shutdown() runs to completion while the process is still
// whole, and then the quit is issued again and allowed through.
let quitApproved = false;
let quitInProgress = false;
/** The main window has been closed (the quit came from closing it). */
let mainWindowClosed = false;
win.on("close", () => {
  mainWindowClosed = true;
});

interface BusyCount {
  total: number;
  agents: number;
  commands: number;
}

/**
 * Of these terminals, how many are in the middle of something: an agent that
 * is working or waiting on a permission prompt, or a terminal with a command
 * running in it.
 */
async function countBusySessions(terminals: Array<{ pid: number }>): Promise<BusyCount> {
  let agents = 0;
  let commands = 0;
  await Promise.all(
    terminals.map(async ({ pid }) => {
      const state = activityTracker.activityState(pid);
      if (state === ActivityState.Working || state === ActivityState.NeedsInput) {
        agents++;
        return;
      }
      if (state !== undefined) return; // An idle agent
      // Not an agent we track: a shell is busy when it has a child process.
      try {
        const proc = Bun.spawn(["/usr/bin/pgrep", "-P", String(pid)], {
          stdout: "pipe",
          stderr: "ignore",
        });
        const out = await new Response(proc.stdout).text();
        if (out.trim().length > 0) commands++;
      } catch {
        // If we cannot tell, do not claim it is busy.
      }
    }),
  );
  return { total: terminals.length, agents, commands };
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

function describeBusy(agents: number, commands: number): string {
  const parts: string[] = [];
  if (agents > 0) parts.push(plural(agents, "agent is working", "agents are working"));
  if (commands > 0) {
    parts.push(plural(commands, "terminal is running a command", "terminals are running a command"));
  }
  return parts.join(" and ");
}

/**
 * Decide what a quit does to running sessions, asking first when it would
 * stop something that is busy. Resolves with null if the quit was cancelled.
 */
async function resolveQuitSessions(requested?: "keep" | "stop"): Promise<"keep" | "stop" | null> {
  const mode = requested ?? workspaceManager.getConfig().sessionsOnQuit ?? "keep";
  // Daemon-hosted sessions can be kept. In-process ones (no daemon) run
  // inside the app and stop on any quit.
  let hosted: BusyCount = { total: 0, agents: 0, commands: 0 };
  let local: BusyCount = { total: 0, agents: 0, commands: 0 };
  try {
    [hosted, local] = await Promise.all([
      countBusySessions(ptyManager.daemonTerminals()),
      countBusySessions(ptyManager.localTerminals()),
    ]);
  } catch (err) {
    console.warn("[main] Could not check for busy sessions:", err);
  }
  const hostedBusy = hosted.agents + hosted.commands;
  const localBusy = local.agents + local.commands;

  if (mode === "stop" && hostedBusy > 0) {
    try {
      const { response } = await Utils.showMessageBox({
        type: "warning",
        title: "Quit Tempest",
        message: "Stop sessions that are still running?",
        detail:
          `${describeBusy(hosted.agents + local.agents, hosted.commands + local.commands)}. Quitting now will stop them.` +
          // "Keep Running" cannot keep these, and the dialog must not imply it can.
          (localBusy > 0
            ? ` ${plural(localBusy, "of them runs", "of them run")} inside Tempest itself and will stop either way.`
            : ""),
        // With the window already closed there is nothing to return to, so
        // cancelling is not offered: it would leave the app running unseen.
        buttons: mainWindowClosed
          ? ["Stop and Quit", "Keep Running and Quit"]
          : ["Stop and Quit", "Keep Running and Quit", "Cancel"],
        defaultId: mainWindowClosed ? 1 : 2,
        cancelId: mainWindowClosed ? 1 : 2,
      });
      if (response === 0) return "stop";
      if (response === 1) return "keep";
      return null;
    } catch (err) {
      // Never stop busy sessions on a dialog we could not show.
      console.warn("[main] Quit confirmation failed; keeping sessions running:", err);
      return "keep";
    }
  }

  // Busy sessions that no choice can keep. With the window already closed
  // there is nothing to cancel back to, so the quit goes ahead as it always
  // did for in-process terminals.
  if (localBusy > 0 && !mainWindowClosed) {
    try {
      const { response } = await Utils.showMessageBox({
        type: "warning",
        title: "Quit Tempest",
        message: "Quit while sessions are still running?",
        detail:
          `${describeBusy(local.agents, local.commands)}. ` +
          "These sessions run inside Tempest itself (the background session host is not in use), so quitting will stop them.",
        buttons: ["Quit", "Cancel"],
        defaultId: 1,
        cancelId: 1,
      });
      if (response !== 0) return null;
    } catch (err) {
      console.warn("[main] Quit confirmation failed:", err);
    }
  }

  if (mode === "stop") return "stop";

  if (hosted.total > 0) {
    try {
      Utils.showNotification({
        title: "Tempest",
        body:
          `${plural(hosted.total, "session is", "sessions are")} still running in the background. ` +
          "Reopen Tempest to pick up where you left off, or run `tempest sessions stop --all`.",
      });
    } catch {
      // Notifications are best-effort
    }
  }
  return "keep";
}

function quitTempest(requested?: "keep" | "stop"): void {
  if (quitInProgress) return;
  quitInProgress = true;
  void resolveQuitSessions(requested).then(
    (sessions) => {
      if (sessions === null) {
        quitInProgress = false;
        return;
      }
      finishQuit(sessions);
    },
    () => finishQuit("keep"),
  );
}

function finishQuit(sessions: "keep" | "stop"): void {
  // A hung shutdown step must not make the app unquittable.
  const forceTimer = setTimeout(() => {
    console.warn("[main] Shutdown did not finish in time; quitting anyway");
    quitApproved = true;
    Utils.quit();
  }, 15_000);
  void shutdown(sessions)
    .catch((err) => console.error("[main] Shutdown failed:", err))
    .finally(() => {
      clearTimeout(forceTimer);
      quitApproved = true;
      Utils.quit();
    });
}

(Electrobun.events as any).on("before-quit", (event: any) => {
  if (quitApproved) return;
  event.response = { allow: false };
  quitTempest();
});

console.log("[main] Tempest started");

// ============================================================
// Shared type definitions used by both Bun and Webview processes
// ============================================================

// --- Activity & Status ---

export enum ActivityState {
  NeedsInput = 0, // Urgent: waiting for permission/input
  Working = 1, // Claude processing
  Idle = 2, // Idle/prompt
}

/** ConEmu OSC 9;4 progress state (matches @xterm/addon-progress). */
export enum ProgressState {
  None = 0,
  Set = 1,
  Error = 2,
  Indeterminate = 3,
  Pause = 4,
}

export enum WorkspaceStatus {
  Idle = "idle",
  Working = "working",
  DoneUnseen = "doneUnseen",
  NeedsInput = "needsInput",
  Exited = "exited",
  Error = "error",
}

// --- Editor Type ---

export enum EditorType {
  Neovim = "neovim",
  Monaco = "monaco",
}

// --- Pane Tab Kinds ---

export enum PaneTabKind {
  Claude = "claude",
  Pi = "pi",
  Codex = "codex",
  Antigravity = "antigravity",
  Shell = "shell",
  Browser = "browser",
  HistoryViewer = "historyViewer",
  MarkdownViewer = "markdownViewer",
  Editor = "editor",
  ImageViewer = "imageViewer",
  PRDashboard = "prDashboard",
  KeymapHelp = "keymapHelp",
}

export const DEFAULT_WORKSPACE_PANE_KIND = PaneTabKind.Claude;

export const DEFAULT_WORKSPACE_PANE_KINDS = [
  PaneTabKind.Claude,
  PaneTabKind.Pi,
  PaneTabKind.Codex,
  PaneTabKind.Antigravity,
  PaneTabKind.Shell,
  PaneTabKind.Browser,
  PaneTabKind.HistoryViewer,
  PaneTabKind.PRDashboard,
  PaneTabKind.KeymapHelp,
] as const;

export type DefaultWorkspacePaneKind = typeof DEFAULT_WORKSPACE_PANE_KINDS[number];

// --- View Mode ---

export enum ViewMode {
  Terminal = "terminal",
  VCS = "vcs",
}

// --- VCS ---

export enum VCSType {
  Git = "git",
  JJ = "jj",
}

export enum BranchHealthStatus {
  Ok = "ok",
  NeedsRebase = "needsRebase",
  HasConflicts = "hasConflicts",
}

export enum DiffScope {
  CurrentChange = "currentChange",
  SinceTrunk = "sinceTrunk",
  SingleCommit = "singleCommit",
}

// --- Data Structures ---

export interface SourceRepo {
  id: string;
  path: string;
  name: string;
  isExpanded: boolean;
  vcsType: VCSType;
}

export interface TempestWorkspace {
  id: string;
  name: string;
  path: string;
  repoPath: string;
  status: WorkspaceStatus;
  errorMessage?: string;
}

export interface WorkspaceSidebarInfo {
  bookmarkName?: string;
  diffStats?: DiffStats;
  branchHealth?: BranchHealthStatus;
}

export interface DiffStats {
  additions: number;
  deletions: number;
  filesChanged: number;
}

export interface Bookmark {
  id: string;
  url: string;
  label: string;
  createdAt: string; // ISO8601
  position: number;
}

export interface HttpServerConfig {
  enabled: boolean;
  port: number;
  hostname: string; // e.g. "0.0.0.0", "127.0.0.1", or a specific interface IP
  token: string;
}

export interface NetworkInterface {
  name: string;    // e.g. "en0", "lo0"
  address: string; // e.g. "192.168.1.100"
  family: "IPv4" | "IPv6";
}

export interface McpToolConfig {
  showWebpage?: boolean;
  showMermaidDiagram?: boolean;
  showMarkdown?: boolean;
  agentControl?: boolean;
}

/** True when at least one Tempest MCP tool is enabled (undefined fields default to enabled). */
export function isMcpEnabled(mcpTools?: McpToolConfig): boolean {
  return (
    mcpTools?.showWebpage !== false
    || mcpTools?.showMermaidDiagram !== false
    || mcpTools?.showMarkdown !== false
    || mcpTools?.agentControl !== false
  );
}

/** Per-language overrides for the formatter system. Any field left
 *  undefined inherits from the surrounding scope (global → repo →
 *  per-language). */
export interface LanguageFormattingConfig {
  formatOnSave?: boolean;
  /** Provider id to force (e.g. "prettier", "lsp"). When set, skips
   *  the resolution order and uses this provider unconditionally —
   *  if it doesn't apply, formatting fails with an error. */
  defaultFormatter?: string;
}

/** Top-level formatter config; lives on AppConfig and (optionally
 *  again) on each RepoSettings entry to allow per-repo overrides. */
export interface FormattingConfig {
  /** Run *Format Document* before writing on save. */
  formatOnSave?: boolean;
  /** Reserved for Phase 4. */
  formatOnPaste?: boolean;
  /** Reserved for Phase 4. */
  formatOnType?: boolean;
  /** Provider id forced for every language unless a per-language
   *  override exists. */
  defaultFormatter?: string;
  /** Soft timeout for any single formatter run, in ms. Default 2000. */
  timeoutMs?: number;
  /** Per-language overrides keyed by Monaco language id. */
  languages?: Record<string, LanguageFormattingConfig>;
}

/** Save-time cleanup independent of the formatter pipeline. Both
 *  fields run renderer-side on the buffer before writeFileForEditor. */
export interface EditorSaveActionsConfig {
  trimTrailingWhitespace?: boolean;
  insertFinalNewline?: boolean;
}

export interface PerformanceLoggingConfig {
  /** Write slow background-task and event-loop-lag diagnostics to disk. */
  enabled?: boolean;
  /** Only completed tasks at or above this duration are logged. Defaults to 500ms. */
  slowTaskThresholdMs?: number;
  /** Event-loop timer drift at or above this duration is logged. Defaults to 200ms. */
  eventLoopLagThresholdMs?: number;
}

/** Result of resolving .editorconfig for a single file. Every field
 *  is optional: an empty object means no .editorconfig was found
 *  anywhere up the tree (or the matched sections didn't specify the
 *  field). The renderer applies the indent fields to Monaco's model
 *  options on file open; trim/insertFinalNewline merge into the save
 *  pipeline (with editorconfig overriding user config for the file). */
export interface EditorconfigSettings {
  indentStyle?: "space" | "tab";
  indentSize?: number;
  tabWidth?: number;
  endOfLine?: "lf" | "crlf" | "cr";
  trimTrailingWhitespace?: boolean;
  insertFinalNewline?: boolean;
}

export interface AppConfig {
  workspaceRoot: string;
  jjPath?: string;
  gitPath?: string;
  claudePath?: string;
  ghPath?: string;
  piPath?: string;
  codexPath?: string;
  antigravityPath?: string; // Path to the Antigravity CLI (`agy`).
  claudeArgs: string[];
  piArgs?: string[];
  codexArgs?: string[];
  antigravityArgs?: string[];
  piEnvVarNames?: string[]; // Names of env vars passed to Pi at launch; values live in the macOS Keychain.
  codexEnvVarNames?: string[]; // Names of env vars passed to Codex at launch; values live in the macOS Keychain.
  antigravityEnvVarNames?: string[]; // Names of env vars passed to Antigravity (agy) at launch; values live in the macOS Keychain.
  editor?: string; // e.g. "nvim", "hx", "vim", "code". Defaults to "nvim".
  defaultPaneKind?: DefaultWorkspacePaneKind; // Pane type for new workspaces with no saved layout. Defaults to Claude.
  monacoVimMode?: boolean; // Enable vim keybindings in Monaco editor. Defaults to false.
  theme?: "dark" | "light"; // Appearance theme. Defaults to "dark".
  httpServer?: HttpServerConfig;
  httpDefaultPlanMode?: boolean; // Start HTTP-created workspaces in plan mode. Defaults to false.
  httpAllowTerminalConnect?: boolean; // Master switch: allow Tempest Remote to attach to running terminals at all. Defaults to false.
  httpAllowTerminalWrite?: boolean; // When connect is enabled, also let remote viewers send keystrokes/resize. Defaults to false (view-only).
  mcpTools?: McpToolConfig;
  // Keybinding overrides: command id → normalized keystroke (e.g. "cmd+shift+p" or "cmd+k cmd+s").
  // `null` means "explicitly unbound" (suppress the default). A missing id uses its command's default binding.
  keybindings?: Record<string, string | null>;
  // Master switch for LSP integration. When true, no language servers spawn
  // anywhere; running servers are torn down and Monaco markers cleared.
  lspDisabled?: boolean;
  // Disable footer subscription quota widget and background provider polling.
  subscriptionQuotasDisabled?: boolean;
  /**
   * What happens to terminals and agents when Tempest quits. "keep" (the
   * default) leaves them running in the background so the next launch
   * reattaches; "stop" ends them, as Tempest did before live sessions.
   */
  sessionsOnQuit?: "keep" | "stop";
  /** Formatter system configuration. */
  formatting?: FormattingConfig;
  /** Save-time cleanup (trim trailing whitespace, ensure final newline).
   *  Runs independently of the formatter pipeline so users can opt into
   *  cleanup without committing to format-on-save. */
  editorSaveActions?: EditorSaveActionsConfig;
  /** Release-build diagnostics for long-running background work. */
  performanceLogging?: PerformanceLoggingConfig;
  /** Agent attention notifications, sound, Dock badge, and per-workspace mute. */
  notifications?: import("./attention-types").NotificationsConfig;
}

// --- Hook Events ---

export interface HookEvent {
  eventType: string;
  pid: number;
  sessionId?: string;
  cwd?: string;
  transcriptPath?: string;
  toolName?: string;
  /** Set by agents whose hook payload names its source (e.g. "antigravity"). */
  agent?: string;
}

// --- Progress View ---

export enum WorkspaceStage {
  New = "new",
  InDevelopment = "inDevelopment",
  PullRequest = "pullRequest",
  Merged = "merged",
}

export interface PRDetailInfo {
  prNumber: number;
  prURL: string;
  state: "open" | "draft" | "merged" | "closed";
  title: string;
  openedAt: string;
  mergedAt?: string;
  reviewSummary: {
    approved: number;
    changesRequested: number;
    pending: number;
  };
  comments: {
    noResponse: number;
    unresolved: number;
    resolved: number;
  };
  checksPassed: number;
  checksFailed: number;
}

export interface WorkspaceProgressInfo {
  workspaceId: string;
  workspacePath: string;
  workspaceName: string;
  repoName: string;
  repoPath: string;
  stage: WorkspaceStage;
  branchName?: string;
  diffStats?: DiffStats;
  activityState?: ActivityState;
  prDetail?: PRDetailInfo;
  isMonitored: boolean;
  prURL?: string;
  createdAt?: string;
  lastOpenedAt?: string;
  /** Absolute path to the Claude Code plan file for this workspace's first
   * persisted Claude tab, if one exists on disk. */
  planPath?: string;
}

// --- Scheduled Work ---

export type ScheduledAgent = "claude" | "pi" | "codex" | "antigravity";

export type ScheduledTaskSchedule =
  | { type: "once"; runAt: string }
  | {
      type: "interval";
      every: number;
      unit: "minutes" | "hours" | "days" | "weeks";
      startAt: string;
    }
  | {
      type: "cron";
      expression: string;
    };

export interface ScheduledTask {
  id: string;
  title: string;
  prompt: string;
  agent: ScheduledAgent;
  workspacePath: string;
  workspaceName: string;
  repoPath: string;
  repoName: string;
  schedule: ScheduledTaskSchedule;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
  nextRunAt?: string;
  lastRunId?: string;
}

export type ScheduledTaskRunStatus =
  | "queued"
  | "running"
  | "succeeded"
  | "failed"
  | "canceled";

export interface ScheduledTaskRun {
  id: string;
  taskId: string;
  taskTitle: string;
  agent: ScheduledAgent;
  workspacePath: string;
  workspaceName: string;
  repoName: string;
  status: ScheduledTaskRunStatus;
  trigger: "schedule" | "manual";
  scheduledFor: string;
  startedAt?: string;
  finishedAt?: string;
  exitCode?: number;
  output: string;
  error?: string;
}

export interface ScheduledTaskDraft {
  title: string;
  prompt: string;
  agent: ScheduledAgent;
  workspacePath: string;
  schedule: ScheduledTaskSchedule;
  enabled?: boolean;
}

export interface ScheduledWorkData {
  tasks: ScheduledTask[];
  runs: ScheduledTaskRun[];
}

// --- Open PR State ---

export interface OpenPRState {
  bookmarkName?: string; // jj only
  prURL: string;
}

// --- Find in Files ---

export interface FindInFilesMatch {
  filePath: string;
  lineNumber: number;
  lineText: string;
  submatches: { start: number; end: number }[];
}

export interface FindInFilesResult {
  matches: FindInFilesMatch[];
  truncated: boolean;
  error?: string;
}

// --- File Tree ---

export interface DirEntry {
  name: string;
  fullPath: string;
  isDirectory: boolean;
  isSymlink: boolean;
  /** True if the entry matches .gitignore / .jj-ignore rules, or one of the
   *  hardcoded "always ignore" directory names (node_modules, dist, etc.).
   *  Ignored entries are rendered dimmed but still shown. */
  isIgnored?: boolean;
}

export type SidebarView = "workspaces" | "files" | "attention";

export interface FileTreeSessionState {
  activeSidebarView?: SidebarView;
  expandedRepoIds?: string[];
  expandedWorkspacePaths?: string[];
  expandedDirs?: string[];
  cursor?: string | null;
  scrollTop?: number;
  /** When true, ignored files / dotfiles render at full opacity. */
  showHidden?: boolean;
  /** When true, the tree auto-reveals the active Monaco file on change. */
  autoReveal?: boolean;
}

// --- Session State (Persistence) ---

export interface SessionState {
  version: number;
  savedAt: string;
  selectedWorkspacePath?: string;
  workspaces: Record<string, WorkspacePaneState>;
  collapsedRepoIds?: string[];
  hiddenWorkspacePaths?: string[];
  fileTree?: FileTreeSessionState;
  /** MRU file paths opened as editor / markdown tabs, keyed by workspace path.
   *  Index 0 is the most recently opened. Lives outside `workspaces` so it
   *  isn't clobbered by `savePaneState`, and so it can be recorded even if
   *  the pane-tree write hasn't landed yet. */
  recentFilesByWorkspace?: Record<string, string[]>;
}

export interface WorkspacePaneState {
  workspacePath: string;
  paneTree: PaneNodeState;
  prState?: OpenPRState;
}

export type PaneNodeState =
  | { type: "leaf"; pane: PaneState }
  | { type: "split"; children: PaneNodeState[]; ratios: number[] };

export interface PaneState {
  tabs: PaneTabState[];
  selectedTabIndex: number;
}

export interface PaneTabState {
  kind: PaneTabKind;
  label: string;
  sessionID?: string; // Uppercase D — matches Swift Tempest format
  sessionId?: string; // Accept lowercase too for forward compat
  terminalId?: string; // Ephemeral: used by backend for PID→session lookup, not persisted
  browserURL?: string;
  markdownFilePath?: string;
  editorFilePath?: string;
  editorLineNumber?: number;
  editorType?: EditorType;
  imageFilePath?: string;
  diffScope?: DiffScope;
  shellCwd?: string; // Last known CWD for shell terminals (tracked via OSC 7)
  scrollbackContent?: string; // Serialized terminal scrollback for session restore
  /** Persisted "done, not yet seen" marker for coding-agent tabs across restarts. */
  unseenDone?: boolean;
  /** Transient, set by the backend on load: this tab's terminal is still running and should be reattached, not restarted. */
  live?: boolean;
}

// --- Usage Tracking ---

export interface UsageTokens {
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
  totalTokens: number;
  totalCost: number;
}

export interface UsageResponse {
  dailyTotals: UsageTokens | null;
  agentBreakdowns: Record<string, UsageTokens>;
  projectBreakdowns: Record<string, UsageTokens>;
  isStale: boolean;
}

// --- Subscription Quotas ---

export type SubscriptionProviderId = "claude" | "codex" | "antigravity";

export interface SubscriptionWindow {
  /** Stable identifier (e.g. "five_hour", "seven_day", "gemini-5h"). */
  id: string;
  /** Short human label (e.g. "5h", "Weekly", "Fable · Weekly"). */
  label: string;
  /** Optional group heading for multi-bucket providers (e.g. "Gemini Models"). */
  group?: string;
  /** Percentage of quota consumed, 0..100. */
  usedPercent: number;
  /** Epoch milliseconds when this window resets, or null if unused / unknown. */
  resetsAt: number | null;
}

export interface SubscriptionQuota {
  provider: SubscriptionProviderId;
  /** Display name shown in the popover ("Claude", "Codex", "Antigravity"). */
  displayName: string;
  /** Compact name shown in the footer pill ("Claude", "Codex", "Agy"). */
  shortName: string;
  status: "ok" | "loading" | "unavailable" | "error";
  /** Subscription plan / tier label when available (e.g. "Max 20x", "Pro"). */
  planLabel?: string;
  windows: SubscriptionWindow[];
  /** Window ID whose usedPercent is shown as the headline in the footer bar. */
  primaryWindowId?: string;
  /** Optional credits / overage note shown in the popover. */
  extraNote?: string;
  /** Diagnostic message when unavailable, errored, or stale. */
  error?: string;
  /** Epoch ms when this provider's data was last successfully fetched. */
  fetchedAt: number | null;
  /** True when serving cached data after a failed refresh or expiry. */
  isStale: boolean;
}

export interface SubscriptionUsageResponse {
  providers: SubscriptionQuota[];
  fetchedAt: number | null;
  isRefreshing: boolean;
}

// --- Binary Check ---

export interface BinaryStatus {
  git: boolean;
  jj: boolean;
  claude: boolean;
  gh: boolean;
  codex: boolean;
  agy: boolean;
}

// --- History ---

/** Coding agents whose on-disk session history Tempest can read. */
export type HistoryProviderId = "claude" | "pi" | "codex" | "antigravity";

export interface SessionSummary {
  filePath: string;
  firstPrompt: string;
  createdAt?: string; // ISO date
  modifiedAt?: string; // ISO date
  gitBranch?: string;
}

export interface SessionMessage {
  type: "user" | "assistant" | "system";
  text: string;
  toolCalls?: ToolCallInfo[];
  timestamp?: string;
}

export interface ToolCallInfo {
  tool: string;
  summary: string; // e.g. "Read src/index.ts" or "Bash: npm test"
  input?: string; // raw input JSON for expandable view
  inputParamCount?: number;
}

// --- AI Context ---

export interface FileAIContext {
  filePath: string;
  sessions: AISessionContext[];
  totalChanges: number;
}

export interface AISessionContext {
  id: string;
  sessionSummary: string;
  messages: SessionMessage[];
  fileChanges: FileChangeEvent[];
}

export interface FileChangeEvent {
  id: string;
  messageIndex: number;
  toolCallIndex: number;
  toolName: string;
  inputSummary: string;
  timestamp?: string; // ISO date
}

export interface FileChangeTimeline {
  filePath: string;
  changes: FileVersionChange[];
}

export interface FileVersionChange {
  id: string;
  eventId: string;
  index: number;
  timestamp?: string; // ISO date
  sessionId: string;
  toolName: string;
  detail: ToolChangeDetail;
  conversationContext: string;
}

export type ToolChangeDetail =
  | { type: "edit"; oldString: string; newString: string }
  | { type: "write"; fullContent: string }
  | { type: "unknown"; summary: string };

// --- Repo Settings ---

export interface ScriptParameter {
  name: string;         // env var name (e.g. "BRANCH_NAME")
  displayName: string;  // human-readable label (e.g. "Branch Name")
}

export type ScriptRunMode = "modal" | "bottomPane";

export interface CustomScript {
  id: string;
  name: string;
  script: string;       // inline script content (empty if using scriptPath)
  scriptPath?: string;  // path to linked script file on disk
  parameters?: ScriptParameter[];
  showOutput?: boolean;
  runMode?: ScriptRunMode; // defaults to "modal"
}

export interface RepoSettings {
  prepareScript: string;
  archiveScript: string;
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
  // Per-repo override: when true, no LSP servers spawn for workspaces under
  // this repo, regardless of the global setting.
  disableLsp?: boolean;
  /** Per-repo formatter overrides. Merged on top of the global
   *  AppConfig.formatting at format time. */
  formatting?: FormattingConfig;
  /** Per-repo save-action overrides. Merged on top of the global
   *  AppConfig.editorSaveActions. */
  editorSaveActions?: EditorSaveActionsConfig;
}

// --- Assigned PRs ---

// --- Code Review view ---

/** A row in the Code Review list (from `gh search prs`). */
export interface CodeReviewPR {
  owner: string;
  repo: string;
  number: number;
  title: string;
  url: string;
  author: string;
  isDraft: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface CodeReviewLists {
  authored: CodeReviewPR[];
  needsMyReview: CodeReviewPR[];
  needsTeamReview: CodeReviewPR[];
  /** First gh error, if any section failed (e.g. not logged in). */
  error?: string;
  fetchedAt: string;
}

export type CodeReviewCheckState = "success" | "failure" | "pending" | "neutral" | "skipped";

export interface CodeReviewCheck {
  name: string;
  workflow?: string;
  state: CodeReviewCheckState;
  url?: string;
}

export interface CodeReviewReviewer {
  /** User login, or team slug when `isTeam`. */
  login: string;
  isTeam: boolean;
  state: "requested" | "approved" | "changes_requested" | "commented" | "dismissed";
}

export type CodeReviewReviewEvent = "approve" | "request_changes" | "comment";
export type CodeReviewMergeMethod = "merge" | "squash" | "rebase";

export interface CodeReviewDetail {
  owner: string;
  repo: string;
  number: number;
  title: string;
  body: string;
  url: string;
  state: "open" | "draft" | "merged" | "closed";
  author: string;
  createdAt: string;
  updatedAt: string;
  headRefName: string;
  baseRefName: string;
  headRefOid: string;
  /** True when the head branch lives in a fork. */
  isCrossRepository: boolean;
  additions: number;
  deletions: number;
  changedFiles: number;
  mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
  reviewDecision: string | null;
  reviewers: CodeReviewReviewer[];
  checks: CodeReviewCheck[];
  labels: { name: string; color: string }[];
  /** The signed-in gh user, so the UI can tell the user's own PRs apart. */
  viewerLogin: string | null;
  /** The Tempest repo for this PR, and the workspace that has it checked out. */
  local: {
    repoId: string;
    repoName: string;
    workspacePath: string | null;
    /**
     * Whether that workspace contains the PR's latest commit (headRefOid).
     * False when it's behind or diverged; null when there's no workspace
     * or the check couldn't run.
     */
    upToDate: boolean | null;
  } | null;
}

// --- PR Feedback ---

export interface PRDraftSummary {
  id: string;
  nodeId: string;
  replyText: string;
  hasCodeChange: boolean;
  commitDescription?: string;
  commitRef?: string;
  createdAt: string;
  status: "pending" | "approved" | "sent" | "failed" | "dismissed";
  failureMessage?: string;
  // Original comment context
  originalAuthor?: string;
  originalBody?: string;
  originalPath?: string;
  originalLine?: number;
}

// --- Latency Stats (from prototype) ---

export interface LatencyStats {
  count: number;
  min: number;
  max: number;
  avg: number;
  p50: number;
  p95: number;
  p99: number;
  throughputBytesPerSec: number;
  renderFrameAvgMs: number;
}

// --- VCS Commit View ---

export type VCSFileChangeType =
  | "modified"
  | "added"
  | "deleted"
  | "renamed"
  | "copied"
  | "untracked";

export interface VCSFileEntry {
  path: string;
  oldPath?: string; // for renames
  changeType: VCSFileChangeType;
  staged: boolean;
}

export interface VCSStatusResult {
  branch: string;
  files: VCSFileEntry[];
  ahead: number;
  behind: number;
}

export interface VCSCommitResult {
  success: boolean;
  error?: string;
  commitHash?: string;
}

export interface VCSFileDiffResult {
  originalContent: string;
  modifiedContent: string;
  filePath: string;
  language: string;
}

// --- Git Commit/Scope Selection ---

export interface GitCommitEntry {
  hash: string;
  fullHash: string;
  message: string;
  author: string;
  date: string;
}

export interface GitCommitLogResult {
  commits: GitCommitEntry[];
  branch: string;
}

export interface GitScopedFileEntry {
  path: string;
  oldPath?: string;
  changeType: VCSFileChangeType;
}

export interface GitScopedFilesResult {
  files: GitScopedFileEntry[];
  summary: string;
}

// --- Git Branch / Remote Operations ---

export interface GitBranchInfo {
  name: string;
  isRemote: boolean;
  remote?: string;
  isCurrent: boolean;
}

export interface GitBranchListResult {
  branches: GitBranchInfo[];
  current: string | null;
  remotes: string[];
}

export interface GitOpResult {
  success: boolean;
  error?: string;
  output?: string;
}

// --- JJ (Jujutsu) VCS View ---

export interface JJRevision {
  changeId: string;
  commitId: string;
  description: string;
  author: string;
  email: string;
  timestamp: string;
  bookmarks: string[];
  workingCopies: string[];  // workspace names, e.g. ["vcs-view", "default"]
  isWorkingCopy: boolean;
  isEmpty: boolean;
  isImmutable: boolean;
  // Graph rendering data (from jj log with graph)
  nodeGraphPrefix: string;       // graph prefix for the node line (e.g. "@  ", "│ ○  ")
  trailingGraphLines: string[];  // graph-only lines between this rev and the next
}

export interface JJLogResult {
  revisions: JJRevision[];
  currentChangeId: string;
}

export interface JJChangedFile {
  path: string;
  changeType: VCSFileChangeType;
}

export interface JJBookmark {
  name: string;
  remote?: string;
  isTracked: boolean;
}

// --- LSP (Language Server Protocol) ---
//
// Phase 1 surfaces hover, go-to-definition, and diagnostics. The protocol
// bridge lives in src/bun/lsp/. The webview registers Monaco providers that
// proxy through these RPC calls. See AI_DOCS/lsp.md (when written) for the
// full lifecycle.

export type LspServerStatus =
  | "installing" // bun add in flight (npm bucket) — no process spawned yet
  | "starting"   // process spawned, awaiting initialize response
  | "ready"      // initialized; serving requests
  | "indexing"   // server is actively indexing (rust-analyzer-style)
  | "error"      // crashed or failed to install/initialize; user can retry
  | "stopped";   // explicitly stopped (workspace closed, settings disabled)

/**
 * Public-facing snapshot of one running LSP server. Pushed to the webview on
 * state transitions; the footer's popover renders these directly.
 */
export interface LspServerState {
  /** Composite key: `${workspacePath}::${languageId}`. */
  id: string;
  workspacePath: string;
  /** Monaco-style language id (e.g. "typescript", "python"). */
  languageId: string;
  /** Display name pulled from the server's recipe (e.g. "typescript-language-server"). */
  serverName: string;
  status: LspServerStatus;
  /** OS process id once spawned. Absent before spawn or after exit. */
  pid?: number;
  /** Last error message, populated when status is "error". */
  lastError?: string;
  /** Times the server has been auto-restarted since spawn. */
  restartCount: number;
}

/**
 * LSP position uses 0-based line/character (UTF-16 code units). Monaco uses
 * 1-based line/column — the bridge converts at the boundary. We keep the
 * LSP-native shape here because it's what the wire carries.
 */
export interface LspPosition {
  line: number;
  character: number;
}

export interface LspRange {
  start: LspPosition;
  end: LspPosition;
}

export interface LspLocation {
  uri: string;
  range: LspRange;
}

export type LspDiagnosticSeverity = 1 | 2 | 3 | 4; // Error | Warning | Info | Hint

export interface LspDiagnostic {
  range: LspRange;
  severity?: LspDiagnosticSeverity;
  code?: string | number;
  source?: string;
  message: string;
}

/** Hover content. We pass through markdown strings as-is from the server. */
export interface LspHoverResult {
  contents: string[]; // markdown blocks, in display order
  range?: LspRange;
}

export interface LspMemorySample {
  serverId: string;
  /** Resident set size in bytes, or null if the process has exited. */
  rssBytes: number | null;
}

// --- LSP completion ---

/** LSP CompletionItemKind values. Matches the spec's numeric enum so
 *  the wire format passes through unchanged. */
export const LspCompletionItemKind = {
  Text: 1,
  Method: 2,
  Function: 3,
  Constructor: 4,
  Field: 5,
  Variable: 6,
  Class: 7,
  Interface: 8,
  Module: 9,
  Property: 10,
  Unit: 11,
  Value: 12,
  Enum: 13,
  Keyword: 14,
  Snippet: 15,
  Color: 16,
  File: 17,
  Reference: 18,
  Folder: 19,
  EnumMember: 20,
  Constant: 21,
  Struct: 22,
  Event: 23,
  Operator: 24,
  TypeParameter: 25,
} as const;
export type LspCompletionItemKindValue =
  (typeof LspCompletionItemKind)[keyof typeof LspCompletionItemKind];

/** A single completion item returned by textDocument/completion. We
 *  forward only the fields Monaco actually consumes — the server's
 *  opaque `data` for resolve isn't used in Phase 3 (we don't implement
 *  completionItem/resolve yet). */
export interface LspCompletionItem {
  label: string;
  kind?: LspCompletionItemKindValue;
  /** Short detail line, usually the type signature. */
  detail?: string;
  /** Documentation block, possibly markdown. */
  documentation?: string;
  /** What to insert. May contain LSP snippet placeholders ($1, $2, etc.). */
  insertText?: string;
  /** 1 = plain text, 2 = snippet (the spec's InsertTextFormat enum). */
  insertTextFormat?: 1 | 2;
  /** Optional range to replace; absent means "use the word the cursor is on". */
  range?: LspRange;
  /** Hint to the editor's sort order. Lexicographic compare. */
  sortText?: string;
  /** Hint for fuzzy filtering; if absent, Monaco filters on `label`. */
  filterText?: string;
}

export interface LspCompletionList {
  /** True when the list is incomplete and the editor should re-query
   *  on the next keystroke (for completion engines that stream). */
  isIncomplete: boolean;
  items: LspCompletionItem[];
}

// --- LSP document symbols ---

export type LspSymbolKind = number; // 1..26 in the spec; we forward as-is

/** Hierarchical symbol info for textDocument/documentSymbol. The
 *  legacy SymbolInformation flat shape is also valid in the spec but
 *  modern servers return DocumentSymbol; we normalize on the Bun side. */
export interface LspDocumentSymbol {
  name: string;
  detail?: string;
  kind: LspSymbolKind;
  /** Whole-symbol range (including body). */
  range: LspRange;
  /** Highlighted-name range (where the editor places the cursor on click). */
  selectionRange: LspRange;
  children?: LspDocumentSymbol[];
}

// --- LSP workspace edit (used by rename) ---

export interface LspTextEdit {
  range: LspRange;
  newText: string;
}

/** Options sent to the server with textDocument/formatting and
 *  textDocument/rangeFormatting requests. The two required fields mirror
 *  Monaco's IFormattingOptions; the extras are spec-optional and we
 *  populate them from the user's save-actions config when available. */
export interface LspFormattingOptions {
  tabSize: number;
  insertSpaces: boolean;
  trimTrailingWhitespace?: boolean;
  insertFinalNewline?: boolean;
  trimFinalNewlines?: boolean;
}

/** Subset of the spec's WorkspaceEdit we currently apply: a per-URI map
 *  of text edits. The full spec also supports `documentChanges` (with
 *  versioning + create/rename/delete file ops); rename of a symbol
 *  rarely uses those, so Phase 3 sticks to plain text edits. */
export interface LspWorkspaceEdit {
  changes: Record<string, LspTextEdit[]>;
}

/** Result of textDocument/prepareRename. `null` from the server means
 *  the cursor isn't on a renameable symbol. */
export interface LspPrepareRenameResult {
  range: LspRange;
  /** Optional placeholder text shown in Monaco's rename input. */
  placeholder?: string;
}

// --- LSP signature help ---

/** A single parameter inside a function/method signature. The `label` is
 *  either a string match against `signature.label` or a `[start, end]`
 *  offset pair; we always normalize to the offset form on the Bun side
 *  so the webview's renderer never has to do substring search. */
export interface LspParameterInformation {
  /** Offsets into the parent signature's label string, [start, end). */
  label: [number, number];
  /** Optional doc/help text shown when this parameter is the active one. */
  documentation?: string;
}

export interface LspSignatureInformation {
  /** Full signature label, e.g. "fetch(input: RequestInfo, init?: RequestInit): Promise<Response>". */
  label: string;
  documentation?: string;
  parameters: LspParameterInformation[];
  /** Index of the active parameter for *this* signature (overrides
   *  SignatureHelp.activeParameter when set). */
  activeParameter?: number;
}

export interface LspSignatureHelp {
  signatures: LspSignatureInformation[];
  /** Index of the currently-shown signature. */
  activeSignature: number;
  /** Index of the currently-active parameter within `activeSignature`. */
  activeParameter: number;
}

// --- LSP inlay hints ---

/** Hint kinds — matches the spec's numeric enum. */
export type LspInlayHintKind = 1 | 2; // 1 = Type, 2 = Parameter

/** Inlay hints can have either a plain string label or a list of label
 *  parts (each part can carry its own tooltip / command). For Phase 4
 *  v1 we only render the visual text — interaction (click → action) is
 *  a future polish. */
export interface LspInlayHintLabelPart {
  value: string;
  tooltip?: string;
}

export interface LspInlayHint {
  position: LspPosition;
  /** Either the rendered text (string) or a list of parts (array). */
  label: string | LspInlayHintLabelPart[];
  kind?: LspInlayHintKind;
  /** Optional tooltip when hovering the hint. */
  tooltip?: string;
  /** Whether to add a leading/trailing space to the hint when rendered. */
  paddingLeft?: boolean;
  paddingRight?: boolean;
}

// --- LSP code actions ---

/** Code action kinds — strings per the spec, hierarchical (`refactor.extract`).
 *  We pass them through unchanged; Monaco accepts arbitrary kind strings. */
export type LspCodeActionKind = string;

/** Diagnostics passed to the server as context for the code action
 *  request — Monaco's editor sends the diagnostics it has on the range,
 *  the server uses them to decide which quickfixes apply. */
export interface LspCodeActionContext {
  diagnostics: LspDiagnostic[];
  only?: LspCodeActionKind[];
}

/** A reference to a server-side command. The `arguments` are opaque
 *  to us — we forward them back via workspace/executeCommand when the
 *  user invokes the action. */
export interface LspCommand {
  title: string;
  command: string;
  arguments?: unknown[];
}

/** A code action returned by textDocument/codeAction. Either `edit` or
 *  `command` (or both) drives what happens on apply: `edit` is applied
 *  client-side via our existing applyWorkspaceEdit; `command` is sent
 *  back to the server via workspace/executeCommand. */
export interface LspCodeAction {
  title: string;
  kind?: LspCodeActionKind;
  /** Diagnostics this action addresses (for "fix all" visualizations). */
  diagnostics?: LspDiagnostic[];
  /** Whether this is the preferred / canonical fix for the diagnostics
   *  it addresses. Monaco uses this to bind keyboard shortcuts. */
  isPreferred?: boolean;
  edit?: LspWorkspaceEdit;
  command?: LspCommand;
}

// --- Agent Inbox (Pending Deferred Replies) ---

export interface AgentPendingMessageView {
  id: string;
  fromAgentId?: string;
  fromKind?: string;
  fromWorkspaceName?: string;
  text: string;
  receivedAt: string;
  status: "queued" | "held";
}

export interface AgentInboxState {
  terminalId: string;
  /** Monotonic per-terminal state version so stale hydration snapshots never overwrite newer pushes. */
  version: number;
  pendingCount: number;
  userTyping: boolean;
  reason?: "typing" | "working" | "needs_input" | "held";
  messages: AgentPendingMessageView[];
}

// --- Session insights (right toolbar) ---

export type SessionInsightsAgentKind = "claude" | "codex" | "pi" | "antigravity";

export interface SessionInsightsRequest {
  workspacePath: string;
  agentKind?: SessionInsightsAgentKind;
  /** Claude / Codex / Antigravity: session id. Pi: absolute path to the session file. */
  sessionId?: string;
}

export interface SessionContextCategory {
  key: "system" | "attachments" | "user" | "assistant" | "toolCalls" | "toolResults";
  label: string;
  tokens: number;
}

export interface SessionContextUsage {
  /** Tokens in the context window as of the latest model call. */
  usedTokens: number;
  windowTokens: number;
  /** Per-category split. Categories are estimated from character counts and scaled to `usedTokens`. */
  categories: SessionContextCategory[];
  compactions: number;
}

export interface SessionChangedFile {
  path: string;
  edits: number;
  added: number;
  removed: number;
  lastAt?: string;
}

export interface SessionArtifact {
  /** page_id / diagram_id / markdown_id when known. */
  id?: string;
  /** webpage / markdown / mermaid: Tempest's show_* MCP tools. published: Claude Code's Artifact tool. */
  kind: "webpage" | "markdown" | "mermaid" | "published";
  title: string;
  /** Rendered HTML file on disk (show_*), or the local source file (published), when known. */
  filePath?: string;
  /** published: the claude.ai artifact URL. */
  url?: string;
  updates: number;
  lastAt?: string;
}

export interface SessionPullRequest {
  url: string;
  repo: string;
  number: number;
}

export interface SessionSource {
  /** URL for fetched pages; search text for searches. */
  target: string;
  kind: "fetch" | "search";
  count: number;
  lastAt?: string;
}

export interface SessionInsights {
  agentKind?: SessionInsightsAgentKind;
  sessionId?: string;
  transcriptPath?: string;
  title?: string;
  machine: { hostname: string; user: string; platform: string };
  cwd: string;
  gitBranch?: string;
  isWorktree?: boolean;
  additionalDirectories: string[];
  model?: string;
  context?: SessionContextUsage;
  files: SessionChangedFile[];
  artifacts: SessionArtifact[];
  pullRequests: SessionPullRequest[];
  sources: SessionSource[];
  turns: number;
  toolCalls: number;
}

export interface SessionFileBaselineRequest extends SessionInsightsRequest {
  filePath: string;
}

export interface SessionFileBaseline {
  /** The file before the session changed it; "" when the session created it; null when unknown. */
  content: string | null;
  /** session-start: exact pre-session text. commit: last committed version (includes others' changes). */
  source: "session-start" | "commit" | "none";
}

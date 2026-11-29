// ============================================================
// Subscription quota tracking service — probes Claude, Codex,
// and Antigravity for current plan utilization percentages.
//
// Provider sources:
//   - Claude:      OAuth token (CLAUDE_CODE_OAUTH_TOKEN env,
//                  macOS Keychain "Claude Code-credentials", or
//                  ~/.claude/.credentials.json) ->
//                  GET https://api.anthropic.com/api/oauth/usage
//   - Codex:       `codex app-server` JSON-RPC
//                  (`account/read` + `account/rateLimits/read`)
//   - Antigravity: `agy --print "/usage" --output-format json`
//
// Like usage-service.ts, normal reads are non-blocking: cached
// results return immediately while stale providers refresh in
// the background. A manual forceRefresh awaits the active probes.
// ============================================================

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type {
  SubscriptionProviderId,
  SubscriptionQuota,
  SubscriptionUsageResponse,
  SubscriptionWindow,
} from "../../shared/ipc-types";
import { PathResolver, getResolvedPATH } from "../config/path-resolver";
import { SUBSCRIPTION_USAGE_FILE } from "../config/paths";
import type { KeychainClient } from "../keychain";

const CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const CLAUDE_RATE_LIMIT_BACKOFF_MS = 10 * 60 * 1000; // 10 minutes minimum on HTTP 429
export const MAX_BACKOFF_MS = 60 * 60 * 1000; // 1 hour cap on Retry-After backoff
export const MAX_STALE_LAST_GOOD_MS = 24 * 60 * 60 * 1000; // 24 hours max stale retention
const KEYCHAIN_BG_TIMEOUT_MS = 5_000;
const KEYCHAIN_MANUAL_TIMEOUT_MS = 60_000;
const LOGIN_SHELL_ENV_TIMEOUT_MS = 3_000;
const LOGIN_SHELL_ENV_RETRY_COOLDOWN_MS = 60_000;
const CLAUDE_HTTP_TIMEOUT_MS = 10_000;
const CODEX_PROBE_TIMEOUT_MS = 15_000;
const ANTIGRAVITY_PROBE_TIMEOUT_MS = 30_000;
const DEFAULT_PROBE_DEADLINE_MS = 45_000;
const MANUAL_PROBE_DEADLINE_MS = 75_000;
const SIGKILL_ESCALATION_MS = 250;
const MAX_ERROR_MESSAGE_LEN = 180;

/** Epoch-0 placeholder timestamps (like 1970-01-01T00:00:00Z) mean "no active reset". */
const MIN_VALID_RESET_MS = 86_400_000; // 1970-01-02T00:00:00Z

export interface ProviderBinaryPaths {
  codexPath?: string;
  antigravityPath?: string;
  codexEnvVarNames?: string[];
  antigravityEnvVarNames?: string[];
  keychain?: KeychainClient | null;
}

export interface ClaudeOAuthCredentials {
  accessToken: string;
  subscriptionType?: string;
  rateLimitTier?: string;
  expiresAt?: number;
}

export interface ClaudeCredentialLookupResult {
  credentials: ClaudeOAuthCredentials | null;
  source?: "env" | "file" | "keychain";
  /** True when macOS Keychain access timed out or was denied by the user. */
  keychainBlocked?: boolean;
}

// ---------------------------------------------------------------------------
// Subprocess timeout & login-shell / Keychain environment helpers
// ---------------------------------------------------------------------------

function killProcessWithEscalation(proc: ReturnType<typeof Bun.spawn> | undefined): void {
  if (!proc) return;
  try {
    proc.kill();
  } catch {
    return;
  }
  const killTimer = setTimeout(() => {
    try {
      proc.kill(9);
    } catch {
      // already exited
    }
  }, SIGKILL_ESCALATION_MS);
  if (typeof (killTimer as any).unref === "function") {
    (killTimer as any).unref();
  }
}

async function runCommandWithHardTimeout(
  cmd: string[],
  options: {
    env?: Record<string, string>;
    cwd?: string;
    timeoutMs: number;
  },
): Promise<{ stdout: string; stderr: string; exitCode: number; timedOut: boolean }> {
  let proc: ReturnType<typeof Bun.spawn> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let settled = false;

  try {
    proc = Bun.spawn({
      cmd,
      env: options.env,
      cwd: options.cwd,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });

    const stdoutStream = proc.stdout as ReadableStream<Uint8Array>;
    const stderrStream = proc.stderr as ReadableStream<Uint8Array>;

    const execPromise = Promise.all([
      new Response(stdoutStream).text().catch(() => ""),
      new Response(stderrStream).text().catch(() => ""),
      proc.exited.catch(() => 1),
    ]).then(([stdout, stderr, exitCode]) => ({
      stdout,
      stderr,
      exitCode,
      timedOut: false,
    }));

    const timeoutPromise = new Promise<{
      stdout: string;
      stderr: string;
      exitCode: number;
      timedOut: boolean;
    }>((resolveTimeout) => {
      timer = setTimeout(() => {
        if (settled) return;
        killProcessWithEscalation(proc);
        resolveTimeout({ stdout: "", stderr: "", exitCode: -1, timedOut: true });
      }, options.timeoutMs);
    });

    const result = await Promise.race([execPromise, timeoutPromise]);
    settled = true;
    return result;
  } catch {
    settled = true;
    killProcessWithEscalation(proc);
    return { stdout: "", stderr: "", exitCode: 1, timedOut: false };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function parseNullDelimitedEnv(output: string): Record<string, string> {
  const startMarker = "__TEMPEST_ENV_START__\0";
  const endMarker = "__TEMPEST_ENV_END__\0";
  let slice = output;
  const startIdx = slice.indexOf(startMarker);
  if (startIdx >= 0) {
    slice = slice.slice(startIdx + startMarker.length);
  }
  const endIdx = slice.indexOf(endMarker);
  if (endIdx >= 0) {
    slice = slice.slice(0, endIdx);
  }

  const env: Record<string, string> = {};
  for (const entry of slice.split("\0")) {
    if (!entry) continue;
    const eq = entry.indexOf("=");
    if (eq <= 0) continue;
    env[entry.slice(0, eq)] = entry.slice(eq + 1);
  }
  return env;
}

let cachedLoginShellEnv: Record<string, string> | null = null;
let loginShellEnvInFlight: Promise<Record<string, string>> | null = null;
let loginShellEnvFailedAt = 0;

async function getLoginShellEnv(): Promise<Record<string, string>> {
  if (cachedLoginShellEnv !== null) return cachedLoginShellEnv;
  if (process.platform !== "darwin") {
    cachedLoginShellEnv = {};
    return cachedLoginShellEnv;
  }
  if (
    loginShellEnvFailedAt > 0 &&
    Date.now() - loginShellEnvFailedAt < LOGIN_SHELL_ENV_RETRY_COOLDOWN_MS
  ) {
    return {};
  }
  if (loginShellEnvInFlight) return loginShellEnvInFlight;

  loginShellEnvInFlight = runCommandWithHardTimeout(
    [
      "/bin/zsh",
      "-l",
      "-i",
      "-c",
      "printf '__TEMPEST_ENV_START__\\0'; env -0; printf '__TEMPEST_ENV_END__\\0'",
    ],
    { timeoutMs: LOGIN_SHELL_ENV_TIMEOUT_MS },
  )
    .then((res) => {
      if (!res.timedOut && res.exitCode === 0) {
        cachedLoginShellEnv = parseNullDelimitedEnv(res.stdout);
        loginShellEnvFailedAt = 0;
        return cachedLoginShellEnv;
      }
      loginShellEnvFailedAt = Date.now();
      return {};
    })
    .catch(() => {
      loginShellEnvFailedAt = Date.now();
      return {};
    })
    .finally(() => {
      loginShellEnvInFlight = null;
    });

  return loginShellEnvInFlight;
}

export async function resolveKeychainEnvVars(
  agent: string,
  names: readonly string[] | undefined,
  keychain?: KeychainClient | null,
): Promise<Record<string, string>> {
  if (!names || names.length === 0 || !keychain) return {};

  const resolved: Record<string, string> = {};
  for (const name of names) {
    try {
      const value = await keychain.getSecret(name);
      if (value === null) {
        console.warn(`[subscriptions] ${agent} env var ${name} not found in keychain, skipping`);
        continue;
      }
      resolved[name] = value;
    } catch (err) {
      console.warn(`[subscriptions] Failed to read keychain for ${name}:`, err);
    }
  }
  return resolved;
}

export function buildProbeEnv(
  extraEnv?: Record<string, string>,
  baseEnv?: Record<string, string | undefined>,
  loginEnv?: Record<string, string>,
): Record<string, string> {
  const merged: Record<string, string> = {};
  if (loginEnv) {
    for (const [k, v] of Object.entries(loginEnv)) {
      if (v !== undefined) merged[k] = v;
    }
  }
  const source = baseEnv ?? process.env;
  for (const [k, v] of Object.entries(source)) {
    if (v !== undefined) merged[k] = v;
  }
  if (!baseEnv) {
    merged.PATH = getResolvedPATH();
  }
  if (extraEnv) {
    for (const [k, v] of Object.entries(extraEnv)) {
      merged[k] = v;
    }
  }
  return merged;
}

async function resolveProbeEnv(extraEnv?: Record<string, string>): Promise<Record<string, string>> {
  const loginEnv = await getLoginShellEnv();
  return buildProbeEnv(extraEnv, undefined, loginEnv);
}

export function truncateError(message: string, maxLen: number = MAX_ERROR_MESSAGE_LEN): string {
  const collapsed = message.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxLen) return collapsed;
  return `${collapsed.slice(0, Math.max(0, maxLen - 1)).trimEnd()}…`;
}

/**
 * Claude Code stores macOS Keychain credentials under "Claude Code-credentials"
 * for the default ~/.claude directory, and appends an 8-hex-char SHA-256 hash
 * suffix of the resolved config dir when CLAUDE_CONFIG_DIR is customized.
 */
export function claudeKeychainServiceName(configDir?: string): string {
  const trimmed = configDir?.trim();
  if (!trimmed) return "Claude Code-credentials";
  const resolvedDir = resolve(trimmed);
  const defaultDir = resolve(join(homedir(), ".claude"));
  if (resolvedDir === defaultDir) return "Claude Code-credentials";
  const hash = createHash("sha256").update(resolvedDir).digest("hex").slice(0, 8);
  return `Claude Code-credentials-${hash}`;
}

interface ProviderMeta {
  provider: SubscriptionProviderId;
  displayName: string;
  shortName: string;
}

const PROVIDER_META: Record<SubscriptionProviderId, ProviderMeta> = {
  claude: { provider: "claude", displayName: "Claude", shortName: "Claude" },
  codex: { provider: "codex", displayName: "Codex", shortName: "Codex" },
  antigravity: { provider: "antigravity", displayName: "Antigravity", shortName: "Agy" },
};

const PROVIDER_ORDER: readonly SubscriptionProviderId[] = [
  "claude",
  "codex",
  "antigravity",
];

// ---------------------------------------------------------------------------
// Shared formatting / parsing helpers
// ---------------------------------------------------------------------------

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value)));
}

function parseIsoResetMs(value: unknown): number | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms) || ms <= MIN_VALID_RESET_MS) return null;
  return ms;
}

function parseUnixSecResetMs(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const ms = value > 1e12 ? value : value * 1000;
  if (ms <= MIN_VALID_RESET_MS) return null;
  return ms;
}

function makeQuota(
  provider: SubscriptionProviderId,
  partial: Omit<SubscriptionQuota, "provider" | "displayName" | "shortName">,
): SubscriptionQuota {
  return {
    ...PROVIDER_META[provider],
    ...partial,
  };
}

function pickHighestPercentWindow(
  windows: readonly SubscriptionWindow[],
): string | undefined {
  let best: SubscriptionWindow | undefined;
  for (const w of windows) {
    if (!best || w.usedPercent > best.usedPercent) {
      best = w;
    }
  }
  return best?.id;
}

// ---------------------------------------------------------------------------
// Claude parser & probe
// ---------------------------------------------------------------------------

export function parseClaudeCredentials(raw: string): ClaudeOAuthCredentials | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  // Allow raw bearer token via env var.
  if (!trimmed.startsWith("{")) {
    return { accessToken: trimmed };
  }

  let parsed: any;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;

  const oauth =
    parsed.claudeAiOauth && typeof parsed.claudeAiOauth === "object"
      ? parsed.claudeAiOauth
      : parsed;

  if (typeof oauth.accessToken !== "string" || !oauth.accessToken.trim()) {
    return null;
  }

  return {
    accessToken: oauth.accessToken.trim(),
    subscriptionType:
      typeof oauth.subscriptionType === "string" ? oauth.subscriptionType : undefined,
    rateLimitTier:
      typeof oauth.rateLimitTier === "string" ? oauth.rateLimitTier : undefined,
    expiresAt: typeof oauth.expiresAt === "number" ? oauth.expiresAt : undefined,
  };
}

export function formatClaudePlanLabel(
  subscriptionType?: string,
  rateLimitTier?: string,
): string | undefined {
  if (rateLimitTier) {
    const tier = rateLimitTier.toLowerCase();
    const maxMatch = tier.match(/max[_-]?(\d+x)/);
    if (maxMatch) return `Max ${maxMatch[1]}`;
    if (tier.includes("max")) return "Max";
    if (tier.includes("pro")) return "Pro";
    if (tier.includes("team")) return "Team";
    if (tier.includes("enterprise")) return "Enterprise";
  }
  if (subscriptionType) {
    const sub = subscriptionType.trim().toLowerCase();
    if (!sub) return undefined;
    return sub.charAt(0).toUpperCase() + sub.slice(1);
  }
  return undefined;
}

function formatClaudeLimitGroup(group: unknown): string {
  if (typeof group !== "string") return "Limit";
  const lower = group.toLowerCase();
  if (lower === "five_hour" || lower === "5h" || lower === "session") return "5h";
  if (lower === "weekly" || lower === "seven_day" || lower === "7d") return "Weekly";
  if (lower === "daily") return "Daily";
  return group.charAt(0).toUpperCase() + group.slice(1);
}

function formatCurrencyAmount(
  amountMinor: number,
  exponent: number,
  currency?: string | null,
): string {
  const value = amountMinor / Math.pow(10, exponent);
  const symbol = !currency || currency.toUpperCase() === "USD" ? "$" : `${currency} `;
  return `${symbol}${value.toFixed(exponent > 0 ? 2 : 0)}`;
}

export function parseClaudeUsageResponse(
  raw: unknown,
  meta?: { planLabel?: string; fetchedAt?: number },
): SubscriptionQuota {
  const fetchedAt = meta?.fetchedAt ?? Date.now();
  if (!raw || typeof raw !== "object") {
    return makeQuota("claude", {
      status: "error",
      planLabel: meta?.planLabel,
      windows: [],
      error: "Unexpected response from Claude usage API",
      fetchedAt: null,
      isStale: false,
    });
  }

  const json = raw as Record<string, any>;
  const accountWindows: SubscriptionWindow[] = [];
  const modelWindows: SubscriptionWindow[] = [];

  if (json.five_hour && typeof json.five_hour.utilization === "number") {
    accountWindows.push({
      id: "five_hour",
      label: "5h",
      usedPercent: clampPercent(json.five_hour.utilization),
      resetsAt: parseIsoResetMs(json.five_hour.resets_at),
    });
  }

  if (json.seven_day && typeof json.seven_day.utilization === "number") {
    accountWindows.push({
      id: "seven_day",
      label: "Weekly",
      usedPercent: clampPercent(json.seven_day.utilization),
      resetsAt: parseIsoResetMs(json.seven_day.resets_at),
    });
  }

  const seenModelNames = new Set<string>();
  if (json.seven_day_opus && typeof json.seven_day_opus.utilization === "number") {
    seenModelNames.add("opus:weekly");
    modelWindows.push({
      id: "seven_day_opus",
      label: "Opus · Weekly",
      group: "Models",
      usedPercent: clampPercent(json.seven_day_opus.utilization),
      resetsAt: parseIsoResetMs(json.seven_day_opus.resets_at),
    });
  }

  if (json.seven_day_sonnet && typeof json.seven_day_sonnet.utilization === "number") {
    seenModelNames.add("sonnet:weekly");
    modelWindows.push({
      id: "seven_day_sonnet",
      label: "Sonnet · Weekly",
      group: "Models",
      usedPercent: clampPercent(json.seven_day_sonnet.utilization),
      resetsAt: parseIsoResetMs(json.seven_day_sonnet.resets_at),
    });
  }

  // Newer Anthropic responses also return a structured `limits[]` array that
  // can include model-scoped limits not represented by seven_day_opus/sonnet.
  if (Array.isArray(json.limits)) {
    const hasFiveHour = accountWindows.some((w) => w.id === "five_hour");
    const hasSevenDay = accountWindows.some((w) => w.id === "seven_day");

    for (const item of json.limits) {
      if (!item || typeof item !== "object" || typeof item.percent !== "number") {
        continue;
      }
      const kind = typeof item.kind === "string" ? item.kind : "";
      const group = typeof item.group === "string" ? item.group : "";
      const groupLabel = formatClaudeLimitGroup(group || kind);
      const modelDisplay: string | undefined =
        typeof item.scope?.model?.display_name === "string"
          ? item.scope.model.display_name.trim()
          : undefined;

      if (modelDisplay) {
        const dedupeKey = `${modelDisplay.toLowerCase()}:${groupLabel.toLowerCase()}`;
        if (seenModelNames.has(dedupeKey)) continue;
        seenModelNames.add(dedupeKey);
        modelWindows.push({
          id: `limit_${dedupeKey}`,
          label: `${modelDisplay} · ${groupLabel}`,
          group: "Models",
          usedPercent: clampPercent(item.percent),
          resetsAt: parseIsoResetMs(item.resets_at),
        });
      } else if (kind === "five_hour" || group === "five_hour") {
        if (!hasFiveHour && !accountWindows.some((w) => w.id === "five_hour")) {
          accountWindows.unshift({
            id: "five_hour",
            label: "5h",
            usedPercent: clampPercent(item.percent),
            resetsAt: parseIsoResetMs(item.resets_at),
          });
        }
      } else if (kind === "weekly_all" || group === "weekly") {
        if (!hasSevenDay && !accountWindows.some((w) => w.id === "seven_day")) {
          accountWindows.push({
            id: "seven_day",
            label: "Weekly",
            usedPercent: clampPercent(item.percent),
            resetsAt: parseIsoResetMs(item.resets_at),
          });
        }
      }
    }
  }

  const windows = [...accountWindows, ...modelWindows];
  if (windows.length === 0) {
    return makeQuota("claude", {
      status: "unavailable",
      planLabel: meta?.planLabel,
      windows: [],
      error: "No subscription quota windows reported for this account",
      fetchedAt: null,
      isStale: false,
    });
  }

  let extraNote: string | undefined;
  const extra = json.extra_usage;
  const spend = json.spend;
  if (extra && extra.is_enabled === true) {
    const exp = typeof extra.decimal_places === "number" ? extra.decimal_places : 2;
    if (typeof extra.used_credits === "number" && typeof extra.monthly_limit === "number") {
      const used = formatCurrencyAmount(extra.used_credits, exp, extra.currency);
      const limit = formatCurrencyAmount(extra.monthly_limit, exp, extra.currency);
      extraNote = `Extra usage: ${used} / ${limit}`;
    } else if (typeof extra.utilization === "number") {
      extraNote = `Extra usage: ${clampPercent(extra.utilization)}%`;
    } else {
      extraNote = "Extra usage enabled";
    }
  } else if (spend && spend.enabled === true && spend.used && typeof spend.used.amount_minor === "number") {
    const exp = typeof spend.used.exponent === "number" ? spend.used.exponent : 2;
    const used = formatCurrencyAmount(spend.used.amount_minor, exp, spend.used.currency);
    if (spend.limit && typeof spend.limit.amount_minor === "number") {
      const limit = formatCurrencyAmount(spend.limit.amount_minor, exp, spend.limit.currency);
      extraNote = `Extra spend: ${used} / ${limit}`;
    } else {
      extraNote = `Extra spend: ${used}`;
    }
  }

  const primaryWindowId =
    pickHighestPercentWindow(accountWindows) ?? pickHighestPercentWindow(windows);

  return makeQuota("claude", {
    status: "ok",
    planLabel: meta?.planLabel,
    windows,
    primaryWindowId,
    extraNote,
    fetchedAt,
    isStale: false,
  });
}

export interface ReadClaudeCredentialsOptions {
  env?: Record<string, string | undefined>;
  credentialsFilePath?: string;
  skipEnv?: boolean;
  skipFile?: boolean;
  keychainTimeoutMs?: number;
  readKeychain?: (serviceName: string) => Promise<{
    stdout: string;
    exitCode: number;
    timedOut: boolean;
  }>;
  now?: () => number;
}

async function runClaudeKeychainLookup(
  serviceName: string,
  timeoutMs: number,
): Promise<{
  stdout: string;
  exitCode: number;
  timedOut: boolean;
}> {
  if (process.platform !== "darwin") {
    return { stdout: "", exitCode: 44, timedOut: false };
  }
  const res = await runCommandWithHardTimeout(
    ["/usr/bin/security", "find-generic-password", "-s", serviceName, "-w"],
    { timeoutMs },
  );
  return { stdout: res.stdout, exitCode: res.exitCode, timedOut: res.timedOut };
}

function isKeychainBlockedResult(lookup: { exitCode: number; timedOut: boolean }): boolean {
  // macOS `security` exit codes (low byte of OSStatus):
  //   36  = errSecInteractionNotAllowed (-25308 & 0xFF)
  //   51  = errSecAuthFailed            (-25293 & 0xFF)
  //   128 = errSecUserCanceled          (-128   & 0xFF)
  return (
    lookup.timedOut ||
    lookup.exitCode === 36 ||
    lookup.exitCode === 51 ||
    lookup.exitCode === 128
  );
}

export async function readClaudeCredentials(
  options?: ReadClaudeCredentialsOptions,
): Promise<ClaudeCredentialLookupResult> {
  const env = options?.env ?? (await resolveProbeEnv());
  const now = options?.now ? options.now() : Date.now();

  if (!options?.skipEnv && env.CLAUDE_CODE_OAUTH_TOKEN) {
    const fromEnv = parseClaudeCredentials(env.CLAUDE_CODE_OAUTH_TOKEN);
    if (fromEnv) return { credentials: fromEnv, source: "env" };
  }

  // Check file-based credentials before invoking macOS Keychain so users with
  // a valid credentials file never incur a Keychain lookup or authorization prompt.
  const credPath =
    options?.credentialsFilePath ??
    join(env.CLAUDE_CONFIG_DIR?.trim() || join(homedir(), ".claude"), ".credentials.json");

  if (!options?.skipFile && existsSync(credPath)) {
    try {
      const raw = readFileSync(credPath, "utf-8");
      const fromFile = parseClaudeCredentials(raw);
      if (fromFile && (fromFile.expiresAt === undefined || fromFile.expiresAt > now)) {
        return { credentials: fromFile, source: "file" };
      }
    } catch {
      // Unreadable credentials file — fall through to Keychain
    }
  }

  if (options?.readKeychain || process.platform === "darwin") {
    const timeoutMs = options?.keychainTimeoutMs ?? KEYCHAIN_BG_TIMEOUT_MS;
    const lookupFn =
      options?.readKeychain ??
      ((svc: string) => runClaudeKeychainLookup(svc, timeoutMs));

    const primaryService = claudeKeychainServiceName(env.CLAUDE_CONFIG_DIR);
    const services =
      primaryService === "Claude Code-credentials"
        ? [primaryService]
        : [primaryService, "Claude Code-credentials"];

    for (const service of services) {
      const lookup = await lookupFn(service);
      if (lookup.exitCode === 0 && !lookup.timedOut) {
        const fromKeychain = parseClaudeCredentials(lookup.stdout);
        if (fromKeychain) return { credentials: fromKeychain, source: "keychain" };
      }
      if (isKeychainBlockedResult(lookup)) {
        return { credentials: null, keychainBlocked: true };
      }
    }
  }

  return { credentials: null };
}

export function parseRetryAfterMs(header: string | null, now: number = Date.now()): number | null {
  if (!header) return null;
  const trimmed = header.trim();
  if (!trimmed) return null;
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds > 0) {
    return Math.ceil(seconds * 1000);
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    const delta = dateMs - now;
    return delta > 0 ? delta : null;
  }
  return null;
}

interface ProbeOutcome {
  quota: SubscriptionQuota;
  backoffMs?: number;
  /** When true, pause background auto-polling until the user triggers a manual refresh. */
  pauseAutoRefresh?: boolean;
}

async function queryClaudeUsageEndpoint(
  creds: ClaudeOAuthCredentials,
  fetchImpl: typeof fetch,
): Promise<Response> {
  return fetchImpl("https://api.anthropic.com/api/oauth/usage", {
    headers: {
      Authorization: `Bearer ${creds.accessToken}`,
      "anthropic-beta": "oauth-2025-04-20",
      "User-Agent": "Tempest",
      "Content-Type": "application/json",
    },
    signal: AbortSignal.timeout(CLAUDE_HTTP_TIMEOUT_MS),
  });
}

export async function fetchClaudeSubscription(options?: {
  forceRefresh?: boolean;
  readCredentials?: (opts?: ReadClaudeCredentialsOptions) => Promise<ClaudeCredentialLookupResult>;
  fetchImpl?: typeof fetch;
}): Promise<ProbeOutcome> {
  const readCreds = options?.readCredentials ?? readClaudeCredentials;
  const fetchImpl = options?.fetchImpl ?? fetch;
  const keychainTimeoutMs = options?.forceRefresh
    ? KEYCHAIN_MANUAL_TIMEOUT_MS
    : KEYCHAIN_BG_TIMEOUT_MS;

  let lookup = await readCreds({ keychainTimeoutMs });
  if (!lookup.credentials) {
    if (lookup.keychainBlocked) {
      return {
        pauseAutoRefresh: true,
        quota: makeQuota("claude", {
          status: "error",
          windows: [],
          error:
            "Claude Keychain access timed out or was denied — click Refresh to retry or set CLAUDE_CODE_OAUTH_TOKEN",
          fetchedAt: null,
          isStale: false,
        }),
      };
    }
    return {
      quota: makeQuota("claude", {
        status: "unavailable",
        windows: [],
        error: "Not signed in to Claude Code",
        fetchedAt: null,
        isStale: false,
      }),
    };
  }

  let creds = lookup.credentials;
  let planLabel = formatClaudePlanLabel(creds.subscriptionType, creds.rateLimitTier);
  const triedTokens = new Set<string>([creds.accessToken]);

  try {
    let res = await queryClaudeUsageEndpoint(creds, fetchImpl);

    // If an env or file token is rejected (e.g. setup token lacking usage scope,
    // or a stale .credentials.json without expiresAt), fall through to remaining
    // sources in order (env -> file -> keychain).
    while (
      (res.status === 401 || res.status === 403) &&
      (lookup.source === "env" || lookup.source === "file")
    ) {
      const nextOpts: ReadClaudeCredentialsOptions =
        lookup.source === "env"
          ? { skipEnv: true, keychainTimeoutMs }
          : { skipEnv: true, skipFile: true, keychainTimeoutMs };
      const fallback = await readCreds(nextOpts);
      if (fallback.keychainBlocked) {
        return {
          pauseAutoRefresh: true,
          quota: makeQuota("claude", {
            status: "error",
            planLabel,
            windows: [],
            error:
              "Claude Keychain access timed out or was denied — click Refresh to retry or set CLAUDE_CODE_OAUTH_TOKEN",
            fetchedAt: null,
            isStale: false,
          }),
        };
      }
      if (!fallback.credentials) break;
      lookup = fallback;
      if (triedTokens.has(fallback.credentials.accessToken)) continue;
      triedTokens.add(fallback.credentials.accessToken);
      creds = fallback.credentials;
      planLabel = formatClaudePlanLabel(creds.subscriptionType, creds.rateLimitTier);
      res = await queryClaudeUsageEndpoint(creds, fetchImpl);
    }

    if (res.status === 429) {
      const retryAfter = parseRetryAfterMs(res.headers.get("retry-after"));
      const backoffMs = Math.min(
        MAX_BACKOFF_MS,
        Math.max(CLAUDE_RATE_LIMIT_BACKOFF_MS, retryAfter ?? 0),
      );
      return {
        backoffMs,
        quota: makeQuota("claude", {
          status: "error",
          planLabel,
          windows: [],
          error: "Rate limited by Anthropic usage API — retrying later",
          fetchedAt: null,
          isStale: false,
        }),
      };
    }

    if (res.status === 401 || res.status === 403) {
      return {
        quota: makeQuota("claude", {
          status: "error",
          planLabel,
          windows: [],
          error: "Claude OAuth token expired — open Claude Code to refresh",
          fetchedAt: null,
          isStale: false,
        }),
      };
    }

    if (!res.ok) {
      return {
        quota: makeQuota("claude", {
          status: "error",
          planLabel,
          windows: [],
          error: `Claude usage API returned HTTP ${res.status}`,
          fetchedAt: null,
          isStale: false,
        }),
      };
    }

    const json = await res.json();
    return { quota: parseClaudeUsageResponse(json, { planLabel }) };
  } catch (err) {
    const message =
      err instanceof Error && err.name === "TimeoutError"
        ? "Claude usage request timed out"
        : "Failed to reach Claude usage API";
    return {
      quota: makeQuota("claude", {
        status: "error",
        planLabel,
        windows: [],
        error: message,
        fetchedAt: null,
        isStale: false,
      }),
    };
  }
}

// ---------------------------------------------------------------------------
// Codex parser & probe
// ---------------------------------------------------------------------------

const CODEX_PLAN_LABELS: Record<string, string> = {
  free: "Free",
  go: "Go",
  plus: "Plus",
  pro: "Pro",
  prolite: "Pro Lite",
  promax: "Pro Max",
  team: "Team",
  business: "Business",
  enterprise: "Enterprise",
  edu: "Edu",
  edu_plus: "Edu Plus",
  edu_pro: "Edu Pro",
};

export function formatCodexPlanLabel(planType?: string | null): string | undefined {
  if (!planType || typeof planType !== "string") return undefined;
  const key = planType.trim().toLowerCase();
  if (!key || key === "unknown") return undefined;
  if (CODEX_PLAN_LABELS[key]) return CODEX_PLAN_LABELS[key];
  return key
    .split("_")
    .map((part) => (part ? part.charAt(0).toUpperCase() + part.slice(1) : ""))
    .join(" ");
}

export function formatDurationWindowLabel(
  windowDurationMins?: number | null,
  fallback: string = "Limit",
): string {
  if (typeof windowDurationMins !== "number" || !Number.isFinite(windowDurationMins) || windowDurationMins <= 0) {
    return fallback;
  }
  if (windowDurationMins === 10080) return "Weekly";
  if (windowDurationMins === 1440) return "Daily";
  if (windowDurationMins % 1440 === 0) return `${windowDurationMins / 1440}d`;
  if (windowDurationMins % 60 === 0) return `${windowDurationMins / 60}h`;
  return `${windowDurationMins}m`;
}

function extractCodexBucketWindows(
  snapshot: Record<string, any>,
  idPrefix: string,
  group?: string,
): Array<SubscriptionWindow & { durationMins: number }> {
  const out: Array<SubscriptionWindow & { durationMins: number }> = [];
  const slots: ReadonlyArray<readonly ["primary" | "secondary", string]> = [
    ["primary", "Primary"],
    ["secondary", "Secondary"],
  ];

  for (const [slot, fallbackLabel] of slots) {
    const win = snapshot[slot];
    if (!win || typeof win !== "object" || typeof win.usedPercent !== "number") {
      continue;
    }
    const durationMins =
      typeof win.windowDurationMins === "number" && Number.isFinite(win.windowDurationMins)
        ? win.windowDurationMins
        : Number.MAX_SAFE_INTEGER;
    out.push({
      id: `${idPrefix}_${slot}`,
      label: formatDurationWindowLabel(win.windowDurationMins, fallbackLabel),
      group,
      usedPercent: clampPercent(win.usedPercent),
      resetsAt: parseUnixSecResetMs(win.resetsAt),
      durationMins,
    });
  }

  // Show shorter window first (e.g. 5h before Weekly)
  out.sort((a, b) => a.durationMins - b.durationMins);
  return out;
}

export function parseCodexRateLimitsResponse(
  rateLimitsMsg: unknown,
  accountMsg?: unknown,
  fetchedAt: number = Date.now(),
): SubscriptionQuota {
  const accountResult = (accountMsg as any)?.result ?? accountMsg;
  const account = accountResult?.account ?? null;
  const accountPlan = formatCodexPlanLabel(account?.planType);

  const rlEnvelope = rateLimitsMsg as any;
  if (rlEnvelope?.error) {
    if (account?.type === "apiKey") {
      return makeQuota("codex", {
        status: "unavailable",
        windows: [],
        error: "Using OpenAI API key (no ChatGPT subscription limits)",
        fetchedAt: null,
        isStale: false,
      });
    }
    if (account === null && accountResult?.requiresOpenaiAuth) {
      return makeQuota("codex", {
        status: "unavailable",
        windows: [],
        error: "Not signed in to Codex",
        fetchedAt: null,
        isStale: false,
      });
    }
    return makeQuota("codex", {
      status: "error",
      planLabel: accountPlan,
      windows: [],
      error:
        typeof rlEnvelope.error.message === "string" && rlEnvelope.error.message.trim()
          ? truncateError(rlEnvelope.error.message)
          : "Codex rate-limit query failed",
      fetchedAt: null,
      isStale: false,
    });
  }

  const result = rlEnvelope?.result ?? rlEnvelope;
  if (!result || typeof result !== "object") {
    if (account?.type === "apiKey") {
      return makeQuota("codex", {
        status: "unavailable",
        windows: [],
        error: "Using OpenAI API key (no ChatGPT subscription limits)",
        fetchedAt: null,
        isStale: false,
      });
    }
    return makeQuota("codex", {
      status: "error",
      planLabel: accountPlan,
      windows: [],
      error: "Unexpected response from Codex app-server",
      fetchedAt: null,
      isStale: false,
    });
  }

  const primarySnapshot = result.rateLimits as Record<string, any> | undefined;
  const planLabel = formatCodexPlanLabel(primarySnapshot?.planType) ?? accountPlan;

  const mainId =
    typeof primarySnapshot?.limitId === "string" ? primarySnapshot.limitId : "codex";
  const mainWindowsWithDur = primarySnapshot
    ? extractCodexBucketWindows(primarySnapshot, mainId)
    : [];

  const extraWindowsWithDur: Array<SubscriptionWindow & { durationMins: number }> = [];
  if (result.rateLimitsByLimitId && typeof result.rateLimitsByLimitId === "object") {
    for (const [limitId, bucket] of Object.entries(result.rateLimitsByLimitId)) {
      if (limitId === mainId) continue;
      if (!bucket || typeof bucket !== "object") continue;
      const b = bucket as Record<string, any>;
      const groupName =
        (typeof b.limitName === "string" && b.limitName.trim()) ||
        (typeof b.normalModelSlug === "string" && b.normalModelSlug.trim()) ||
        limitId;
      extraWindowsWithDur.push(...extractCodexBucketWindows(b, limitId, groupName));
    }
  }

  const stripDur = ({
    durationMins: _d,
    ...rest
  }: SubscriptionWindow & { durationMins: number }): SubscriptionWindow => rest;

  const mainWindows = mainWindowsWithDur.map(stripDur);
  const windows = [...mainWindows, ...extraWindowsWithDur.map(stripDur)];

  if (windows.length === 0) {
    if (account?.type === "apiKey") {
      return makeQuota("codex", {
        status: "unavailable",
        windows: [],
        error: "Using OpenAI API key (no ChatGPT subscription limits)",
        fetchedAt: null,
        isStale: false,
      });
    }
    if (account === null) {
      return makeQuota("codex", {
        status: "unavailable",
        windows: [],
        error: "Not signed in to Codex",
        fetchedAt: null,
        isStale: false,
      });
    }
    return makeQuota("codex", {
      status: "unavailable",
      planLabel,
      windows: [],
      error: "No subscription quota windows reported by Codex",
      fetchedAt: null,
      isStale: false,
    });
  }

  let extraNote: string | undefined;
  const credits = primarySnapshot?.credits;
  const resetCredits = result.rateLimitResetCredits;
  if (credits?.unlimited) {
    extraNote = "Unlimited credits";
  } else if (credits?.hasCredits && typeof credits.balance === "string" && credits.balance !== "0") {
    extraNote = `Credits: ${credits.balance}`;
  } else if (typeof resetCredits?.availableCount === "number" && resetCredits.availableCount > 0) {
    const n = resetCredits.availableCount;
    extraNote = `${n} reset credit${n === 1 ? "" : "s"} available`;
  }

  const primaryWindowId =
    pickHighestPercentWindow(mainWindows) ?? pickHighestPercentWindow(windows);

  return makeQuota("codex", {
    status: "ok",
    planLabel,
    windows,
    primaryWindowId,
    extraNote,
    fetchedAt,
    isStale: false,
  });
}

export async function fetchCodexSubscription(
  configuredPath?: string,
  options?: {
    envVarNames?: readonly string[];
    keychain?: KeychainClient | null;
    timeoutMs?: number;
    cmd?: string[];
  },
): Promise<ProbeOutcome> {
  let cmd: string[];
  if (options?.cmd) {
    cmd = options.cmd;
  } else {
    let codexPath: string;
    try {
      codexPath = new PathResolver().resolve("codex", configuredPath);
    } catch {
      return {
        quota: makeQuota("codex", {
          status: "unavailable",
          windows: [],
          error: "Codex CLI not found",
          fetchedAt: null,
          isStale: false,
        }),
      };
    }
    cmd = [codexPath, "app-server"];
  }

  const keychainEnv = await resolveKeychainEnvVars(
    "codex",
    options?.envVarNames,
    options?.keychain,
  );
  const env = await resolveProbeEnv(keychainEnv);
  const timeoutMs = options?.timeoutMs ?? CODEX_PROBE_TIMEOUT_MS;

  let proc: ReturnType<typeof Bun.spawn> | undefined;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;

  const timeoutPromise = new Promise<ProbeOutcome>((resolveTimeout) => {
    timer = setTimeout(() => {
      timedOut = true;
      void reader?.cancel().catch(() => {});
      killProcessWithEscalation(proc);
      resolveTimeout({
        quota: makeQuota("codex", {
          status: "error",
          windows: [],
          error: "Codex quota query timed out",
          fetchedAt: null,
          isStale: false,
        }),
      });
    }, timeoutMs);
  });

  const runProbe = async (): Promise<ProbeOutcome> => {
    try {
      proc = Bun.spawn({
        cmd,
        env,
        cwd: tmpdir(),
        stdin: "pipe",
        stdout: "pipe",
        stderr: "ignore",
      });

      const stdin = proc.stdin as import("bun").FileSink;
      const send = (msg: unknown) => {
        stdin.write(JSON.stringify(msg) + "\n");
        stdin.flush();
      };

      send({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { clientInfo: { name: "tempest", version: "0" } },
      });
      send({ jsonrpc: "2.0", method: "initialized" });
      send({ jsonrpc: "2.0", id: 2, method: "account/read", params: {} });
      send({ jsonrpc: "2.0", id: 3, method: "account/rateLimits/read", params: {} });

      const decoder = new TextDecoder();
      let buffer = "";
      reader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
      let accountMsg: unknown;
      let rateLimitsMsg: unknown;

      for (;;) {
        const { done, value } = await reader.read();
        if (done || timedOut) break;
        buffer += decoder.decode(value, { stream: true });
        let newline: number;
        while ((newline = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          let msg: any;
          try {
            msg = JSON.parse(line);
          } catch {
            continue;
          }
          if (msg?.id === 2) accountMsg = msg;
          if (msg?.id === 3) rateLimitsMsg = msg;
          if (accountMsg !== undefined && rateLimitsMsg !== undefined) {
            return { quota: parseCodexRateLimitsResponse(rateLimitsMsg, accountMsg) };
          }
        }
      }

      if (timedOut) {
        return {
          quota: makeQuota("codex", {
            status: "error",
            windows: [],
            error: "Codex quota query timed out",
            fetchedAt: null,
            isStale: false,
          }),
        };
      }

      if (rateLimitsMsg !== undefined || accountMsg !== undefined) {
        return { quota: parseCodexRateLimitsResponse(rateLimitsMsg, accountMsg) };
      }

      return {
        quota: makeQuota("codex", {
          status: "error",
          windows: [],
          error: "Codex app-server returned no data",
          fetchedAt: null,
          isStale: false,
        }),
      };
    } catch {
      return {
        quota: makeQuota("codex", {
          status: "error",
          windows: [],
          error: timedOut ? "Codex quota query timed out" : "Failed to query Codex app-server",
          fetchedAt: null,
          isStale: false,
        }),
      };
    }
  };

  try {
    return await Promise.race([runProbe(), timeoutPromise]);
  } finally {
    if (timer) clearTimeout(timer);
    void reader?.cancel().catch(() => {});
    killProcessWithEscalation(proc);
  }
}

// ---------------------------------------------------------------------------
// Antigravity (`agy`) parser & probe
// ---------------------------------------------------------------------------

function agyWindowOrder(windowType: string): number {
  const lower = windowType.toLowerCase();
  if (lower === "5h" || lower === "session") return 0;
  if (lower === "daily") return 1;
  if (lower === "weekly") return 2;
  return 3;
}

function formatAgyWindowLabel(bucket: Record<string, any>): string {
  const w = typeof bucket.window === "string" ? bucket.window.toLowerCase() : "";
  if (w === "5h") return "5h";
  if (w === "weekly") return "Weekly";
  if (w === "daily") return "Daily";
  if (typeof bucket.window === "string" && bucket.window.trim()) {
    return bucket.window.trim();
  }
  if (typeof bucket.name === "string" && bucket.name.trim()) {
    return bucket.name.replace(/\s*limit\s*remaining$/i, "").trim() || bucket.name.trim();
  }
  return typeof bucket.id === "string" ? bucket.id : "Quota";
}

export function parseAntigravityUsageResponse(
  raw: string,
  fetchedAt: number = Date.now(),
): SubscriptionQuota {
  const trimmed = raw.trim();
  if (!trimmed) {
    return makeQuota("antigravity", {
      status: "error",
      windows: [],
      error: "Antigravity returned empty usage output",
      fetchedAt: null,
      isStale: false,
    });
  }

  let json: any;
  try {
    json = JSON.parse(trimmed);
  } catch {
    const firstBrace = trimmed.indexOf("{");
    if (firstBrace >= 0) {
      try {
        json = JSON.parse(trimmed.slice(firstBrace));
      } catch {
        json = null;
      }
    }
  }

  if (!json || typeof json !== "object") {
    return makeQuota("antigravity", {
      status: "error",
      windows: [],
      error: "Failed to parse Antigravity usage output",
      fetchedAt: null,
      isStale: false,
    });
  }

  if (typeof json.status === "string" && json.status !== "SUCCESS") {
    const errText =
      typeof json.error === "string" && json.error.trim()
        ? truncateError(json.error)
        : typeof json.response === "string" && json.response.trim()
          ? truncateError(json.response)
          : `Antigravity usage returned status ${json.status}`;
    return makeQuota("antigravity", {
      status: "error",
      windows: [],
      error: errText,
      fetchedAt: null,
      isStale: false,
    });
  }

  const groups = json.command?.data?.groups;
  if (!Array.isArray(groups) || groups.length === 0) {
    return makeQuota("antigravity", {
      status: "unavailable",
      windows: [],
      error: "No quota groups reported by Antigravity",
      fetchedAt: null,
      isStale: false,
    });
  }

  const windows: SubscriptionWindow[] = [];
  const seenIds = new Map<string, number>();

  for (const group of groups) {
    if (!group || typeof group !== "object") continue;
    const groupName =
      typeof group.name === "string" && group.name.trim()
        ? group.name.trim()
        : undefined;
    const rawBuckets = Array.isArray(group.buckets) ? group.buckets : [];

    const groupWindows: Array<SubscriptionWindow & { order: number }> = [];
    for (const bucket of rawBuckets) {
      if (!bucket || typeof bucket !== "object") continue;
      const remaining =
        typeof bucket.remaining_fraction === "number"
          ? bucket.remaining_fraction
          : typeof bucket.remainingFraction === "number"
            ? bucket.remainingFraction
            : null;
      if (remaining === null || !Number.isFinite(remaining)) continue;

      const usedPercent = clampPercent((1 - remaining) * 100);
      const baseId =
        typeof bucket.id === "string" && bucket.id.trim()
          ? bucket.id.trim()
          : `${groupName ?? "agy"}-${bucket.window ?? groupWindows.length}`;
      const seenCount = seenIds.get(baseId) ?? 0;
      seenIds.set(baseId, seenCount + 1);
      const id = seenCount === 0 ? baseId : `${baseId}-${seenCount + 1}`;
      const resetsAt = parseIsoResetMs(bucket.reset_time ?? bucket.resetTime);

      groupWindows.push({
        id,
        label: formatAgyWindowLabel(bucket),
        group: groupName,
        usedPercent,
        resetsAt,
        order: agyWindowOrder(typeof bucket.window === "string" ? bucket.window : ""),
      });
    }

    groupWindows.sort((a, b) => a.order - b.order);
    for (const { order: _o, ...win } of groupWindows) {
      windows.push(win);
    }
  }

  if (windows.length === 0) {
    return makeQuota("antigravity", {
      status: "unavailable",
      windows: [],
      error: "No quota buckets reported by Antigravity",
      fetchedAt: null,
      isStale: false,
    });
  }

  const primaryWindowId = pickHighestPercentWindow(windows);

  return makeQuota("antigravity", {
    status: "ok",
    windows,
    primaryWindowId,
    fetchedAt,
    isStale: false,
  });
}

export async function fetchAntigravitySubscription(
  configuredPath?: string,
  options?: {
    envVarNames?: readonly string[];
    keychain?: KeychainClient | null;
    timeoutMs?: number;
    cmd?: string[];
  },
): Promise<ProbeOutcome> {
  let cmd: string[];
  if (options?.cmd) {
    cmd = options.cmd;
  } else {
    let agyPath: string;
    try {
      agyPath = new PathResolver().resolve("agy", configuredPath);
    } catch {
      return {
        quota: makeQuota("antigravity", {
          status: "unavailable",
          windows: [],
          error: "Antigravity CLI (agy) not found",
          fetchedAt: null,
          isStale: false,
        }),
      };
    }
    cmd = [agyPath, "--print", "/usage", "--output-format", "json"];
  }

  const keychainEnv = await resolveKeychainEnvVars(
    "antigravity",
    options?.envVarNames,
    options?.keychain,
  );
  const env = await resolveProbeEnv(keychainEnv);
  const timeoutMs = options?.timeoutMs ?? ANTIGRAVITY_PROBE_TIMEOUT_MS;

  const { stdout, stderr, exitCode, timedOut } = await runCommandWithHardTimeout(cmd, {
    env,
    cwd: tmpdir(),
    timeoutMs,
  });

  if (timedOut) {
    return {
      quota: makeQuota("antigravity", {
        status: "error",
        windows: [],
        error: "Antigravity usage query timed out",
        fetchedAt: null,
        isStale: false,
      }),
    };
  }

  if (exitCode !== 0) {
    const combined = `${stderr}\n${stdout}`.toLowerCase();
    const isUnauthenticated =
      combined.includes("not authenticated") ||
      combined.includes("unauthenticated") ||
      combined.includes("not logged in") ||
      combined.includes("not signed in") ||
      combined.includes("please sign in") ||
      combined.includes("please log in") ||
      combined.includes("authentication required");
    if (isUnauthenticated) {
      return {
        quota: makeQuota("antigravity", {
          status: "unavailable",
          windows: [],
          error: "Not signed in to Antigravity",
          fetchedAt: null,
          isStale: false,
        }),
      };
    }
    return {
      quota: makeQuota("antigravity", {
        status: "error",
        windows: [],
        error: `agy exited with code ${exitCode}`,
        fetchedAt: null,
        isStale: false,
      }),
    };
  }

  return { quota: parseAntigravityUsageResponse(stdout) };
}

// ---------------------------------------------------------------------------
// Caching & refresh coordinator
// ---------------------------------------------------------------------------

interface ProviderState {
  current: SubscriptionQuota;
  lastGood: SubscriptionQuota | null;
  lastAttemptAt: number;
  backoffUntil: number;
  autoRefreshPaused: boolean;
  inFlight: Promise<void> | null;
}

interface PersistedSubscriptionCache {
  providers: Partial<Record<SubscriptionProviderId, SubscriptionQuota>>;
  backoffUntil?: Partial<Record<SubscriptionProviderId, number>>;
}

function formatBackoffError(backoffUntil: number, now: number): string {
  const remainingMs = Math.max(0, backoffUntil - now);
  if (remainingMs < 60_000) return "Rate limited — retrying in <1m";
  const mins = Math.ceil(remainingMs / 60_000);
  return `Rate limited — retrying in ${mins}m`;
}

function isValidWindow(value: unknown): value is SubscriptionWindow {
  if (!value || typeof value !== "object") return false;
  const w = value as Record<string, unknown>;
  if (typeof w.id !== "string" || !w.id.trim()) return false;
  if (typeof w.label !== "string" || !w.label.trim()) return false;
  if (typeof w.usedPercent !== "number" || !Number.isFinite(w.usedPercent)) return false;
  if (w.usedPercent < 0 || w.usedPercent > 100) return false;
  if (w.resetsAt !== null && (typeof w.resetsAt !== "number" || !Number.isFinite(w.resetsAt))) {
    return false;
  }
  if (w.group !== undefined && typeof w.group !== "string") return false;
  return true;
}

function isLastGoodExpired(
  quota: SubscriptionQuota,
  now: number,
  maxStaleMs: number = MAX_STALE_LAST_GOOD_MS,
): boolean {
  if (quota.fetchedAt === null || !Number.isFinite(quota.fetchedAt)) return true;
  if (now - quota.fetchedAt > maxStaleMs) return true;
  const windowsWithReset = quota.windows.filter((w) => w.resetsAt !== null);
  if (windowsWithReset.length > 0 && windowsWithReset.every((w) => (w.resetsAt as number) <= now)) {
    return true;
  }
  return false;
}

function sanitizeRestoredQuota(
  provider: SubscriptionProviderId,
  saved: unknown,
  now: number,
  cacheTtlMs: number,
  maxStaleMs: number,
): SubscriptionQuota | null {
  if (!saved || typeof saved !== "object") return null;
  const s = saved as Record<string, unknown>;
  if (s.provider !== provider || s.status !== "ok") return null;
  if (typeof s.fetchedAt !== "number" || !Number.isFinite(s.fetchedAt)) return null;
  if (!Array.isArray(s.windows) || s.windows.length === 0) return null;
  if (!s.windows.every(isValidWindow)) return null;

  const sanitized: SubscriptionQuota = {
    ...PROVIDER_META[provider],
    status: "ok",
    planLabel: typeof s.planLabel === "string" ? s.planLabel : undefined,
    windows: s.windows.map((w) => ({
      id: w.id,
      label: w.label,
      ...(w.group !== undefined ? { group: w.group } : {}),
      usedPercent: clampPercent(w.usedPercent),
      resetsAt: w.resetsAt,
    })),
    primaryWindowId: typeof s.primaryWindowId === "string" ? s.primaryWindowId : undefined,
    extraNote: typeof s.extraNote === "string" ? s.extraNote : undefined,
    fetchedAt: s.fetchedAt,
    isStale: now - s.fetchedAt >= cacheTtlMs,
  };

  if (isLastGoodExpired(sanitized, now, maxStaleMs)) return null;
  return sanitized;
}

type ProviderProbeFn = (
  provider: SubscriptionProviderId,
  paths?: ProviderBinaryPaths,
  meta?: { forceRefresh?: boolean },
) => Promise<ProbeOutcome>;

const defaultProbe: ProviderProbeFn = async (provider, paths, meta) => {
  switch (provider) {
    case "claude":
      return fetchClaudeSubscription({ forceRefresh: meta?.forceRefresh });
    case "codex":
      return fetchCodexSubscription(paths?.codexPath, {
        envVarNames: paths?.codexEnvVarNames,
        keychain: paths?.keychain,
      });
    case "antigravity":
      return fetchAntigravitySubscription(paths?.antigravityPath, {
        envVarNames: paths?.antigravityEnvVarNames,
        keychain: paths?.keychain,
      });
  }
};

export class SubscriptionService {
  private readonly states: Record<SubscriptionProviderId, ProviderState>;
  private readonly probe: ProviderProbeFn;
  private readonly cacheFile: string | null;
  private readonly cacheTtlMs: number;
  private readonly maxStaleMs: number;
  private readonly probeDeadlineMs: number;
  private readonly manualProbeDeadlineMs: number;
  private readonly now: () => number;
  private stateLoaded = false;

  constructor(options?: {
    probe?: ProviderProbeFn;
    cacheFile?: string | null;
    cacheTtlMs?: number;
    maxStaleMs?: number;
    probeDeadlineMs?: number;
    manualProbeDeadlineMs?: number;
    now?: () => number;
  }) {
    this.probe = options?.probe ?? defaultProbe;
    this.cacheFile = options?.cacheFile !== undefined ? options.cacheFile : SUBSCRIPTION_USAGE_FILE;
    this.cacheTtlMs = options?.cacheTtlMs ?? CACHE_TTL_MS;
    this.maxStaleMs = options?.maxStaleMs ?? MAX_STALE_LAST_GOOD_MS;
    this.probeDeadlineMs = options?.probeDeadlineMs ?? DEFAULT_PROBE_DEADLINE_MS;
    this.manualProbeDeadlineMs =
      options?.manualProbeDeadlineMs ??
      Math.max(this.probeDeadlineMs, MANUAL_PROBE_DEADLINE_MS);
    this.now = options?.now ?? (() => Date.now());

    this.states = {
      claude: this.initialState("claude"),
      codex: this.initialState("codex"),
      antigravity: this.initialState("antigravity"),
    };
  }

  private initialState(provider: SubscriptionProviderId): ProviderState {
    return {
      current: makeQuota(provider, {
        status: "loading",
        windows: [],
        fetchedAt: null,
        isStale: false,
      }),
      lastGood: null,
      lastAttemptAt: 0,
      backoffUntil: 0,
      autoRefreshPaused: false,
      inFlight: null,
    };
  }

  private ensureStateLoaded(): void {
    if (this.stateLoaded) return;
    this.stateLoaded = true;
    if (!this.cacheFile) return;

    try {
      const raw = readFileSync(this.cacheFile, "utf-8");
      const parsed: PersistedSubscriptionCache = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object") return;
      const now = this.now();

      const savedProviders =
        parsed.providers && typeof parsed.providers === "object" ? parsed.providers : {};
      const savedBackoffs =
        parsed.backoffUntil && typeof parsed.backoffUntil === "object" ? parsed.backoffUntil : {};

      for (const provider of PROVIDER_ORDER) {
        const restored = sanitizeRestoredQuota(
          provider,
          savedProviders[provider],
          now,
          this.cacheTtlMs,
          this.maxStaleMs,
        );
        if (restored && restored.fetchedAt !== null) {
          this.states[provider].current = restored;
          this.states[provider].lastGood = restored;
          this.states[provider].lastAttemptAt = restored.fetchedAt;
        }

        const backoff = savedBackoffs[provider];
        if (typeof backoff === "number" && Number.isFinite(backoff) && backoff > now) {
          const clampedBackoff = Math.min(backoff, now + MAX_BACKOFF_MS);
          this.states[provider].backoffUntil = clampedBackoff;
          if (this.states[provider].lastGood) {
            this.states[provider].current = {
              ...this.states[provider].lastGood!,
              isStale: true,
              error: formatBackoffError(clampedBackoff, now),
            };
          } else {
            this.states[provider].current = makeQuota(provider, {
              status: "error",
              windows: [],
              error: formatBackoffError(clampedBackoff, now),
              fetchedAt: null,
              isStale: false,
            });
          }
        }
      }
    } catch {
      // No persisted cache yet or unreadable
    }
  }

  private persistState(): void {
    if (!this.cacheFile) return;
    let tmpPath: string | null = null;
    try {
      const now = this.now();
      const providers: Partial<Record<SubscriptionProviderId, SubscriptionQuota>> = {};
      const backoffUntil: Partial<Record<SubscriptionProviderId, number>> = {};

      for (const provider of PROVIDER_ORDER) {
        const lastGood = this.states[provider].lastGood;
        if (lastGood && lastGood.status === "ok" && !isLastGoodExpired(lastGood, now, this.maxStaleMs)) {
          providers[provider] = lastGood;
        }
        if (this.states[provider].backoffUntil > now) {
          backoffUntil[provider] = Math.min(this.states[provider].backoffUntil, now + MAX_BACKOFF_MS);
        }
      }

      const payload: PersistedSubscriptionCache = {
        providers,
        ...(Object.keys(backoffUntil).length > 0 ? { backoffUntil } : {}),
      };
      mkdirSync(dirname(this.cacheFile), { recursive: true });
      tmpPath = `${this.cacheFile}.tmp.${process.pid}.${Date.now()}`;
      writeFileSync(tmpPath, JSON.stringify(payload, null, 2));
      renameSync(tmpPath, this.cacheFile);
      tmpPath = null;
    } catch (err) {
      if (tmpPath) {
        try {
          unlinkSync(tmpPath);
        } catch {
          // ignore cleanup failure
        }
      }
      console.error("[subscriptions] Failed to persist cache:", err);
    }
  }

  private startProviderRefresh(
    provider: SubscriptionProviderId,
    paths?: ProviderBinaryPaths,
    attemptStartedAt: number = this.now(),
    forceRefresh: boolean = false,
  ): Promise<void> {
    const state = this.states[provider];
    if (state.inFlight) return state.inFlight;

    // Anchor TTL expiration to when the refresh starts rather than when a slow
    // subprocess finishes, so periodic 5-minute polls don't slip to 10 minutes.
    state.lastAttemptAt = attemptStartedAt;

    const deadlineMs = forceRefresh ? this.manualProbeDeadlineMs : this.probeDeadlineMs;
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    const deadlinePromise = new Promise<ProbeOutcome>((_, reject) => {
      deadlineTimer = setTimeout(() => {
        reject(new Error(`${PROVIDER_META[provider].displayName} quota check timed out`));
      }, deadlineMs);
    });

    const promise = Promise.race([
      this.probe(provider, paths, { forceRefresh }),
      deadlinePromise,
    ])
      .then((outcome) => {
        const finishedAt = this.now();
        const prevBackoff = state.backoffUntil;
        if (outcome.backoffMs && outcome.backoffMs > 0) {
          state.backoffUntil = finishedAt + Math.min(outcome.backoffMs, MAX_BACKOFF_MS);
        } else {
          state.backoffUntil = 0;
        }
        state.autoRefreshPaused = Boolean(outcome.pauseAutoRefresh);
        const backoffChanged = state.backoffUntil !== prevBackoff;

        const quota = outcome.quota;
        if (quota.status === "ok") {
          const fresh: SubscriptionQuota = {
            ...quota,
            fetchedAt: quota.fetchedAt ?? finishedAt,
            isStale: false,
            error: undefined,
          };
          state.current = fresh;
          state.lastGood = fresh;
          this.persistState();
        } else if (quota.status === "unavailable") {
          state.current = quota;
          state.lastGood = null;
          this.persistState();
        } else {
          const prevLastGood = state.lastGood;
          if (prevLastGood && !isLastGoodExpired(prevLastGood, finishedAt, this.maxStaleMs)) {
            // Preserve recent last-known-good quota as stale rather than blanking the UI.
            state.current = {
              ...prevLastGood,
              isStale: true,
              error: quota.error,
            };
          } else {
            state.lastGood = null;
            state.current = quota;
          }
          if (backoffChanged || (prevLastGood !== null && state.lastGood === null)) {
            this.persistState();
          }
        }
      })
      .catch((err) => {
        const finishedAt = this.now();
        const message = err instanceof Error ? err.message : "Subscription refresh failed";
        const prevLastGood = state.lastGood;
        if (prevLastGood && !isLastGoodExpired(prevLastGood, finishedAt, this.maxStaleMs)) {
          state.current = {
            ...prevLastGood,
            isStale: true,
            error: message,
          };
        } else {
          state.lastGood = null;
          state.current = makeQuota(provider, {
            status: "error",
            windows: [],
            error: message,
            fetchedAt: null,
            isStale: false,
          });
          if (prevLastGood !== null) {
            this.persistState();
          }
        }
      })
      .finally(() => {
        if (deadlineTimer) clearTimeout(deadlineTimer);
        state.inFlight = null;
      });

    state.inFlight = promise;
    return promise;
  }

  private buildResponse(): SubscriptionUsageResponse {
    const now = this.now();
    let newestFetchedAt: number | null = null;
    let isRefreshing = false;

    const providers = PROVIDER_ORDER.map((id) => {
      const state = this.states[id];
      if (state.inFlight) isRefreshing = true;

      let quota = state.current;
      // Drop stale last-known-good snapshots once they exceed max age or all windows have reset.
      if (quota.status === "ok" && isLastGoodExpired(quota, now, this.maxStaleMs)) {
        state.lastGood = null;
        quota = makeQuota(id, {
          status: "error",
          planLabel: quota.planLabel,
          windows: [],
          error: quota.error ?? "Cached subscription quota has expired",
          fetchedAt: null,
          isStale: false,
        });
        state.current = quota;
      }

      if (quota.fetchedAt !== null) {
        if (newestFetchedAt === null || quota.fetchedAt > newestFetchedAt) {
          newestFetchedAt = quota.fetchedAt;
        }
      }
      if (now < state.backoffUntil) {
        const backoffMsg = formatBackoffError(state.backoffUntil, now);
        if (quota.status === "ok") {
          return { ...quota, isStale: true, error: backoffMsg };
        }
        return { ...quota, error: backoffMsg };
      }
      if (quota.status === "ok" && quota.fetchedAt !== null) {
        const expired = now - quota.fetchedAt >= this.cacheTtlMs;
        if (expired && !quota.isStale) {
          return { ...quota, isStale: true };
        }
      }
      return quota;
    });

    return {
      providers,
      fetchedAt: newestFetchedAt,
      isRefreshing,
    };
  }

  async getSubscriptionUsage(options?: {
    forceRefresh?: boolean;
    paths?: ProviderBinaryPaths;
  }): Promise<SubscriptionUsageResponse> {
    this.ensureStateLoaded();
    const force = options?.forceRefresh === true;
    const now = this.now();

    const pending: Promise<void>[] = [];
    for (const provider of PROVIDER_ORDER) {
      const state = this.states[provider];
      const expired = state.lastAttemptAt === 0 || now - state.lastAttemptAt >= this.cacheTtlMs;
      const backedOff = now < state.backoffUntil;

      // Never bypass an active rate-limit backoff window (even on manual Refresh),
      // since re-hitting a 429'd endpoint early can extend throttling.
      if (backedOff) continue;

      if (force) {
        pending.push(this.startProviderRefresh(provider, options?.paths, now, true));
      } else if (expired && !state.autoRefreshPaused) {
        pending.push(this.startProviderRefresh(provider, options?.paths, now, false));
      }
    }

    if (force && pending.length > 0) {
      await Promise.all(pending);
    }

    return this.buildResponse();
  }
}

const defaultService = new SubscriptionService();

export async function getSubscriptionUsage(options?: {
  forceRefresh?: boolean;
  paths?: ProviderBinaryPaths;
}): Promise<SubscriptionUsageResponse> {
  return defaultService.getSubscriptionUsage(options);
}

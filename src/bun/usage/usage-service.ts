// ============================================================
// Usage tracking service — runs ccusage to get token counts.
//
// Always runs `ccusage@latest` with live pricing. A prior version
// cached pricing with -O/offline mode, but ccusage's offline pricing
// table disagrees with live prices for claude-opus-4-6, inflating
// daily cost by ~60% on cache-heavy days.
// ============================================================

import { readFileSync, writeFileSync, mkdirSync } from "fs";
import type { UsageTokens, UsageResponse } from "../../shared/ipc-types";
import { CCUSAGE_STATE_FILE, TEMPEST_DIR } from "../config/paths";

export type UsageData = Omit<UsageResponse, "isStale">;

export interface CachedResult {
  data: UsageData;
  fetchedAt: number;
  sinceDate: string;
}

interface PersistedState {
  /** Persisted usage cache so data survives app restarts. */
  cachedResult?: CachedResult | null;
}

const CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const EMPTY_USAGE_DATA: UsageData = {
  dailyTotals: null,
  agentBreakdowns: {},
  projectBreakdowns: {},
};

let cached: CachedResult | null = null;
let lastFetchFailed = false;
let fetchInProgress = false;

let stateLoaded = false;

function setSafeRecordEntry(
  record: Record<string, UsageTokens>,
  key: string,
  value: UsageTokens,
): void {
  Object.defineProperty(record, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function hasFullUsageFields(value: unknown): value is UsageTokens {
  if (!value || typeof value !== "object") return false;
  const d = value as Record<string, unknown>;
  return (
    typeof d.inputTokens === "number" &&
    typeof d.outputTokens === "number" &&
    typeof d.cacheCreationTokens === "number" &&
    typeof d.cacheReadTokens === "number" &&
    typeof d.totalTokens === "number" &&
    typeof d.totalCost === "number"
  );
}

function normalizeUsageRecord(
  record: unknown,
): Record<string, UsageTokens> {
  const result: Record<string, UsageTokens> = {};
  if (!record || typeof record !== "object" || Array.isArray(record)) return result;
  for (const [key, value] of Object.entries(record as Record<string, unknown>)) {
    if (!value || typeof value !== "object") continue;
    const parsed = parseUsageDict(value as Record<string, unknown>);
    if (parsed) setSafeRecordEntry(result, key, parsed);
  }
  return result;
}

/**
 * Validate and normalize a persisted `CachedResult` from disk.
 * Older caches missing `cacheCreationTokens`, `totalTokens`, or `agentBreakdowns`
 * are normalized with `fetchedAt = 0` so the next request marks them stale and
 * immediately triggers a background refresh.
 */
export function normalizePersistedCache(raw: unknown): CachedResult | null {
  if (!raw || typeof raw !== "object") return null;
  const saved = raw as Record<string, unknown>;
  const data = saved.data as Record<string, unknown> | null | undefined;
  if (!data || typeof data !== "object" || !data.dailyTotals || typeof data.dailyTotals !== "object") {
    return null;
  }

  const normalizedDaily = parseUsageDict(data.dailyTotals as Record<string, unknown>);
  if (!normalizedDaily) return null;

  const hasValidAgentBreakdowns =
    data.agentBreakdowns !== null &&
    data.agentBreakdowns !== undefined &&
    typeof data.agentBreakdowns === "object" &&
    !Array.isArray(data.agentBreakdowns);

  const validFetchedAt =
    typeof saved.fetchedAt === "number" && Number.isFinite(saved.fetchedAt)
      ? saved.fetchedAt
      : 0;

  const hasNewSchema =
    hasFullUsageFields(data.dailyTotals) &&
    hasValidAgentBreakdowns &&
    validFetchedAt > 0;

  const sinceDate = typeof saved.sinceDate === "string" ? saved.sinceDate : "";

  return {
    data: {
      dailyTotals: normalizedDaily,
      agentBreakdowns: normalizeUsageRecord(data.agentBreakdowns),
      projectBreakdowns: normalizeUsageRecord(data.projectBreakdowns),
    },
    fetchedAt: hasNewSchema ? validFetchedAt : 0,
    sinceDate,
  };
}

function ensureStateLoaded(): void {
  if (stateLoaded) return;
  stateLoaded = true;
  try {
    const raw = readFileSync(CCUSAGE_STATE_FILE, "utf-8");
    const state: PersistedState = JSON.parse(raw);
    const restored = normalizePersistedCache(state.cachedResult);
    if (restored) {
      cached = restored;
      const fetchedLabel =
        restored.fetchedAt > 0
          ? new Date(restored.fetchedAt).toISOString()
          : "legacy schema — refreshing";
      console.log(`[usage] restored cached data from disk (${fetchedLabel})`);
    }
  } catch {
    // No persisted state yet — first run
  }
}

function savePersistedState(): void {
  try {
    const state: PersistedState = { cachedResult: cached };
    mkdirSync(TEMPEST_DIR, { recursive: true });
    writeFileSync(CCUSAGE_STATE_FILE, JSON.stringify(state, null, 2));
  } catch (err) {
    console.error("[usage] Failed to persist state:", err);
  }
}

export function todayString(): string {
  const d = new Date();
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${yyyy}${mm}${dd}`;
}

/** Convert a workspace path to the slug ccusage uses as project key. */
export function projectSlug(from: string): string {
  return from.replace(/\//g, "-");
}

/** Format a token count for compact display: 288, 4.4K, 12.7M */
export function formatTokens(count: number): string {
  if (count >= 999_950) return `${(count / 1_000_000).toFixed(1)}M`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}K`;
  return String(count);
}

async function spawnCCUsage(subArgs: string[]): Promise<string | null> {
  const bunPath = process.execPath;
  const args = [bunPath, "x", "ccusage@latest", ...subArgs];

  console.log(`[usage] running: ccusage@latest ${subArgs.join(" ")}`);

  const proc = Bun.spawn(args, { stdout: "pipe", stderr: "pipe" });

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    console.error("[usage] ccusage timed out after 30s");
    try { proc.kill(); } catch {}
  }, 30_000);

  const outputPromise = new Response(proc.stdout).text();
  const stderrPromise = new Response(proc.stderr).text();
  const [output, stderr] = await Promise.all([outputPromise, stderrPromise]);
  clearTimeout(timer);

  if (timedOut) {
    await proc.exited;
    if (stderr.trim()) {
      console.error("[usage] ccusage stderr:", summarizeStderr(stderr));
    }
    return null;
  }

  const exitCode = await proc.exited;
  if (exitCode !== 0) {
    if (stderr.trim()) {
      console.error(`[usage] ccusage failed with exit code ${exitCode}:`, summarizeStderr(stderr));
    } else {
      console.error(`[usage] ccusage failed with exit code ${exitCode}`);
    }
    return null;
  }

  return output;
}

export interface MergedUsageResult {
  data: UsageData;
  /** True when at least one of the two ccusage invocations failed. */
  partialFailure: boolean;
}

/**
 * Combine the unified multi-agent run and the Claude per-project run.
 * When one half fails, preserve that half from `previousSameDate` (if present)
 * and flag `partialFailure` so the UI shows the data as stale instead of
 * silently dropping multi-agent totals or the PROJECT pill.
 */
export function mergeUsageResults(
  unified: Pick<UsageData, "dailyTotals" | "agentBreakdowns"> | null,
  instances: UsageData | null,
  previousSameDate: UsageData | null,
): MergedUsageResult {
  const unifiedOk = Boolean(unified?.dailyTotals);
  const instancesOk = Boolean(instances?.dailyTotals);

  if (unifiedOk && instancesOk) {
    return {
      data: {
        dailyTotals: unified!.dailyTotals,
        agentBreakdowns: unified!.agentBreakdowns,
        projectBreakdowns: instances!.projectBreakdowns,
      },
      partialFailure: false,
    };
  }

  if (unifiedOk && !instancesOk) {
    return {
      data: {
        dailyTotals: unified!.dailyTotals,
        agentBreakdowns: unified!.agentBreakdowns,
        projectBreakdowns: previousSameDate?.projectBreakdowns ?? {},
      },
      partialFailure: true,
    };
  }

  if (!unifiedOk && instancesOk) {
    const keepPreviousTotals = Boolean(previousSameDate?.dailyTotals);
    return {
      data: {
        dailyTotals: keepPreviousTotals
          ? previousSameDate!.dailyTotals
          : instances!.dailyTotals,
        agentBreakdowns: keepPreviousTotals
          ? previousSameDate!.agentBreakdowns
          : instances!.agentBreakdowns,
        projectBreakdowns: instances!.projectBreakdowns,
      },
      partialFailure: true,
    };
  }

  return {
    data: { ...EMPTY_USAGE_DATA },
    partialFailure: true,
  };
}

async function runCCUsage(
  since: string,
  previousSameDate: UsageData | null,
): Promise<MergedUsageResult> {
  // Run sequentially to avoid concurrent `bun x` lockfile / pricing cache races.
  // 1. Unified multi-agent daily report (totals across all agents + per-agent breakdown).
  const unifiedRaw = await spawnCCUsage([
    "daily",
    "--json",
    "--since",
    since,
    "--by-agent",
  ]);
  const unified = unifiedRaw ? parseUnifiedResponse(unifiedRaw) : null;

  // 2. Claude per-project breakdown (`--instances` lives under the `claude` subcommand).
  const instancesRaw = await spawnCCUsage([
    "claude",
    "daily",
    "--json",
    "--since",
    since,
    "--instances",
  ]);
  const instances = instancesRaw ? parseResponse(instancesRaw) : null;

  return mergeUsageResults(unified, instances, previousSameDate);
}

function summarizeStderr(stderr: string): string {
  const normalized = stderr.trim().replace(/\s+/g, " ");
  return normalized.length > 1000 ? `${normalized.slice(0, 1000)}…` : normalized;
}

function addUsage(a: UsageTokens, b: UsageTokens): UsageTokens {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheCreationTokens: a.cacheCreationTokens + b.cacheCreationTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    totalTokens: a.totalTokens + b.totalTokens,
    totalCost: a.totalCost + b.totalCost,
  };
}

function sumUsageList(entries: UsageTokens[]): UsageTokens {
  let acc: UsageTokens = {
    inputTokens: 0,
    outputTokens: 0,
    cacheCreationTokens: 0,
    cacheReadTokens: 0,
    totalTokens: 0,
    totalCost: 0,
  };
  for (const entry of entries) {
    acc = addUsage(acc, entry);
  }
  return acc;
}

/**
 * Parse unified multi-agent `ccusage daily --json --by-agent` response.
 * Aggregates per-agent breakdowns across all returned periods and returns
 * the overall multi-agent totals.
 */
export function parseUnifiedResponse(
  raw: string,
): Pick<UsageData, "dailyTotals" | "agentBreakdowns"> {
  try {
    const json = JSON.parse(raw);

    const agentBreakdowns: Record<string, UsageTokens> = {};
    const dailyEntries: UsageTokens[] = [];

    if (Array.isArray(json.daily)) {
      for (const day of json.daily) {
        if (!day || typeof day !== "object") continue;

        const dayUsage = parseUsageDict(day as Record<string, unknown>);
        if (dayUsage) dailyEntries.push(dayUsage);

        if (Array.isArray(day.agents)) {
          for (const agentEntry of day.agents) {
            if (!agentEntry || typeof agentEntry !== "object") continue;
            const agentName = (agentEntry as Record<string, unknown>).agent;
            if (typeof agentName !== "string" || !agentName.trim()) continue;
            const usage = parseUsageDict(agentEntry as Record<string, unknown>);
            if (!usage) continue;

            const existing = Object.prototype.hasOwnProperty.call(
              agentBreakdowns,
              agentName,
            )
              ? agentBreakdowns[agentName]
              : undefined;
            setSafeRecordEntry(
              agentBreakdowns,
              agentName,
              existing ? addUsage(existing, usage) : usage,
            );
          }
        }
      }
    }

    let dailyTotals: UsageTokens | null = null;
    if (json.totals && typeof json.totals === "object") {
      dailyTotals = parseUsageDict(json.totals as Record<string, unknown>);
    }

    if (!dailyTotals && Object.keys(agentBreakdowns).length > 0) {
      dailyTotals = sumUsageList(Object.values(agentBreakdowns));
    } else if (!dailyTotals && dailyEntries.length > 0) {
      dailyTotals = sumUsageList(dailyEntries);
    }

    return { dailyTotals, agentBreakdowns };
  } catch (err) {
    console.error("[usage] Failed to parse unified ccusage output:", err);
    return { dailyTotals: null, agentBreakdowns: {} };
  }
}

/** Parse ccusage JSON response — handles `ccusage claude daily --instances` project arrays. */
export function parseResponse(raw: string): UsageData {
  try {
    const json = JSON.parse(raw);

    // Parse totals (from non-instances response)
    let dailyTotals: UsageTokens | null = null;
    if (json.totals && typeof json.totals === "object") {
      dailyTotals = parseUsageDict(json.totals as Record<string, unknown>);
    }

    // Parse per-project breakdowns (from --instances response)
    const projectBreakdowns: Record<string, UsageTokens> = {};
    if (json.projects && typeof json.projects === "object") {
      for (const [slug, value] of Object.entries(json.projects)) {
        const entries = value as unknown[];
        if (!Array.isArray(entries) || entries.length === 0) continue;

        const validEntries: UsageTokens[] = [];
        for (const entry of entries) {
          if (!entry || typeof entry !== "object") continue;
          const usage = parseUsageDict(entry as Record<string, unknown>);
          if (usage) validEntries.push(usage);
        }

        if (validEntries.length > 0) {
          setSafeRecordEntry(projectBreakdowns, slug, sumUsageList(validEntries));
        }
      }
    }

    // Compute daily totals by summing all project breakdowns (matches Swift logic)
    if (Object.keys(projectBreakdowns).length > 0) {
      dailyTotals = sumUsageList(Object.values(projectBreakdowns));
    }

    const agentBreakdowns: Record<string, UsageTokens> = dailyTotals
      ? { claude: dailyTotals }
      : {};

    return { dailyTotals, agentBreakdowns, projectBreakdowns };
  } catch (err) {
    console.error("[usage] Failed to parse ccusage output:", err);
    return { ...EMPTY_USAGE_DATA };
  }
}

function parseUsageDict(dict: Record<string, unknown>): UsageTokens | null {
  const input = dict.inputTokens;
  const output = dict.outputTokens;
  const cacheRead = dict.cacheReadTokens;
  const cost = dict.totalCost;
  if (
    typeof input !== "number" ||
    typeof output !== "number" ||
    typeof cacheRead !== "number" ||
    typeof cost !== "number"
  ) {
    return null;
  }
  const cacheCreation =
    typeof dict.cacheCreationTokens === "number" ? dict.cacheCreationTokens : 0;
  const totalTokens =
    typeof dict.totalTokens === "number"
      ? dict.totalTokens
      : input + output + cacheCreation + cacheRead;
  return {
    inputTokens: input,
    outputTokens: output,
    cacheCreationTokens: cacheCreation,
    cacheReadTokens: cacheRead,
    totalTokens,
    totalCost: cost,
  };
}

/** Non-blocking: returns cached data immediately, triggers background fetch if stale. */
export async function getUsageData(since?: string): Promise<UsageResponse> {
  ensureStateLoaded();
  const sinceDate = since ?? todayString();

  // Return fresh cache if date matches and within TTL
  if (
    cached &&
    cached.sinceDate === sinceDate &&
    cached.fetchedAt > 0 &&
    Date.now() - cached.fetchedAt < CACHE_TTL_MS
  ) {
    return { ...cached.data, isStale: lastFetchFailed };
  }

  // Trigger background fetch if not already running
  if (!fetchInProgress) {
    fetchInProgress = true;
    const previousSameDate =
      cached && cached.sinceDate === sinceDate ? cached.data : null;
    runCCUsage(sinceDate, previousSameDate)
      .then(({ data, partialFailure }) => {
        if (data.dailyTotals) {
          cached = { data, fetchedAt: Date.now(), sinceDate };
          lastFetchFailed = partialFailure;
          savePersistedState();
        } else {
          // Both ccusage calls returned no data (timeout, non-zero exit, parse error).
          // Don't overwrite a good cache with empty results.
          console.warn("[usage] ccusage returned no data, keeping previous cache");
          lastFetchFailed = true;
        }
      })
      .catch((err) => {
        console.error("[usage] Background fetch failed:", err);
        lastFetchFailed = true;
      })
      .finally(() => {
        fetchInProgress = false;
      });
  }

  // Return stale cache or empty — never block.
  // Mark as stale when: serving data for a different date, restored from a
  // legacy schema awaiting refresh (`fetchedAt === 0`), or last fetch failed.
  if (cached) {
    const dateMismatch = cached.sinceDate !== sinceDate;
    const legacyPendingRefresh = cached.fetchedAt === 0;
    return {
      ...cached.data,
      isStale: dateMismatch || legacyPendingRefresh || lastFetchFailed,
    };
  }
  return { ...EMPTY_USAGE_DATA, isStale: lastFetchFailed };
}

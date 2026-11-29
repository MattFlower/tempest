import { describe, expect, it, spyOn } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SubscriptionProviderId, SubscriptionQuota } from "../../shared/ipc-types";
import type { KeychainClient } from "../keychain";
import {
  MAX_BACKOFF_MS,
  SubscriptionService,
  buildProbeEnv,
  claudeKeychainServiceName,
  fetchAntigravitySubscription,
  fetchClaudeSubscription,
  fetchCodexSubscription,
  formatClaudePlanLabel,
  formatCodexPlanLabel,
  formatDurationWindowLabel,
  parseAntigravityUsageResponse,
  parseClaudeCredentials,
  parseClaudeUsageResponse,
  parseCodexRateLimitsResponse,
  parseNullDelimitedEnv,
  parseRetryAfterMs,
  readClaudeCredentials,
  resolveKeychainEnvVars,
  truncateError,
} from "./subscription-service";

describe("parseClaudeCredentials", () => {
  it("parses nested claudeAiOauth credentials JSON", () => {
    const raw = JSON.stringify({
      claudeAiOauth: {
        accessToken: "sk-ant-oat01-test",
        subscriptionType: "max",
        rateLimitTier: "default_claude_max_20x",
        expiresAt: 1796000000000,
      },
    });
    expect(parseClaudeCredentials(raw)).toEqual({
      accessToken: "sk-ant-oat01-test",
      subscriptionType: "max",
      rateLimitTier: "default_claude_max_20x",
      expiresAt: 1796000000000,
    });
  });

  it("parses flat credentials JSON", () => {
    const raw = JSON.stringify({
      accessToken: "tok-123",
      subscriptionType: "pro",
    });
    expect(parseClaudeCredentials(raw)).toEqual({
      accessToken: "tok-123",
      subscriptionType: "pro",
      rateLimitTier: undefined,
      expiresAt: undefined,
    });
  });

  it("accepts a raw bearer token string", () => {
    expect(parseClaudeCredentials("sk-ant-raw-token\n")).toEqual({
      accessToken: "sk-ant-raw-token",
    });
  });

  it("returns null for empty or invalid JSON", () => {
    expect(parseClaudeCredentials("")).toBeNull();
    expect(parseClaudeCredentials("{bad json")).toBeNull();
    expect(parseClaudeCredentials(JSON.stringify({ claudeAiOauth: {} }))).toBeNull();
  });
});

describe("formatClaudePlanLabel", () => {
  it("formats Max tier multipliers", () => {
    expect(formatClaudePlanLabel("max", "default_claude_max_20x")).toBe("Max 20x");
    expect(formatClaudePlanLabel("max", "default_claude_max_5x")).toBe("Max 5x");
  });

  it("falls back to subscriptionType", () => {
    expect(formatClaudePlanLabel("pro", undefined)).toBe("Pro");
    expect(formatClaudePlanLabel("team", "")).toBe("Team");
    expect(formatClaudePlanLabel(undefined, undefined)).toBeUndefined();
  });
});

describe("parseClaudeUsageResponse", () => {
  it("parses five_hour, seven_day, and per-model weekly limits", () => {
    const res = parseClaudeUsageResponse(
      {
        five_hour: { utilization: 42.6, resets_at: "2026-11-29T20:00:00Z" },
        seven_day: { utilization: 18.2, resets_at: "2026-12-05T00:00:00Z" },
        seven_day_opus: { utilization: 25.0, resets_at: "2026-12-05T00:00:00Z" },
        seven_day_sonnet: null,
        extra_usage: {
          is_enabled: true,
          used_credits: 1250,
          monthly_limit: 5000,
          decimal_places: 2,
          currency: "USD",
        },
      },
      { planLabel: "Pro", fetchedAt: 1000 },
    );

    expect(res.status).toBe("ok");
    expect(res.planLabel).toBe("Pro");
    expect(res.primaryWindowId).toBe("five_hour");
    expect(res.extraNote).toBe("Extra usage: $12.50 / $50.00");
    expect(res.windows).toEqual([
      {
        id: "five_hour",
        label: "5h",
        usedPercent: 43,
        resetsAt: Date.parse("2026-11-29T20:00:00Z"),
      },
      {
        id: "seven_day",
        label: "Weekly",
        usedPercent: 18,
        resetsAt: Date.parse("2026-12-05T00:00:00Z"),
      },
      {
        id: "seven_day_opus",
        label: "Opus · Weekly",
        group: "Models",
        usedPercent: 25,
        resetsAt: Date.parse("2026-12-05T00:00:00Z"),
      },
    ]);
  });

  it("handles Max 20x payload with null five_hour and model-scoped limits array", () => {
    const res = parseClaudeUsageResponse(
      {
        five_hour: null,
        seven_day: {
          utilization: 6.0,
          resets_at: "2026-12-02T01:00:00.112708+00:00",
        },
        seven_day_opus: null,
        seven_day_sonnet: null,
        limits: [
          {
            kind: "weekly_all",
            group: "weekly",
            percent: 6,
            resets_at: "2026-12-02T01:00:00.112708+00:00",
            scope: null,
          },
          {
            kind: "weekly_scoped",
            group: "weekly",
            percent: 9,
            resets_at: "2026-12-02T01:00:00.112875+00:00",
            scope: { model: { id: null, display_name: "Fable" }, surface: null },
          },
        ],
      },
      { planLabel: "Max 20x", fetchedAt: 2000 },
    );

    expect(res.status).toBe("ok");
    // Primary headline comes from account-wide seven_day, not model-scoped Fable
    expect(res.primaryWindowId).toBe("seven_day");
    expect(res.windows).toHaveLength(2);
    expect(res.windows[0]).toMatchObject({ id: "seven_day", label: "Weekly", usedPercent: 6 });
    expect(res.windows[1]).toMatchObject({
      label: "Fable · Weekly",
      group: "Models",
      usedPercent: 9,
    });
  });

  it("returns unavailable when no windows exist", () => {
    const res = parseClaudeUsageResponse({ five_hour: null, seven_day: null });
    expect(res.status).toBe("unavailable");
    expect(res.windows).toEqual([]);
  });
});

describe("Codex formatters and parser", () => {
  it("formats plan types and window durations", () => {
    expect(formatCodexPlanLabel("pro")).toBe("Pro");
    expect(formatCodexPlanLabel("prolite")).toBe("Pro Lite");
    expect(formatCodexPlanLabel("unknown")).toBeUndefined();

    expect(formatDurationWindowLabel(300)).toBe("5h");
    expect(formatDurationWindowLabel(1440)).toBe("Daily");
    expect(formatDurationWindowLabel(10080)).toBe("Weekly");
    expect(formatDurationWindowLabel(2880)).toBe("2d");
    expect(formatDurationWindowLabel(null, "Primary")).toBe("Primary");
  });

  it("parses weekly-only Pro response with reset credits", () => {
    const res = parseCodexRateLimitsResponse(
      {
        id: 3,
        result: {
          rateLimits: {
            limitId: "codex",
            primary: { usedPercent: 12, windowDurationMins: 10080, resetsAt: 1796211952 },
            secondary: null,
            credits: { hasCredits: false, unlimited: false, balance: "0" },
            planType: "pro",
          },
          rateLimitsByLimitId: {
            codex: {
              limitId: "codex",
              primary: { usedPercent: 12, windowDurationMins: 10080, resetsAt: 1796211952 },
              secondary: null,
              planType: "pro",
            },
          },
          rateLimitResetCredits: { availableCount: 4 },
        },
      },
      { id: 2, result: { account: { type: "chatgpt", planType: "pro" }, requiresOpenaiAuth: true } },
      5000,
    );

    expect(res.status).toBe("ok");
    expect(res.planLabel).toBe("Pro");
    expect(res.primaryWindowId).toBe("codex_primary");
    expect(res.extraNote).toBe("4 reset credits available");
    expect(res.windows).toEqual([
      {
        id: "codex_primary",
        label: "Weekly",
        group: undefined,
        usedPercent: 12,
        resetsAt: 1796211952 * 1000,
      },
    ]);
  });

  it("orders shorter window first and includes extra buckets from rateLimitsByLimitId", () => {
    const res = parseCodexRateLimitsResponse({
      result: {
        rateLimits: {
          limitId: "codex",
          primary: { usedPercent: 30, windowDurationMins: 10080, resetsAt: 1796211952 },
          secondary: { usedPercent: 65, windowDurationMins: 300, resetsAt: 1796000000 },
          planType: "plus",
        },
        rateLimitsByLimitId: {
          codex: {
            limitId: "codex",
            primary: { usedPercent: 30, windowDurationMins: 10080, resetsAt: 1796211952 },
            secondary: { usedPercent: 65, windowDurationMins: 300, resetsAt: 1796000000 },
          },
          codex_spark: {
            limitId: "codex_spark",
            limitName: "Spark",
            primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: 1796000000 },
          },
        },
      },
    });

    expect(res.status).toBe("ok");
    expect(res.primaryWindowId).toBe("codex_secondary");
    expect(res.windows.map((w) => [w.label, w.group, w.usedPercent])).toEqual([
      ["5h", undefined, 65],
      ["Weekly", undefined, 30],
      ["5h", "Spark", 10],
    ]);
  });

  it("reports unavailable for API-key accounts or signed-out users", () => {
    const apiKeyRes = parseCodexRateLimitsResponse(
      { error: { code: -32000, message: "not available" } },
      { result: { account: { type: "apiKey" }, requiresOpenaiAuth: false } },
    );
    expect(apiKeyRes.status).toBe("unavailable");

    const signedOutRes = parseCodexRateLimitsResponse(
      { error: { code: -32000, message: "unauthorized" } },
      { result: { account: null, requiresOpenaiAuth: true } },
    );
    expect(signedOutRes.status).toBe("unavailable");
  });
});

describe("parseAntigravityUsageResponse", () => {
  it("converts remaining_fraction to usedPercent, sorts 5h before weekly, and ignores epoch-0 resets", () => {
    const raw = JSON.stringify({
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                {
                  id: "gemini-weekly",
                  name: "Weekly Limit Remaining",
                  window: "weekly",
                  remaining_fraction: 0.93504488,
                  reset_time: "2026-12-05T19:20:31Z",
                },
                {
                  id: "gemini-5h",
                  name: "Five Hour Limit Remaining",
                  window: "5h",
                  remaining_fraction: 0.99687928,
                  reset_time: "2026-11-29T20:10:25Z",
                },
              ],
            },
            {
              name: "Claude and GPT models",
              buckets: [
                {
                  id: "3p-weekly",
                  name: "Weekly Limit Remaining",
                  window: "weekly",
                  remaining_fraction: 1,
                  reset_time: "1970-01-01T00:00:00Z",
                },
                {
                  id: "3p-5h",
                  name: "Five Hour Limit Remaining",
                  window: "5h",
                  remaining_fraction: 1,
                  reset_time: "1970-01-01T00:00:00Z",
                },
              ],
            },
          ],
        },
      },
    });

    const res = parseAntigravityUsageResponse(raw, 9000);
    expect(res.status).toBe("ok");
    expect(res.primaryWindowId).toBe("gemini-weekly");
    expect(res.windows).toEqual([
      {
        id: "gemini-5h",
        label: "5h",
        group: "Gemini Models",
        usedPercent: 0,
        resetsAt: Date.parse("2026-11-29T20:10:25Z"),
      },
      {
        id: "gemini-weekly",
        label: "Weekly",
        group: "Gemini Models",
        usedPercent: 6,
        resetsAt: Date.parse("2026-12-05T19:20:31Z"),
      },
      {
        id: "3p-5h",
        label: "5h",
        group: "Claude and GPT models",
        usedPercent: 0,
        resetsAt: null,
      },
      {
        id: "3p-weekly",
        label: "Weekly",
        group: "Claude and GPT models",
        usedPercent: 0,
        resetsAt: null,
      },
    ]);
  });

  it("handles leading non-JSON warning lines", () => {
    const raw =
      "WARNING: something\n" +
      JSON.stringify({
        status: "SUCCESS",
        command: {
          data: {
            groups: [
              {
                name: "Gemini Models",
                buckets: [{ id: "g-5h", window: "5h", remaining_fraction: 0.4, reset_time: "" }],
              },
            ],
          },
        },
      });
    const res = parseAntigravityUsageResponse(raw);
    expect(res.status).toBe("ok");
    expect(res.windows[0]?.usedPercent).toBe(60);
  });

  it("returns error for non-SUCCESS status or invalid JSON", () => {
    expect(parseAntigravityUsageResponse("not json").status).toBe("error");
    expect(
      parseAntigravityUsageResponse(JSON.stringify({ status: "ERROR", error: "boom" })).status,
    ).toBe("error");
  });
});

describe("SubscriptionService", () => {
  function okQuota(provider: SubscriptionProviderId, usedPercent: number, fetchedAt: number): SubscriptionQuota {
    return {
      provider,
      displayName: provider === "antigravity" ? "Antigravity" : provider[0]!.toUpperCase() + provider.slice(1),
      shortName: provider === "antigravity" ? "Agy" : provider[0]!.toUpperCase() + provider.slice(1),
      status: "ok",
      windows: [{ id: "w", label: "Weekly", usedPercent, resetsAt: null }],
      primaryWindowId: "w",
      fetchedAt,
      isStale: false,
    };
  }

  it("returns immediately on normal read and awaits probes on forceRefresh", async () => {
    let clock = 1_000_000;
    let calls = 0;

    const service = new SubscriptionService({
      cacheFile: null,
      cacheTtlMs: 60_000,
      now: () => clock,
      probe: async (provider) => {
        calls += 1;
        await Bun.sleep(5);
        return { quota: okQuota(provider, 25, clock) };
      },
    });

    const initial = await service.getSubscriptionUsage();
    expect(initial.isRefreshing).toBe(true);
    expect(initial.providers.every((p) => p.status === "loading")).toBe(true);

    // Wait for background probes to finish
    await Bun.sleep(25);
    const cached = await service.getSubscriptionUsage();
    expect(cached.isRefreshing).toBe(false);
    expect(cached.providers.every((p) => p.status === "ok" && p.windows[0]?.usedPercent === 25)).toBe(true);
    expect(calls).toBe(3);

    // Force refresh awaits updated results
    clock += 10_000;
    const forced = await service.getSubscriptionUsage({ forceRefresh: true });
    expect(forced.isRefreshing).toBe(false);
    expect(calls).toBe(6);
  });

  it("keeps last known good data marked stale on transient error and respects backoff", async () => {
    let clock = 1_000_000;
    let shouldFail = false;
    let claudeCalls = 0;

    const service = new SubscriptionService({
      cacheFile: null,
      cacheTtlMs: 1_000,
      now: () => clock,
      probe: async (provider) => {
        if (provider === "claude") {
          claudeCalls += 1;
          if (shouldFail) {
            return {
              backoffMs: 60_000,
              quota: {
                provider: "claude",
                displayName: "Claude",
                shortName: "Claude",
                status: "error",
                windows: [],
                error: "Rate limited",
                fetchedAt: null,
                isStale: false,
              },
            };
          }
        }
        return { quota: okQuota(provider, 40, clock) };
      },
    });

    const first = await service.getSubscriptionUsage({ forceRefresh: true });
    expect(first.providers[0]?.windows[0]?.usedPercent).toBe(40);
    expect(claudeCalls).toBe(1);

    // Next refresh fails with 429 backoff -> preserves 40% as stale
    shouldFail = true;
    clock += 5_000;
    const afterFail = await service.getSubscriptionUsage({ forceRefresh: true });
    expect(afterFail.providers[0]?.status).toBe("ok");
    expect(afterFail.providers[0]?.isStale).toBe(true);
    expect(afterFail.providers[0]?.error).toBe("Rate limited — retrying in 1m");
    expect(afterFail.providers[0]?.windows[0]?.usedPercent).toBe(40);
    expect(claudeCalls).toBe(2);

    // Automatic poll during backoff skips Claude
    clock += 5_000;
    await service.getSubscriptionUsage();
    await Bun.sleep(10);
    expect(claudeCalls).toBe(2);

    // Manual forceRefresh during backoff ALSO skips Claude (never bypasses Retry-After)
    clock += 5_000;
    await service.getSubscriptionUsage({ forceRefresh: true });
    expect(claudeCalls).toBe(2);

    // Once backoff expires, refresh resumes
    shouldFail = false;
    clock += 60_000;
    const recovered = await service.getSubscriptionUsage({ forceRefresh: true });
    expect(claudeCalls).toBe(3);
    expect(recovered.providers[0]?.isStale).toBe(false);
    expect(recovered.providers[0]?.error).toBeUndefined();
  });

  it("persists and restores active backoff deadlines across restarts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tempest-sub-backoff-"));
    const cacheFile = join(dir, "subscription-usage.json");
    let clock = 3_000_000;

    try {
      const writer = new SubscriptionService({
        cacheFile,
        cacheTtlMs: 60_000,
        now: () => clock,
        probe: async (provider) => {
          if (provider === "claude") {
            return {
              backoffMs: 600_000,
              quota: {
                provider: "claude",
                displayName: "Claude",
                shortName: "Claude",
                status: "error",
                windows: [],
                error: "Rate limited",
                fetchedAt: null,
                isStale: false,
              },
            };
          }
          return { quota: okQuota(provider, 15, clock) };
        },
      });
      await writer.getSubscriptionUsage({ forceRefresh: true });

      // Simulate restart 2 minutes later (still within 10m backoff)
      clock += 120_000;
      let claudeCallsAfterRestart = 0;
      let codexCallsAfterRestart = 0;
      const reader = new SubscriptionService({
        cacheFile,
        cacheTtlMs: 60_000,
        now: () => clock,
        probe: async (provider) => {
          if (provider === "claude") claudeCallsAfterRestart += 1;
          if (provider === "codex") codexCallsAfterRestart += 1;
          return { quota: okQuota(provider, 20, clock) };
        },
      });

      const afterRestart = await reader.getSubscriptionUsage({ forceRefresh: true });
      // Claude must stay backed off (not stuck in loading, and not re-queried)
      expect(claudeCallsAfterRestart).toBe(0);
      expect(codexCallsAfterRestart).toBe(1);
      expect(afterRestart.providers[0]?.status).toBe("error");
      expect(afterRestart.providers[0]?.error).toBe("Rate limited — retrying in 8m");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("anchors TTL to probe start so slow probes still refresh on the 5-minute tick", async () => {
    let clock = 5_000_000;
    let calls = 0;

    const service = new SubscriptionService({
      cacheFile: null,
      cacheTtlMs: 300_000,
      now: () => clock,
      probe: async (provider) => {
        calls += 1;
        await Bun.sleep(5);
        // Simulate a probe taking 10 seconds to finish
        clock += 10_000;
        return { quota: okQuota(provider, 30, clock) };
      },
    });

    await service.getSubscriptionUsage({ forceRefresh: true });
    expect(calls).toBe(3);

    // 5 minutes after the initial probes STARTED (only 4m30s after all 3 finished)
    clock = 5_000_000 + 300_000;
    const next = await service.getSubscriptionUsage();
    expect(next.isRefreshing).toBe(true);
    await Bun.sleep(20);
    expect(calls).toBe(6);
  });

  it("pauses background auto-refresh on Keychain denial/timeout but allows manual retry", async () => {
    let clock = 1_000_000;
    let claudeCalls = 0;
    let blocked = true;

    const service = new SubscriptionService({
      cacheFile: null,
      cacheTtlMs: 1_000,
      now: () => clock,
      probe: async (provider) => {
        if (provider === "claude") {
          claudeCalls += 1;
          if (blocked) {
            return {
              pauseAutoRefresh: true,
              quota: {
                provider: "claude",
                displayName: "Claude",
                shortName: "Claude",
                status: "error",
                windows: [],
                error: "Keychain denied",
                fetchedAt: null,
                isStale: false,
              },
            };
          }
        }
        return { quota: okQuota(provider, 12, clock) };
      },
    });

    await service.getSubscriptionUsage({ forceRefresh: true });
    expect(claudeCalls).toBe(1);

    // Background poll past TTL does NOT re-trigger Keychain prompt
    clock += 10_000;
    await service.getSubscriptionUsage();
    await Bun.sleep(10);
    expect(claudeCalls).toBe(1);

    // Manual Refresh DOES retry and clears pauseAutoRefresh on success
    blocked = false;
    clock += 10_000;
    const retried = await service.getSubscriptionUsage({ forceRefresh: true });
    expect(claudeCalls).toBe(2);
    expect(retried.providers[0]?.status).toBe("ok");
  });

  it("persists and restores good snapshots across restarts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tempest-sub-test-"));
    const cacheFile = join(dir, "subscription-usage.json");
    const clock = 2_000_000;

    try {
      const writer = new SubscriptionService({
        cacheFile,
        cacheTtlMs: 300_000,
        now: () => clock,
        probe: async (provider) => ({ quota: okQuota(provider, 77, clock) }),
      });
      await writer.getSubscriptionUsage({ forceRefresh: true });

      let readerProbeCalls = 0;
      const reader = new SubscriptionService({
        cacheFile,
        cacheTtlMs: 300_000,
        now: () => clock + 1_000,
        probe: async (provider) => {
          readerProbeCalls += 1;
          return { quota: okQuota(provider, 10, clock + 1_000) };
        },
      });
      const restored = await reader.getSubscriptionUsage();
      expect(readerProbeCalls).toBe(0);
      expect(restored.providers.map((p) => p.windows[0]?.usedPercent)).toEqual([77, 77, 77]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("environment & Keychain helpers", () => {
  it("parses null-delimited env output including sentinel markers, multiline, and '=' values", () => {
    const noisy =
      "MOTD banner\n__TEMPEST_ENV_START__\0FOO=bar=baz\0MULTI=line1\nline2\0EMPTY=\0INVALID\0__TEMPEST_ENV_END__\0trailing";
    const parsed = parseNullDelimitedEnv(noisy);
    expect(parsed).toEqual({
      FOO: "bar=baz",
      MULTI: "line1\nline2",
      EMPTY: "",
    });
  });

  it("computes Claude Keychain service names for default and custom CLAUDE_CONFIG_DIR", () => {
    expect(claudeKeychainServiceName(undefined)).toBe("Claude Code-credentials");
    expect(claudeKeychainServiceName("")).toBe("Claude Code-credentials");
    const custom = claudeKeychainServiceName("/tmp/custom-claude-config");
    expect(custom).toMatch(/^Claude Code-credentials-[0-9a-f]{8}$/);
  });

  it("parses Retry-After headers (seconds and HTTP dates) and truncates long errors", () => {
    const now = Date.parse("2026-11-29T12:00:00Z");
    expect(parseRetryAfterMs("120", now)).toBe(120_000);
    expect(parseRetryAfterMs("Sun, 29 Nov 2026 12:05:00 GMT", now)).toBe(300_000);
    expect(parseRetryAfterMs("Sun, 29 Nov 2026 11:00:00 GMT", now)).toBeNull();
    expect(parseRetryAfterMs("invalid", now)).toBeNull();
    expect(parseRetryAfterMs(null, now)).toBeNull();

    expect(truncateError("short   error\nline", 50)).toBe("short error line");
    expect(truncateError("a".repeat(30), 10)).toBe("aaaaaaaaa…");
  });

  it("resolves configured Keychain env vars and skips missing/error entries", async () => {
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const mockKeychain: KeychainClient = {
        async setSecret() {},
        async deleteSecret() {},
        async getSecret(name: string) {
          if (name === "CODEX_HOME") return "/custom/codex";
          if (name === "BROKEN_VAR") throw new Error("keychain locked");
          return null;
        },
      };

      const resolved = await resolveKeychainEnvVars(
        "codex",
        ["CODEX_HOME", "MISSING_VAR", "BROKEN_VAR"],
        mockKeychain,
      );
      expect(resolved).toEqual({ CODEX_HOME: "/custom/codex" });
      expect(warnSpy).toHaveBeenCalledTimes(2);

      const env = buildProbeEnv(resolved, { CODEX_HOME: "/old", OTHER: "1" });
      expect(env.CODEX_HOME).toBe("/custom/codex");
      expect(env.OTHER).toBe("1");
    } finally {
      warnSpy.mockRestore();
    }
  });
});

describe("readClaudeCredentials & fetchClaudeSubscription", () => {
  it("prefers CLAUDE_CODE_OAUTH_TOKEN env var without invoking Keychain", async () => {
    let keychainCalled = false;
    const res = await readClaudeCredentials({
      env: { CLAUDE_CODE_OAUTH_TOKEN: "env-token" },
      readKeychain: async () => {
        keychainCalled = true;
        return { stdout: "", exitCode: 44, timedOut: false };
      },
    });
    expect(keychainCalled).toBe(false);
    expect(res).toEqual({
      credentials: { accessToken: "env-token" },
      source: "env",
    });
  });

  it("checks unexpired credentials file before invoking Keychain", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tempest-claude-creds-"));
    const credFile = join(dir, ".credentials.json");
    writeFileSync(
      credFile,
      JSON.stringify({
        claudeAiOauth: {
          accessToken: "file-token",
          subscriptionType: "pro",
          expiresAt: 2_000_000,
        },
      }),
    );

    try {
      let keychainCalled = false;
      const res = await readClaudeCredentials({
        env: {},
        credentialsFilePath: credFile,
        now: () => 1_000_000,
        readKeychain: async () => {
          keychainCalled = true;
          return { stdout: "", exitCode: 44, timedOut: false };
        },
      });
      expect(keychainCalled).toBe(false);
      expect(res.source).toBe("file");
      expect(res.credentials?.accessToken).toBe("file-token");

      // Once expired, falls through to Keychain
      const expiredRes = await readClaudeCredentials({
        env: {},
        credentialsFilePath: credFile,
        now: () => 3_000_000,
        readKeychain: async () => {
          keychainCalled = true;
          return {
            stdout: JSON.stringify({ claudeAiOauth: { accessToken: "kc-token" } }),
            exitCode: 0,
            timedOut: false,
          };
        },
      });
      expect(keychainCalled).toBe(true);
      expect(expiredRes.source).toBe("keychain");
      expect(expiredRes.credentials?.accessToken).toBe("kc-token");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports keychainBlocked for exit codes 36, 51, 128, or timeout and pauses auto-refresh", async () => {
    for (const exitCode of [36, 51, 128]) {
      const res = await readClaudeCredentials({
        env: {},
        credentialsFilePath: "/nonexistent/.credentials.json",
        readKeychain: async () => ({ stdout: "", exitCode, timedOut: false }),
      });
      expect(res).toEqual({ credentials: null, keychainBlocked: true });
    }

    const timedOut = await readClaudeCredentials({
      env: {},
      credentialsFilePath: "/nonexistent/.credentials.json",
      readKeychain: async () => ({ stdout: "", exitCode: -1, timedOut: true }),
    });
    expect(timedOut).toEqual({ credentials: null, keychainBlocked: true });

    const outcome = await fetchClaudeSubscription({
      readCredentials: async () => ({ credentials: null, keychainBlocked: true }),
    });
    expect(outcome.pauseAutoRefresh).toBe(true);
    expect(outcome.quota.status).toBe("error");
    expect(outcome.quota.error).toContain("Keychain");
  });

  it("identifies honestly as Tempest and caps HTTP 429 Retry-After backoff at 1 hour", async () => {
    let seenUserAgent: string | undefined;
    const outcome = await fetchClaudeSubscription({
      readCredentials: async () => ({
        credentials: { accessToken: "tok", subscriptionType: "pro" },
        source: "keychain",
      }),
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
        seenUserAgent = (init?.headers as Record<string, string>)?.["User-Agent"];
        return new Response("Too Many Requests", {
          status: 429,
          headers: { "retry-after": "86400" }, // 24 hours -> should be capped at 1 hour
        });
      }) as typeof fetch,
    });

    expect(seenUserAgent).toBe("Tempest");
    expect(outcome.quota.status).toBe("error");
    expect(outcome.backoffMs).toBe(MAX_BACKOFF_MS);
  });

  it("falls through from rejected CLAUDE_CODE_OAUTH_TOKEN env var to Keychain", async () => {
    const seenAuth: string[] = [];
    const outcome = await fetchClaudeSubscription({
      readCredentials: async (opts) => {
        if (opts?.skipEnv) {
          return {
            credentials: { accessToken: "kc-token", subscriptionType: "max" },
            source: "keychain",
          };
        }
        return {
          credentials: { accessToken: "setup-env-token" },
          source: "env",
        };
      },
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
        const auth = (init?.headers as Record<string, string>)?.Authorization ?? "";
        seenAuth.push(auth);
        if (auth === "Bearer setup-env-token") {
          return new Response("Forbidden", { status: 403 });
        }
        return new Response(
          JSON.stringify({
            seven_day: { utilization: 11, resets_at: "2026-12-05T00:00:00Z" },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }) as typeof fetch,
    });

    expect(seenAuth).toEqual(["Bearer setup-env-token", "Bearer kc-token"]);
    expect(outcome.quota.status).toBe("ok");
    expect(outcome.quota.windows[0]?.usedPercent).toBe(11);
  });

  it("falls back to Keychain once when a file-based token receives HTTP 401", async () => {
    const seenAuth: string[] = [];
    const outcome = await fetchClaudeSubscription({
      readCredentials: async (opts) => {
        if (opts?.skipFile) {
          return {
            credentials: { accessToken: "fresh-kc-token", subscriptionType: "max" },
            source: "keychain",
          };
        }
        return {
          credentials: { accessToken: "stale-file-token", subscriptionType: "max" },
          source: "file",
        };
      },
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
        const auth = (init?.headers as Record<string, string>)?.Authorization ?? "";
        seenAuth.push(auth);
        if (auth === "Bearer stale-file-token") {
          return new Response("Unauthorized", { status: 401 });
        }
        return new Response(
          JSON.stringify({
            seven_day: { utilization: 22, resets_at: "2026-12-05T00:00:00Z" },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }) as typeof fetch,
    });

    expect(seenAuth).toEqual(["Bearer stale-file-token", "Bearer fresh-kc-token"]);
    expect(outcome.quota.status).toBe("ok");
    expect(outcome.quota.windows[0]?.usedPercent).toBe(22);
  });
});

describe("subprocess probes (Codex & Antigravity)", () => {
  it("runs Codex JSON-RPC protocol and injects configured Keychain env vars", async () => {
    const fakeServer = `
      const dec = new TextDecoder();
      let buf = "";
      for await (const chunk of Bun.stdin.stream()) {
        buf += dec.decode(chunk);
        let idx;
        while ((idx = buf.indexOf("\\n")) >= 0) {
          const line = buf.slice(0, idx);
          buf = buf.slice(idx + 1);
          const msg = JSON.parse(line);
          if (msg.id === 2) {
            console.log(JSON.stringify({ id: 2, result: { account: { type: "chatgpt", planType: "pro" } } }));
          } else if (msg.id === 3) {
            const pct = process.env.CODEX_TEST_ENV === "from-keychain" ? 33 : 99;
            console.log(JSON.stringify({
              id: 3,
              result: {
                rateLimits: {
                  limitId: "codex",
                  planType: "pro",
                  primary: { usedPercent: pct, windowDurationMins: 10080, resetsAt: 1796211952 },
                },
              },
            }));
            process.exit(0);
          }
        }
      }
    `;

    const mockKeychain: KeychainClient = {
      async setSecret() {},
      async deleteSecret() {},
      async getSecret(name: string) {
        return name === "CODEX_TEST_ENV" ? "from-keychain" : null;
      },
    };

    const res = await fetchCodexSubscription(undefined, {
      cmd: [process.execPath, "-e", fakeServer],
      envVarNames: ["CODEX_TEST_ENV"],
      keychain: mockKeychain,
      timeoutMs: 5_000,
    });
    expect(res.quota.status).toBe("ok");
    expect(res.quota.planLabel).toBe("Pro");
    expect(res.quota.windows[0]?.usedPercent).toBe(33);
  });

  it("times out cleanly when Codex subprocess hangs", async () => {
    const res = await fetchCodexSubscription(undefined, {
      cmd: [process.execPath, "-e", "await Bun.sleep(10_000);"],
      timeoutMs: 120,
    });
    expect(res.quota.status).toBe("error");
    expect(res.quota.error).toBe("Codex quota query timed out");
  });

  it("runs Antigravity subprocess with Keychain env vars and handles timeouts", async () => {
    const fakeAgy = `
      const rem = process.env.AGY_TEST_ENV === "secret-val" ? 0.85 : 0.1;
      console.log(JSON.stringify({
        status: "SUCCESS",
        command: {
          name: "usage",
          data: {
            groups: [{
              name: "Gemini Models",
              buckets: [{ id: "gemini-5h", window: "5h", remaining_fraction: rem, reset_time: "2026-12-01T00:00:00Z" }],
            }],
          },
        },
      }));
    `;

    const mockKeychain: KeychainClient = {
      async setSecret() {},
      async deleteSecret() {},
      async getSecret(name: string) {
        return name === "AGY_TEST_ENV" ? "secret-val" : null;
      },
    };

    const okRes = await fetchAntigravitySubscription(undefined, {
      cmd: [process.execPath, "-e", fakeAgy],
      envVarNames: ["AGY_TEST_ENV"],
      keychain: mockKeychain,
      timeoutMs: 5_000,
    });
    expect(okRes.quota.status).toBe("ok");
    expect(okRes.quota.windows[0]?.usedPercent).toBe(15);

    const timedOutRes = await fetchAntigravitySubscription(undefined, {
      cmd: [process.execPath, "-e", "await Bun.sleep(10_000);"],
      timeoutMs: 120,
    });
    expect(timedOutRes.quota.status).toBe("error");
    expect(timedOutRes.quota.error).toBe("Antigravity usage query timed out");

    // Process that traps SIGTERM still resolves immediately on hard deadline (SIGKILL escalation)
    const sigtermIgnoringStart = Date.now();
    const stubbornRes = await fetchAntigravitySubscription(undefined, {
      cmd: [
        process.execPath,
        "-e",
        'process.on("SIGTERM", () => {}); await Bun.sleep(10_000);',
      ],
      timeoutMs: 120,
    });
    expect(stubbornRes.quota.status).toBe("error");
    expect(stubbornRes.quota.error).toBe("Antigravity usage query timed out");
    expect(Date.now() - sigtermIgnoringStart).toBeLessThan(1_500);
  });

  it("distinguishes Antigravity auth errors from unrelated failures containing 'login'", async () => {
    const authFail = await fetchAntigravitySubscription(undefined, {
      cmd: [process.execPath, "-e", 'console.error("Not authenticated: please sign in"); process.exit(1);'],
      timeoutMs: 5_000,
    });
    expect(authFail.quota.status).toBe("unavailable");
    expect(authFail.quota.error).toBe("Not signed in to Antigravity");

    const unrelatedFail = await fetchAntigravitySubscription(undefined, {
      cmd: [process.execPath, "-e", 'console.error("Failed reading /tmp/login-cache.db"); process.exit(2);'],
      timeoutMs: 5_000,
    });
    expect(unrelatedFail.quota.status).toBe("error");
    expect(unrelatedFail.quota.error).toBe("agy exited with code 2");
  });

  it("handles partial Codex JSON-RPC responses and deduplicates Antigravity bucket IDs", () => {
    const partialCodex = parseCodexRateLimitsResponse(
      {
        id: 3,
        result: {
          rateLimits: {
            limitId: "codex",
            primary: { usedPercent: 19, windowDurationMins: 300, resetsAt: 1796211952 },
          },
        },
      },
      undefined,
      1000,
    );
    expect(partialCodex.status).toBe("ok");
    expect(partialCodex.windows[0]?.usedPercent).toBe(19);

    const dupAgy = parseAntigravityUsageResponse(
      JSON.stringify({
        status: "SUCCESS",
        command: {
          data: {
            groups: [
              {
                name: "Group A",
                buckets: [
                  { id: "dup", window: "5h", remaining_fraction: 0.9, reset_time: "" },
                  { id: "dup", window: "weekly", remaining_fraction: 0.5, reset_time: "" },
                ],
              },
            ],
          },
        },
      }),
    );
    expect(dupAgy.status).toBe("ok");
    expect(dupAgy.windows.map((w) => w.id)).toEqual(["dup", "dup-2"]);
  });

  it("enforces hard probe deadline on never-resolving probes, expires stale lastGood, and rejects corrupted cache", async () => {
    let clock = 10_000_000;
    const hungService = new SubscriptionService({
      cacheFile: null,
      probeDeadlineMs: 80,
      manualProbeDeadlineMs: 80,
      now: () => clock,
      probe: async () => new Promise(() => {}),
    });

    const res = await hungService.getSubscriptionUsage({ forceRefresh: true });
    expect(res.isRefreshing).toBe(false);
    expect(res.providers.every((p) => p.status === "error" && p.error?.includes("timed out"))).toBe(
      true,
    );

    // Expire lastGood once all windows have reset
    let shouldFail = false;
    const expireService = new SubscriptionService({
      cacheFile: null,
      cacheTtlMs: 1_000,
      now: () => clock,
      probe: async (provider) => {
        if (shouldFail) {
          return {
            quota: {
              provider,
              displayName: provider,
              shortName: provider,
              status: "error",
              windows: [],
              error: "Token expired",
              fetchedAt: null,
              isStale: false,
            },
          };
        }
        return {
          quota: {
            provider,
            displayName: provider,
            shortName: provider,
            status: "ok",
            windows: [{ id: "w", label: "5h", usedPercent: 80, resetsAt: clock + 60_000 }],
            primaryWindowId: "w",
            fetchedAt: clock,
            isStale: false,
          },
        };
      },
    });
    await expireService.getSubscriptionUsage({ forceRefresh: true });
    shouldFail = true;
    clock += 120_000; // past window resetsAt
    const afterReset = await expireService.getSubscriptionUsage({ forceRefresh: true });
    expect(afterReset.providers[0]?.status).toBe("error");
    expect(afterReset.providers[0]?.windows).toEqual([]);

    // Corrupted cache entries are ignored and far-future backoffs are clamped
    const dir = mkdtempSync(join(tmpdir(), "tempest-sub-corrupt-"));
    const cacheFile = join(dir, "subscription-usage.json");
    try {
      writeFileSync(
        cacheFile,
        JSON.stringify({
          providers: {
            claude: {
              provider: "claude",
              status: "ok",
              windows: [{ id: "bad", label: "5h", usedPercent: "NaN", resetsAt: null }],
              fetchedAt: clock,
            },
          },
          backoffUntil: {
            claude: clock + 10 * MAX_BACKOFF_MS,
          },
        }),
      );
      const restoredService = new SubscriptionService({
        cacheFile,
        now: () => clock,
        probe: async () => new Promise(() => {}),
      });
      const restored = await restoredService.getSubscriptionUsage();
      expect(restored.providers[0]?.status).toBe("error");
      expect(restored.providers[0]?.error).toBe("Rate limited — retrying in 60m");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

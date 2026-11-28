import { describe, it, expect } from "bun:test";
import {
  parseResponse,
  parseUnifiedResponse,
  mergeUsageResults,
  normalizePersistedCache,
  todayString,
  projectSlug,
  formatTokens,
  type UsageData,
} from "./usage-service";
import type { UsageTokens } from "../../shared/ipc-types";

function sampleTokens(overrides: Partial<UsageTokens> = {}): UsageTokens {
  return {
    inputTokens: 100,
    outputTokens: 50,
    cacheCreationTokens: 25,
    cacheReadTokens: 200,
    totalTokens: 375,
    totalCost: 1.25,
    ...overrides,
  };
}

describe("parseResponse", () => {
  it("parses per-project breakdowns including cacheCreationTokens and totalTokens", () => {
    const input = JSON.stringify({
      projects: {
        "-Users-me-code-project-a": [
          {
            inputTokens: 100,
            outputTokens: 50,
            cacheCreationTokens: 25,
            cacheReadTokens: 10,
            totalTokens: 185,
            totalCost: 0.5,
          },
        ],
        "-Users-me-code-project-b": [
          {
            inputTokens: 300,
            outputTokens: 150,
            cacheCreationTokens: 75,
            cacheReadTokens: 30,
            totalTokens: 555,
            totalCost: 1.5,
          },
        ],
      },
    });

    const result = parseResponse(input);
    expect(result.projectBreakdowns["-Users-me-code-project-a"]).toEqual({
      inputTokens: 100,
      outputTokens: 50,
      cacheCreationTokens: 25,
      cacheReadTokens: 10,
      totalTokens: 185,
      totalCost: 0.5,
    });
    expect(result.projectBreakdowns["-Users-me-code-project-b"]).toEqual({
      inputTokens: 300,
      outputTokens: 150,
      cacheCreationTokens: 75,
      cacheReadTokens: 30,
      totalTokens: 555,
      totalCost: 1.5,
    });
    expect(result.dailyTotals).toEqual({
      inputTokens: 400,
      outputTokens: 200,
      cacheCreationTokens: 100,
      cacheReadTokens: 40,
      totalTokens: 740,
      totalCost: 2.0,
    });
    expect(result.agentBreakdowns).toEqual({
      claude: result.dailyTotals!,
    });
  });

  it("defaults omitted cacheCreationTokens to 0 and computes totalTokens when missing", () => {
    const input = JSON.stringify({
      projects: {
        "project-a": [
          { inputTokens: 100, outputTokens: 50, cacheReadTokens: 10, totalCost: 0.5 },
        ],
        "project-b": [
          { inputTokens: 300, outputTokens: 150, cacheReadTokens: 30, totalCost: 1.5 },
        ],
      },
    });

    const result = parseResponse(input);
    expect(result.dailyTotals).toEqual({
      inputTokens: 400,
      outputTokens: 200,
      cacheCreationTokens: 0,
      cacheReadTokens: 40,
      totalTokens: 640,
      totalCost: 2.0,
    });
  });

  it("sums all entries per project for multi-day ranges", () => {
    const input = JSON.stringify({
      projects: {
        "project-a": [
          {
            inputTokens: 100,
            outputTokens: 50,
            cacheCreationTokens: 20,
            cacheReadTokens: 10,
            totalTokens: 180,
            totalCost: 0.5,
          },
          {
            inputTokens: 900,
            outputTokens: 150,
            cacheCreationTokens: 80,
            cacheReadTokens: 90,
            totalTokens: 1220,
            totalCost: 1.5,
          },
        ],
      },
    });

    const result = parseResponse(input);
    expect(result.projectBreakdowns["project-a"]).toEqual({
      inputTokens: 1000,
      outputTokens: 200,
      cacheCreationTokens: 100,
      cacheReadTokens: 100,
      totalTokens: 1400,
      totalCost: 2.0,
    });
    expect(result.dailyTotals).toEqual({
      inputTokens: 1000,
      outputTokens: 200,
      cacheCreationTokens: 100,
      cacheReadTokens: 100,
      totalTokens: 1400,
      totalCost: 2.0,
    });
  });

  it("falls back to totals when no projects", () => {
    const input = JSON.stringify({
      totals: {
        inputTokens: 500,
        outputTokens: 250,
        cacheCreationTokens: 100,
        cacheReadTokens: 50,
        totalTokens: 900,
        totalCost: 3.0,
      },
    });

    const result = parseResponse(input);
    expect(result.dailyTotals).toEqual({
      inputTokens: 500,
      outputTokens: 250,
      cacheCreationTokens: 100,
      cacheReadTokens: 50,
      totalTokens: 900,
      totalCost: 3.0,
    });
    expect(Object.keys(result.projectBreakdowns)).toHaveLength(0);
  });

  it("falls back to totals when projects is empty", () => {
    const input = JSON.stringify({
      projects: {},
      totals: { inputTokens: 500, outputTokens: 250, cacheReadTokens: 50, totalCost: 3.0 },
    });

    const result = parseResponse(input);
    expect(result.dailyTotals).toEqual({
      inputTokens: 500,
      outputTokens: 250,
      cacheCreationTokens: 0,
      cacheReadTokens: 50,
      totalTokens: 800,
      totalCost: 3.0,
    });
  });

  it("returns null dailyTotals for invalid JSON", () => {
    const result = parseResponse("not valid json");
    expect(result.dailyTotals).toBeNull();
    expect(result.agentBreakdowns).toEqual({});
    expect(result.projectBreakdowns).toEqual({});
  });

  it("returns null dailyTotals for empty string", () => {
    const result = parseResponse("");
    expect(result.dailyTotals).toBeNull();
    expect(result.agentBreakdowns).toEqual({});
  });

  it("skips invalid project entries and keeps valid ones", () => {
    const input = JSON.stringify({
      projects: {
        "project-a": [
          { inputTokens: 100 }, // missing outputTokens, cacheReadTokens, totalCost
          { inputTokens: 25, outputTokens: 10, cacheReadTokens: 5, totalCost: 0.2 },
        ],
      },
    });

    const result = parseResponse(input);
    expect(result.projectBreakdowns["project-a"]).toEqual({
      inputTokens: 25,
      outputTokens: 10,
      cacheCreationTokens: 0,
      cacheReadTokens: 5,
      totalTokens: 40,
      totalCost: 0.2,
    });
    expect(result.dailyTotals).toEqual({
      inputTokens: 25,
      outputTokens: 10,
      cacheCreationTokens: 0,
      cacheReadTokens: 5,
      totalTokens: 40,
      totalCost: 0.2,
    });
  });

  it("skips non-array project entries", () => {
    const input = JSON.stringify({
      projects: { "project-a": "not-an-array" },
    });

    const result = parseResponse(input);
    expect(Object.keys(result.projectBreakdowns)).toHaveLength(0);
  });
});

describe("parseUnifiedResponse", () => {
  it("parses unified multi-agent totals and per-agent breakdowns", () => {
    const input = JSON.stringify({
      daily: [
        {
          period: "2026-11-28",
          agent: "all",
          inputTokens: 3828858,
          outputTokens: 567591,
          cacheCreationTokens: 1814415,
          cacheReadTokens: 163409497,
          totalTokens: 169822138,
          totalCost: 78.82,
          agents: [
            {
              agent: "antigravity",
              inputTokens: 2777857,
              outputTokens: 113721,
              cacheCreationTokens: 0,
              cacheReadTokens: 47247634,
              totalTokens: 50340989,
              totalCost: 20.15,
            },
            {
              agent: "claude",
              inputTokens: 964534,
              outputTokens: 452774,
              cacheCreationTokens: 1814415,
              cacheReadTokens: 115787463,
              totalTokens: 119019186,
              totalCost: 58.56,
            },
            {
              agent: "codex",
              inputTokens: 86467,
              outputTokens: 1096,
              cacheCreationTokens: 0,
              cacheReadTokens: 374400,
              totalTokens: 461963,
              totalCost: 0.11,
            },
          ],
        },
      ],
      totals: {
        inputTokens: 3828858,
        outputTokens: 567591,
        cacheCreationTokens: 1814415,
        cacheReadTokens: 163409497,
        totalTokens: 169822138,
        totalCost: 78.82,
      },
    });

    const result = parseUnifiedResponse(input);
    expect(result.dailyTotals).toEqual({
      inputTokens: 3828858,
      outputTokens: 567591,
      cacheCreationTokens: 1814415,
      cacheReadTokens: 163409497,
      totalTokens: 169822138,
      totalCost: 78.82,
    });
    expect(Object.keys(result.agentBreakdowns).sort()).toEqual([
      "antigravity",
      "claude",
      "codex",
    ]);
    // Preserves ccusage's totalTokens even when reasoning tokens make it > sum of parts
    expect(result.agentBreakdowns.antigravity?.totalTokens).toBe(50340989);
    expect(result.agentBreakdowns.claude?.cacheCreationTokens).toBe(1814415);
    expect(result.agentBreakdowns.codex?.totalCost).toBe(0.11);
  });

  it("aggregates per-agent breakdowns across multiple days", () => {
    const input = JSON.stringify({
      daily: [
        {
          period: "2026-11-27",
          agents: [
            {
              agent: "claude",
              inputTokens: 100,
              outputTokens: 50,
              cacheCreationTokens: 20,
              cacheReadTokens: 300,
              totalTokens: 470,
              totalCost: 1.0,
            },
          ],
        },
        {
          period: "2026-11-28",
          agents: [
            {
              agent: "claude",
              inputTokens: 200,
              outputTokens: 100,
              cacheCreationTokens: 30,
              cacheReadTokens: 700,
              totalTokens: 1030,
              totalCost: 2.5,
            },
            {
              agent: "codex",
              inputTokens: 50,
              outputTokens: 10,
              cacheCreationTokens: 0,
              cacheReadTokens: 40,
              totalTokens: 100,
              totalCost: 0.25,
            },
          ],
        },
      ],
    });

    const result = parseUnifiedResponse(input);
    expect(result.agentBreakdowns.claude).toEqual({
      inputTokens: 300,
      outputTokens: 150,
      cacheCreationTokens: 50,
      cacheReadTokens: 1000,
      totalTokens: 1500,
      totalCost: 3.5,
    });
    expect(result.agentBreakdowns.codex).toEqual({
      inputTokens: 50,
      outputTokens: 10,
      cacheCreationTokens: 0,
      cacheReadTokens: 40,
      totalTokens: 100,
      totalCost: 0.25,
    });
    // Falls back to summing agent breakdowns when totals is omitted
    expect(result.dailyTotals).toEqual({
      inputTokens: 350,
      outputTokens: 160,
      cacheCreationTokens: 50,
      cacheReadTokens: 1040,
      totalTokens: 1600,
      totalCost: 3.75,
    });
  });

  it("falls back to summing daily rows when totals and agents are omitted", () => {
    const input = JSON.stringify({
      daily: [
        { inputTokens: 100, outputTokens: 20, cacheCreationTokens: 5, cacheReadTokens: 50, totalTokens: 175, totalCost: 0.5 },
        { inputTokens: 200, outputTokens: 30, cacheCreationTokens: 10, cacheReadTokens: 100, totalTokens: 340, totalCost: 1.0 },
      ],
    });

    const result = parseUnifiedResponse(input);
    expect(result.agentBreakdowns).toEqual({});
    expect(result.dailyTotals).toEqual({
      inputTokens: 300,
      outputTokens: 50,
      cacheCreationTokens: 15,
      cacheReadTokens: 150,
      totalTokens: 515,
      totalCost: 1.5,
    });
  });

  it("skips blank or missing agent names and prefers totals over agent sum", () => {
    const input = JSON.stringify({
      daily: [
        {
          agents: [
            { agent: "", inputTokens: 99, outputTokens: 99, cacheReadTokens: 99, totalCost: 9 },
            { agent: "   ", inputTokens: 99, outputTokens: 99, cacheReadTokens: 99, totalCost: 9 },
            { inputTokens: 99, outputTokens: 99, cacheReadTokens: 99, totalCost: 9 },
            { agent: "claude", inputTokens: 10, outputTokens: 5, cacheCreationTokens: 0, cacheReadTokens: 20, totalTokens: 35, totalCost: 0.5 },
          ],
        },
      ],
      totals: {
        inputTokens: 12,
        outputTokens: 6,
        cacheCreationTokens: 1,
        cacheReadTokens: 25,
        totalTokens: 44,
        totalCost: 0.6,
      },
    });

    const result = parseUnifiedResponse(input);
    expect(Object.keys(result.agentBreakdowns)).toEqual(["claude"]);
    expect(result.dailyTotals?.totalCost).toBe(0.6);
  });

  it("does not pollute prototypes when an agent name is __proto__", () => {
    const input = JSON.stringify({
      daily: [
        {
          agents: [
            {
              agent: "__proto__",
              inputTokens: 10,
              outputTokens: 5,
              cacheCreationTokens: 0,
              cacheReadTokens: 20,
              totalTokens: 35,
              totalCost: 0.1,
            },
          ],
        },
      ],
    });

    const result = parseUnifiedResponse(input);
    expect(Object.getPrototypeOf(result.agentBreakdowns)).toBe(Object.prototype);
    expect(Object.prototype.hasOwnProperty.call(result.agentBreakdowns, "__proto__")).toBe(true);
  });

  it("handles empty day with zero totals", () => {
    const input = JSON.stringify({
      daily: [],
      totals: {
        inputTokens: 0,
        outputTokens: 0,
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
        totalTokens: 0,
        totalCost: 0,
      },
    });

    const result = parseUnifiedResponse(input);
    expect(result.dailyTotals).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
      totalTokens: 0,
      totalCost: 0,
    });
    expect(result.agentBreakdowns).toEqual({});
  });

  it("returns null totals and empty breakdowns on invalid JSON", () => {
    const result = parseUnifiedResponse("{bad");
    expect(result.dailyTotals).toBeNull();
    expect(result.agentBreakdowns).toEqual({});
  });
});

describe("mergeUsageResults", () => {
  const prevCache: UsageData = {
    dailyTotals: sampleTokens({ totalCost: 80 }),
    agentBreakdowns: {
      claude: sampleTokens({ totalCost: 60 }),
      antigravity: sampleTokens({ totalCost: 20 }),
    },
    projectBreakdowns: {
      "-Users-me-proj": sampleTokens({ totalCost: 30 }),
    },
  };

  it("combines both runs with partialFailure=false when both succeed", () => {
    const unified = {
      dailyTotals: sampleTokens({ totalCost: 90 }),
      agentBreakdowns: {
        claude: sampleTokens({ totalCost: 65 }),
        antigravity: sampleTokens({ totalCost: 25 }),
      },
    };
    const instances: UsageData = {
      dailyTotals: sampleTokens({ totalCost: 65 }),
      agentBreakdowns: { claude: sampleTokens({ totalCost: 65 }) },
      projectBreakdowns: { "-Users-me-proj": sampleTokens({ totalCost: 35 }) },
    };

    const merged = mergeUsageResults(unified, instances, prevCache);
    expect(merged.partialFailure).toBe(false);
    expect(merged.data.dailyTotals?.totalCost).toBe(90);
    expect(merged.data.projectBreakdowns["-Users-me-proj"]?.totalCost).toBe(35);
  });

  it("preserves previous projectBreakdowns and marks partialFailure when instances fails", () => {
    const unified = {
      dailyTotals: sampleTokens({ totalCost: 90 }),
      agentBreakdowns: { claude: sampleTokens({ totalCost: 90 }) },
    };

    const merged = mergeUsageResults(unified, null, prevCache);
    expect(merged.partialFailure).toBe(true);
    expect(merged.data.dailyTotals?.totalCost).toBe(90);
    expect(merged.data.projectBreakdowns).toEqual(prevCache.projectBreakdowns);
  });

  it("preserves previous all-agent totals and marks partialFailure when unified fails", () => {
    const instances: UsageData = {
      dailyTotals: sampleTokens({ totalCost: 65 }),
      agentBreakdowns: { claude: sampleTokens({ totalCost: 65 }) },
      projectBreakdowns: { "-Users-me-proj": sampleTokens({ totalCost: 35 }) },
    };

    const merged = mergeUsageResults(null, instances, prevCache);
    expect(merged.partialFailure).toBe(true);
    // Keeps prior all-agent totals instead of silently dropping to Claude-only
    expect(merged.data.dailyTotals).toEqual(prevCache.dailyTotals);
    expect(merged.data.agentBreakdowns).toEqual(prevCache.agentBreakdowns);
    // Still updates the fresh project breakdown
    expect(merged.data.projectBreakdowns["-Users-me-proj"]?.totalCost).toBe(35);
  });

  it("falls back to Claude totals with partialFailure when unified fails and no prior cache exists", () => {
    const instances: UsageData = {
      dailyTotals: sampleTokens({ totalCost: 65 }),
      agentBreakdowns: { claude: sampleTokens({ totalCost: 65 }) },
      projectBreakdowns: { "-Users-me-proj": sampleTokens({ totalCost: 35 }) },
    };

    const merged = mergeUsageResults(null, instances, null);
    expect(merged.partialFailure).toBe(true);
    expect(merged.data.dailyTotals?.totalCost).toBe(65);
    expect(Object.keys(merged.data.agentBreakdowns)).toEqual(["claude"]);
  });

  it("returns empty data with partialFailure when both runs fail", () => {
    const merged = mergeUsageResults(null, null, prevCache);
    expect(merged.partialFailure).toBe(true);
    expect(merged.data.dailyTotals).toBeNull();
  });
});

describe("normalizePersistedCache", () => {
  it("restores valid new-schema cache with original fetchedAt", () => {
    const now = Date.now();
    const restored = normalizePersistedCache({
      data: {
        dailyTotals: sampleTokens(),
        agentBreakdowns: { claude: sampleTokens() },
        projectBreakdowns: { "-Users-me-app": sampleTokens() },
      },
      fetchedAt: now,
      sinceDate: "20261128",
    });

    expect(restored).not.toBeNull();
    expect(restored?.fetchedAt).toBe(now);
    expect(restored?.sinceDate).toBe("20261128");
    expect(restored?.data.agentBreakdowns.claude).toEqual(sampleTokens());
  });

  it("normalizes legacy cache missing new fields and resets fetchedAt to 0", () => {
    const restored = normalizePersistedCache({
      data: {
        dailyTotals: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 200, totalCost: 1.5 },
        projectBreakdowns: {
          "-Users-me-app": { inputTokens: 100, outputTokens: 50, cacheReadTokens: 200, totalCost: 1.5 },
        },
      },
      fetchedAt: Date.now(),
      sinceDate: "20261128",
    });

    expect(restored).not.toBeNull();
    expect(restored?.fetchedAt).toBe(0);
    expect(restored?.data.dailyTotals).toEqual({
      inputTokens: 100,
      outputTokens: 50,
      cacheCreationTokens: 0,
      cacheReadTokens: 200,
      totalTokens: 350,
      totalCost: 1.5,
    });
    expect(restored?.data.agentBreakdowns).toEqual({});
  });

  it("treats agentBreakdowns: null or missing fetchedAt as needing refresh", () => {
    const withNullAgents = normalizePersistedCache({
      data: {
        dailyTotals: sampleTokens(),
        agentBreakdowns: null,
        projectBreakdowns: {},
      },
      fetchedAt: Date.now(),
      sinceDate: "20261128",
    });
    expect(withNullAgents?.fetchedAt).toBe(0);

    const withoutFetchedAt = normalizePersistedCache({
      data: {
        dailyTotals: sampleTokens(),
        agentBreakdowns: { claude: sampleTokens() },
        projectBreakdowns: {},
      },
      sinceDate: "20261128",
    });
    expect(withoutFetchedAt?.fetchedAt).toBe(0);
  });
});

describe("todayString", () => {
  it("returns a string in YYYYMMDD format", () => {
    const result = todayString();
    expect(result).toMatch(/^\d{8}$/);
  });

  it("matches today's date", () => {
    const now = new Date();
    const expected =
      String(now.getFullYear()) +
      String(now.getMonth() + 1).padStart(2, "0") +
      String(now.getDate()).padStart(2, "0");
    expect(todayString()).toBe(expected);
  });
});

describe("projectSlug", () => {
  it("converts workspace path to ccusage slug format", () => {
    expect(projectSlug("/Users/me/code/project")).toBe("-Users-me-code-project");
  });

  it("handles paths with no slashes", () => {
    expect(projectSlug("project")).toBe("project");
  });

  it("handles paths with trailing slash", () => {
    expect(projectSlug("/Users/dev/code/")).toBe("-Users-dev-code-");
  });
});

describe("formatTokens", () => {
  it("returns small numbers as-is", () => {
    expect(formatTokens(288)).toBe("288");
  });

  it("formats thousands with K suffix", () => {
    expect(formatTokens(4_448)).toBe("4.4K");
  });

  it("avoids 1000.0K rounding boundary at 999,950", () => {
    expect(formatTokens(999_949)).toBe("999.9K");
    expect(formatTokens(999_950)).toBe("1.0M");
  });

  it("formats millions with M suffix", () => {
    expect(formatTokens(12_684_109)).toBe("12.7M");
  });

  it("returns zero as '0'", () => {
    expect(formatTokens(0)).toBe("0");
  });

  it("formats exact 1000 as 1.0K", () => {
    expect(formatTokens(1_000)).toBe("1.0K");
  });

  it("formats exact 1000000 as 1.0M", () => {
    expect(formatTokens(1_000_000)).toBe("1.0M");
  });
});

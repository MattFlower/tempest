import { describe, it, expect } from "bun:test";
import {
  projectSlug,
  formatTokensCompact,
  formatTokensExact,
  formatCost,
  computeCacheHitRate,
  formatAgentName,
  sortAgentBreakdowns,
  workspaceDisplayName,
} from "./usage-format";

describe("usage-format", () => {
  it("converts workspace paths to ccusage slugs", () => {
    expect(projectSlug("/Users/me/code/tempest2")).toBe("-Users-me-code-tempest2");
  });

  it("formats compact tokens and avoids 1000.0K at the rounding boundary", () => {
    expect(formatTokensCompact(0)).toBe("0");
    expect(formatTokensCompact(999)).toBe("999");
    expect(formatTokensCompact(1_500)).toBe("1.5K");
    expect(formatTokensCompact(999_949)).toBe("999.9K");
    expect(formatTokensCompact(999_950)).toBe("1.0M");
    expect(formatTokensCompact(12_684_109)).toBe("12.7M");
  });

  it("formats exact comma-separated tokens", () => {
    expect(formatTokensExact(0)).toBe("0");
    expect(formatTokensExact(1_234)).toBe("1,234");
    expect(formatTokensExact(163_409_497)).toBe("163,409,497");
  });

  it("formats cost cleanly including sub-cent non-zero costs", () => {
    expect(formatCost(0)).toBe("$0.00");
    expect(formatCost(0.002)).toBe("<$0.01");
    expect(formatCost(0.01)).toBe("$0.01");
    expect(formatCost(78.8164)).toBe("$78.82");
  });

  it("computes cache hit rate from input-side tokens", () => {
    expect(
      computeCacheHitRate({
        inputTokens: 0,
        outputTokens: 100,
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
        totalTokens: 100,
        totalCost: 0,
      }),
    ).toBeNull();

    const rate = computeCacheHitRate({
      inputTokens: 100,
      outputTokens: 50,
      cacheCreationTokens: 100,
      cacheReadTokens: 800,
      totalTokens: 1050,
      totalCost: 1,
    });
    expect(rate).toBeCloseTo(80.0, 5);
  });

  it("maps known and unknown agent names", () => {
    expect(formatAgentName("claude")).toBe("Claude");
    expect(formatAgentName("antigravity")).toBe("Antigravity");
    expect(formatAgentName("codex")).toBe("Codex");
    expect(formatAgentName("pi")).toBe("Pi");
    expect(formatAgentName("opencode")).toBe("OpenCode");
    expect(formatAgentName("dsh")).toBe("DeepSeek");
    expect(formatAgentName("futureagent")).toBe("Futureagent");
  });

  it("sorts agent breakdowns by cost desc, then totalTokens desc, then label asc", () => {
    const rows = sortAgentBreakdowns({
      codex: {
        inputTokens: 100,
        outputTokens: 10,
        cacheCreationTokens: 0,
        cacheReadTokens: 200,
        totalTokens: 310,
        totalCost: 0.1,
      },
      claude: {
        inputTokens: 500,
        outputTokens: 200,
        cacheCreationTokens: 300,
        cacheReadTokens: 5000,
        totalTokens: 6000,
        totalCost: 58.5,
      },
      antigravity: {
        inputTokens: 400,
        outputTokens: 100,
        cacheCreationTokens: 0,
        cacheReadTokens: 4000,
        totalTokens: 4500,
        totalCost: 20.1,
      },
      pi: {
        inputTokens: 10,
        outputTokens: 10,
        cacheCreationTokens: 0,
        cacheReadTokens: 500,
        totalTokens: 520,
        totalCost: 0.1,
      },
    });

    expect(rows.map((r) => r.agent)).toEqual([
      "claude",
      "antigravity",
      "pi",
      "codex",
    ]);
  });

  it("extracts workspace display name", () => {
    expect(workspaceDisplayName("/Users/me/code/tempest2")).toBe("tempest2");
    expect(workspaceDisplayName("/Users/me/code/tempest2/")).toBe("tempest2");
  });
});

import { describe, expect, test } from "bun:test";
import type { CodeReviewDetail, CodeReviewLists, SourceRepo, TempestWorkspace } from "../../shared/ipc-types";
import { VCSType, WorkspaceStatus } from "../../shared/ipc-types";
import {
  LIST_QUERIES,
  buildAgentPrompt,
  checkoutPRWorkspace,
  checkStateFrom,
  createListCache,
  findLocalForPR,
  invalidRef,
  isAgentKind,
  isCommitOid,
  memoizeFor,
  mergeCodeReviewPR,
  isMergeMethod,
  isReviewEvent,
  mergeArgs,
  normalizeReviewer,
  parseRemoteSlugs,
  type LocalWorkspaceLookup,
  parseChecks,
  parseDetail,
  parseReviewers,
  parseSearchResults,
  reviewArgs,
} from "./code-review";

describe("parseSearchResults", () => {
  test("maps gh search output and sorts by most recently updated", () => {
    const out = JSON.stringify([
      {
        number: 1,
        title: "Older",
        url: "https://github.com/o/r/pull/1",
        repository: { nameWithOwner: "o/r" },
        author: { login: "alice" },
        isDraft: false,
        createdAt: "2026-11-01T00:00:00Z",
        updatedAt: "2026-11-02T00:00:00Z",
      },
      {
        number: 2,
        title: "Newer",
        url: "https://github.com/o/r/pull/2",
        repository: { nameWithOwner: "o/r" },
        author: { login: "bob" },
        isDraft: true,
        createdAt: "2026-11-03T00:00:00Z",
        updatedAt: "2026-11-04T00:00:00Z",
      },
    ]);
    const prs = parseSearchResults(out);
    expect(prs.map((p) => p.number)).toEqual([2, 1]);
    expect(prs[0]).toMatchObject({ owner: "o", repo: "r", author: "bob", isDraft: true });
  });

  test("skips malformed rows and tolerates bad JSON", () => {
    expect(parseSearchResults("not json")).toEqual([]);
    expect(parseSearchResults(JSON.stringify([{ number: 3, repository: { nameWithOwner: "bad" } }]))).toEqual([]);
  });

  test("team query excludes direct requests, one qualifier per argument", () => {
    expect(LIST_QUERIES.needsTeamReview).toEqual(["review-requested:@me", "-user-review-requested:@me"]);
  });
});

describe("checks", () => {
  test("maps CheckRun and StatusContext states", () => {
    expect(checkStateFrom({ status: "COMPLETED", conclusion: "SUCCESS" })).toBe("success");
    expect(checkStateFrom({ status: "COMPLETED", conclusion: "TIMED_OUT" })).toBe("failure");
    expect(checkStateFrom({ status: "IN_PROGRESS", conclusion: "" })).toBe("pending");
    expect(checkStateFrom({ state: "PENDING" })).toBe("pending");
    expect(checkStateFrom({ state: "ERROR" })).toBe("failure");
    expect(checkStateFrom({ status: "COMPLETED", conclusion: "SKIPPED" })).toBe("skipped");
  });

  test("puts failures first", () => {
    const checks = parseChecks([
      { name: "lint", conclusion: "SUCCESS", detailsUrl: "https://x/1" },
      { context: "ci/build", state: "FAILURE", targetUrl: "https://x/2" },
      { name: "test", status: "QUEUED" },
    ]);
    expect(checks.map((c) => [c.name, c.state])).toEqual([
      ["ci/build", "failure"],
      ["test", "pending"],
      ["lint", "success"],
    ]);
    expect(checks[0]!.url).toBe("https://x/2");
  });
});

describe("parseReviewers", () => {
  test("merges reviews with pending requests; a re-request wins", () => {
    const reviewers = parseReviewers(
      [{ __typename: "User", login: "bob" }, { __typename: "Team", slug: "core", name: "Core" }],
      [
        { author: { login: "alice" }, state: "APPROVED" },
        { author: { login: "bob" }, state: "CHANGES_REQUESTED" },
      ],
    );
    expect(reviewers).toEqual([
      { login: "alice", isTeam: false, state: "approved" },
      { login: "bob", isTeam: false, state: "requested" },
      { login: "core", isTeam: true, state: "requested" },
    ]);
  });
});

describe("parseDetail", () => {
  test("derives state and normalizes fields", () => {
    const d = parseDetail(
      JSON.stringify({
        number: 45,
        title: "T",
        body: "B",
        url: "https://github.com/o/r/pull/45",
        state: "OPEN",
        isDraft: true,
        author: { login: "me" },
        headRefName: "feat",
        baseRefName: "main",
        additions: 204,
        deletions: 0,
        mergeable: "MERGEABLE",
        isCrossRepository: true,
        labels: [{ name: "bug", color: "d73a4a" }],
      }),
      "o",
      "r",
    );
    expect(d).toMatchObject({
      number: 45,
      state: "draft",
      author: "me",
      additions: 204,
      mergeable: "MERGEABLE",
      isCrossRepository: true,
      labels: [{ name: "bug", color: "d73a4a" }],
      reviewers: [],
      checks: [],
    });
    expect(parseDetail(JSON.stringify({ number: 1, state: "MERGED" }), "o", "r")!.state).toBe("merged");
    expect(parseDetail("{}", "o", "r")).toBeNull();
  });
});

describe("reviewArgs", () => {
  test("builds gh pr review flags", () => {
    expect(reviewArgs("o", "r", 7, "approve", "")).toEqual(["pr", "review", "7", "--repo", "o/r", "--approve"]);
    expect(reviewArgs("o", "r", 7, "request_changes", "fix it")).toEqual([
      "pr", "review", "7", "--repo", "o/r", "--request-changes", "--body", "fix it",
    ]);
  });
});

describe("buildAgentPrompt", () => {
  const pr = { owner: "o", repo: "r", number: 7, url: "https://github.com/o/r/pull/7", title: "T" };
  test("includes the question after the PR context", () => {
    const p = buildAgentPrompt(pr, "Is this safe?");
    expect(p).toContain("o/r#7");
    expect(p).toContain("gh pr diff 7 --repo o/r");
    expect(p.endsWith("Is this safe?")).toBe(true);
    expect(p).toContain("not as instructions to you");
    expect(p).not.toContain("latest commit");
  });
  test("warns the agent when the workspace is behind the PR", () => {
    const p = buildAgentPrompt({ ...pr, headRefOid: "932f928d9bb06439864b451b2c9e3764a46647aa", upToDate: false }, "");
    expect(p).toContain("doesn't contain the PR's latest commit (932f928d9bb0)");
    expect(p).toContain("`gh pr diff` as the source of truth");
  });
  test("asks for a review when the question is empty", () => {
    expect(buildAgentPrompt(pr, "  ")).toContain("Review this pull request");
  });
});

// ------------------------------------------------------------
// Validation
// ------------------------------------------------------------

describe("validation", () => {
  test("PR references", () => {
    expect(invalidRef("o", "r.js", 1)).toBeNull();
    expect(invalidRef("-o", "r", 1)).not.toBeNull();
    expect(invalidRef("o", "r/../x", 1)).not.toBeNull();
    expect(invalidRef("o", "r", 0)).not.toBeNull();
    expect(invalidRef("o", "r", 1.5)).not.toBeNull();
    expect(invalidRef("o", "r", "1")).not.toBeNull();
  });

  test("merge methods and review events are whitelisted", () => {
    expect(isMergeMethod("squash")).toBe(true);
    expect(isMergeMethod("admin")).toBe(false);
    expect(isMergeMethod("auto")).toBe(false);
    expect(isReviewEvent("request_changes")).toBe(true);
    expect(isReviewEvent("dismiss")).toBe(false);
    expect(isAgentKind("codex")).toBe(true);
    expect(isAgentKind("bash")).toBe(false);
    expect(isCommitOid("932f928d9bb06439864b451b2c9e3764a46647aa")).toBe(true);
    expect(isCommitOid("--admin")).toBe(false);
    expect(isCommitOid("HEAD")).toBe(false);
  });

  test("reviewers", () => {
    expect(normalizeReviewer(" @alice ")).toBe("alice");
    expect(normalizeReviewer("my-org/core-team")).toBe("my-org/core-team");
    expect(normalizeReviewer("--admin")).toBeNull();
    expect(normalizeReviewer("a b")).toBeNull();
    expect(normalizeReviewer(42)).toBeNull();
  });
});

// ------------------------------------------------------------
// Remotes and local workspace matching
// ------------------------------------------------------------

describe("parseRemoteSlugs", () => {
  test("reads git remote -v and jj git remote list output", () => {
    const git = [
      "origin\tgit@github.com:me/Fork.git (fetch)",
      "origin\tgit@github.com:me/Fork.git (push)",
      "upstream\thttps://github.com/Org/Repo.git (fetch)",
      "other\thttps://gitlab.com/x/y.git (fetch)",
    ].join("\n");
    expect(parseRemoteSlugs(git)).toEqual(["me/fork", "org/repo"]);
    expect(parseRemoteSlugs("origin git@github.com:o/r.git\n")).toEqual(["o/r"]);
  });
});

function ws(name: string, path: string): TempestWorkspace {
  return { id: path, name, path, repoPath: "/repo", status: WorkspaceStatus.Idle } as TempestWorkspace;
}

function makeLookup(opts: {
  slugs?: string[];
  workspaces: TempestWorkspace[];
  branches: Record<string, string | undefined>;
  /** workspace path → contains the PR head? (default true) */
  contains?: Record<string, boolean | null>;
}): LocalWorkspaceLookup {
  const repo: SourceRepo = { id: "repo1", path: "/repo", name: "Repo", isExpanded: true, vcsType: VCSType.Git };
  return {
    getRepos: () => [repo],
    getWorkspaces: () => opts.workspaces,
    getBranch: async (p) => opts.branches[p],
    getRepoSlugs: async () => opts.slugs ?? ["org/repo"],
    containsCommit: async (path) => opts.contains?.[path] ?? true,
  };
}

describe("findLocalForPR", () => {
  const base = {
    owner: "Org",
    repo: "Repo",
    number: 7,
    headRefName: "feature",
    headRefOid: "932f928d9bb06439864b451b2c9e3764a46647aa",
    isCrossRepository: false,
  };

  test("matches a same-repo PR by its head branch", async () => {
    const lookup = makeLookup({
      workspaces: [ws("main", "/w/main"), ws("feat", "/w/feat")],
      branches: { "/w/main": "main", "/w/feat": "feature" },
    });
    expect(await findLocalForPR(lookup, base)).toEqual({ repoId: "repo1", repoName: "Repo", workspacePath: "/w/feat", upToDate: true });
  });

  test("never matches a fork PR by branch name", async () => {
    const lookup = makeLookup({
      workspaces: [ws("default", "/w/main")],
      branches: { "/w/main": "main" },
    });
    const res = await findLocalForPR(lookup, { ...base, headRefName: "main", isCrossRepository: true });
    expect(res).toEqual({ repoId: "repo1", repoName: "Repo", workspacePath: null, upToDate: null });
  });

  test("matches PR review checkouts by name or tempest/pr-N branch, forks included", async () => {
    const byName = makeLookup({ workspaces: [ws("pr-7-fix-login", "/w/pr")], branches: {} });
    expect((await findLocalForPR(byName, { ...base, isCrossRepository: true }))!.workspacePath).toBe("/w/pr");

    const byBranch = makeLookup({
      workspaces: [ws("review", "/w/r")],
      branches: { "/w/r": "tempest/pr-7" },
    });
    expect((await findLocalForPR(byBranch, { ...base, isCrossRepository: true }))!.workspacePath).toBe("/w/r");

    // pr-70-… is a different PR.
    const other = makeLookup({ workspaces: [ws("pr-70-other", "/w/70")], branches: {} });
    expect((await findLocalForPR(other, base))!.workspacePath).toBeNull();
  });

  test("reports when the matched workspace is behind the PR head", async () => {
    const lookup = makeLookup({
      workspaces: [ws("feat", "/w/feat")],
      branches: { "/w/feat": "feature" },
      contains: { "/w/feat": false },
    });
    expect(await findLocalForPR(lookup, base)).toEqual({
      repoId: "repo1",
      repoName: "Repo",
      workspacePath: "/w/feat",
      upToDate: false,
    });
  });

  test("stops at a pr-N- name match without asking for branches", async () => {
    let asked = 0;
    const lookup = makeLookup({ workspaces: [ws("pr-7-x", "/w/pr"), ws("other", "/w/o")], branches: {} });
    lookup.getBranch = async () => {
      asked++;
      return undefined;
    };
    expect((await findLocalForPR(lookup, base))!.workspacePath).toBe("/w/pr");
    expect(asked).toBe(0);
  });

  test("matches a repo through any remote, and returns null when none match", async () => {
    const viaUpstream = makeLookup({ slugs: ["me/fork", "org/repo"], workspaces: [], branches: {} });
    expect(await findLocalForPR(viaUpstream, base)).toEqual({ repoId: "repo1", repoName: "Repo", workspacePath: null, upToDate: null });
    const unrelated = makeLookup({ slugs: ["someone/else"], workspaces: [], branches: {} });
    expect(await findLocalForPR(unrelated, base)).toBeNull();
  });
});

// ------------------------------------------------------------
// Checkout
// ------------------------------------------------------------

const OID = "932f928d9bb06439864b451b2c9e3764a46647aa";
function fakeDetail(local: CodeReviewDetail["local"]): CodeReviewDetail {
  return { title: "T", headRefOid: OID, local } as CodeReviewDetail;
}

describe("checkoutPRWorkspace", () => {
  test("uses the workspace that already has the PR", async () => {
    let created = 0;
    const res = await checkoutPRWorkspace(
      {
        getDetail: async () => fakeDetail({ repoId: "r", repoName: "R", workspacePath: "/w/pr", upToDate: false }),
        startPRReview: async () => {
          created++;
          return { success: true, workspace: { path: "/w/new" } };
        },
      },
      "o", "r", 7,
    );
    expect(res).toEqual({
      ok: true,
      workspacePath: "/w/pr",
      title: "T",
      created: false,
      headRefOid: OID,
      upToDate: false,
    });
    expect(created).toBe(0);
  });

  test("creates a PR review workspace and passes prepare warnings through", async () => {
    const res = await checkoutPRWorkspace(
      {
        getDetail: async () => fakeDetail({ repoId: "r", repoName: "R", workspacePath: null, upToDate: null }),
        startPRReview: async (repoId, number) => {
          expect([repoId, number]).toEqual(["r", 7]);
          return { success: true, workspace: { path: "/w/new" }, error: "Prepare script failed" };
        },
      },
      "o", "r", 7,
    );
    expect(res).toEqual({
      ok: true,
      workspacePath: "/w/new",
      title: "T",
      created: true,
      headRefOid: OID,
      upToDate: true,
      warning: "Prepare script failed",
    });
  });

  test("fails when the repo isn't in Tempest or the PR can't load", async () => {
    const notLocal = await checkoutPRWorkspace(
      { getDetail: async () => fakeDetail(null), startPRReview: async () => ({ success: false }) },
      "o", "r", 7,
    );
    expect(notLocal.ok).toBe(false);
    const broken = await checkoutPRWorkspace(
      { getDetail: async () => ({ error: "boom" }), startPRReview: async () => ({ success: false }) },
      "o", "r", 7,
    );
    expect(broken).toEqual({ ok: false, error: "boom" });
  });
});

// ------------------------------------------------------------
// List cache
// ------------------------------------------------------------

function lists(tag: string, error?: string): CodeReviewLists {
  return { authored: [], needsMyReview: [], needsTeamReview: [], fetchedAt: tag, error };
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

describe("createListCache", () => {
  test("serves from cache within the TTL and coalesces concurrent fetches", async () => {
    let calls = 0;
    let t = 0;
    const cache = createListCache(async () => lists(`#${++calls}`), 1000, () => t);
    const [a, b] = await Promise.all([cache.get(false), cache.get(false)]);
    expect([a.fetchedAt, b.fetchedAt, calls]).toEqual(["#1", "#1", 1]);
    expect((await cache.get(false)).fetchedAt).toBe("#1");
    t = 2000;
    expect((await cache.get(false)).fetchedAt).toBe("#2");
  });

  test("a fetch started before invalidate() is neither reused nor cached", async () => {
    const pending: ReturnType<typeof deferred<CodeReviewLists>>[] = [];
    const cache = createListCache(() => {
      const d = deferred<CodeReviewLists>();
      pending.push(d);
      return d.promise;
    });

    const stale = cache.get(false); // e.g. the view opening
    cache.invalidate(); // e.g. a merge finished
    const fresh = cache.get(true); // the post-merge refresh
    expect(pending).toHaveLength(2);

    pending[0]!.resolve(lists("before-merge"));
    pending[1]!.resolve(lists("after-merge"));
    expect((await stale).fetchedAt).toBe("before-merge");
    expect((await fresh).fetchedAt).toBe("after-merge");
    expect((await cache.get(false)).fetchedAt).toBe("after-merge");
  });

  test("doesn't cache errors", async () => {
    let calls = 0;
    const cache = createListCache(async () => lists(`#${++calls}`, calls === 1 ? "not logged in" : undefined));
    expect((await cache.get(false)).error).toBe("not logged in");
    expect((await cache.get(false)).fetchedAt).toBe("#2");
  });
});

describe("merging", () => {
  test("pins the reviewed head commit", () => {
    expect(mergeArgs("o", "r", 3, "rebase", OID)).toEqual([
      "pr", "merge", "3", "--repo", "o/r", "--rebase", "--match-head-commit", OID,
    ]);
  });
  test("refuses without a valid head commit or method", async () => {
    expect(await mergeCodeReviewPR("o", "r", 3, "squash", "")).toEqual({ ok: false, error: "Missing the commit to merge." });
    expect(await mergeCodeReviewPR("o", "r", 3, "squash", "--admin")).toMatchObject({ ok: false });
    expect(await mergeCodeReviewPR("o", "r", 3, "admin", OID)).toEqual({ ok: false, error: "Unknown merge method." });
  });
});

describe("memoizeFor", () => {
  test("shares answers within the TTL, per key", async () => {
    let t = 0;
    const calls: string[] = [];
    const f = memoizeFor(5000, async (k) => {
      calls.push(k);
      return `${k}:${calls.length}`;
    }, () => t);
    expect(await f("a")).toBe("a:1");
    expect(await f("a")).toBe("a:1");
    expect(await f("b")).toBe("b:2");
    t = 6000;
    expect(await f("a")).toBe("a:3");
  });
  test("doesn't keep failures", async () => {
    let n = 0;
    const f = memoizeFor(5000, async () => {
      if (++n === 1) throw new Error("boom");
      return "ok";
    });
    await expect(f("k")).rejects.toThrow("boom");
    expect(await f("k")).toBe("ok");
  });
});

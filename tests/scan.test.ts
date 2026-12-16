import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.ts";
import type { GitHubApi } from "../src/github.ts";
import { buildQueries, runScan } from "../src/scan.ts";
import type { IssueComment, RepoMeta, ScanOutput } from "../src/types.ts";

function makeMeta(fullName: string, overrides: Partial<RepoMeta> = {}): RepoMeta {
  return {
    fullName,
    stars: 500,
    forks: 20,
    ageDays: 400,
    pushDays: 2,
    isFork: false,
    archived: false,
    language: "TypeScript",
    license: "MIT",
    defaultBranch: "main",
    sizeKb: 500,
    hasContributing: true,
    contributingText: "",
    ...overrides,
  };
}

function rawIssue(
  repo: string,
  number: number,
  title: string,
  body: string,
  labels: string[] = ["good first issue"],
  comments = 0,
) {
  return {
    html_url: `https://github.com/${repo}/issues/${number}`,
    number,
    title,
    body,
    labels: labels.map((name) => ({ name })),
    user: { login: "reporter" },
    state: "open",
    comments,
    created_at: "2026-12-01T00:00:00Z",
    updated_at: "2026-12-15T00:00:00Z",
    assignees: [],
    repository_url: `https://api.github.com/repos/${repo}`,
  };
}

describe("buildQueries", () => {
  test("expands language filters and excludes closed/assigned", () => {
    const config = loadConfig({ LANGS: "python,typescript" });
    const queries = buildQueries(config, "good-first", new Date("2026-12-16T00:00:00Z"));
    expect(queries).toHaveLength(6);
    expect(queries[0]).toContain("is:issue is:open no:assignee archived:false");
    expect(queries[0]).toContain("updated:>2026-11-01");
    expect(queries.some((query) => query.includes("language:python"))).toBe(true);
    expect(queries.some((query) => query.includes("language:typescript"))).toBe(true);
    const bountyQueries = buildQueries(loadConfig({}), "bounty", new Date("2026-12-16T00:00:00Z"));
    expect(bountyQueries).toHaveLength(4);
  });
});

describe("runScan", () => {
  test("ranks issues, detects blockers, filters floods and writes outputs", async () => {
    const goodFirstRaw = [
      rawIssue("acme/widget", 1, "Fix crash on empty input", "Steps to reproduce:\n```ts\nrun('')\n```\nExpected: ok\nActual: crash"),
      rawIssue("acme/widget", 2, "Update docs", "Please document the new option.", ["documentation", "good first issue"]),
      rawIssue("acme/widget", 3, "Already claimed", "Small fix with ```code``` and expected behavior", ["bug", "good first issue"], 1),
      rawIssue("strict/policy", 4, "Add typo fix", "Typo in ```README```", ["good first issue"]),
    ];
    const bountyRaw = [
      rawIssue("acme/widget", 10, "Add export [$100]", "Implement CSV export with ```ts\nfoo()\n```", ["bounty"]),
      ...Array.from({ length: 9 }, (_, index) =>
        rawIssue("spam/flood", 100 + index, `Bounty [$50] #${index}`, "flood", ["bounty"]),
      ),
      rawIssue("falcon/tool", 20, "Huge bounty [$9999]", "Too good to be true", ["bounty"]),
      rawIssue("tiny/repo", 30, "Bounty [$200]", "Tiny repo", ["bounty"]),
      rawIssue("acme/widget", 40, "Random issue with /bounty mention", "Not a bounty, no amount", ["bug"]),
    ];

    const comments = new Map<string, IssueComment[]>([
      [
        "acme/widget#3",
        [{ author: "alice", body: "I'd like to work on this!", createdAt: "2026-12-15T01:00:00Z" }],
      ],
    ]);
    const timelines = new Map<string, unknown[]>();
    const repos = new Map<string, RepoMeta>([
      ["acme/widget", makeMeta("acme/widget")],
      ["strict/policy", makeMeta("strict/policy", { contributingText: "We do not accept AI-generated pull requests." })],
      ["spam/flood", makeMeta("spam/flood")],
      ["falcon/tool", makeMeta("falcon/tool")],
      ["tiny/repo", makeMeta("tiny/repo", { stars: 10 })],
    ]);

    let calls = 0;
    const client: GitHubApi = {
      async searchIssues(query) {
        calls += 1;
        if (query.includes("good-first-issue")) throw new Error("boom");
        return query.includes("good first issue") ? goodFirstRaw : bountyRaw;
      },
      async getRepo(full) {
        const meta = repos.get(full);
        if (!meta) throw new Error(`missing repo ${full}`);
        return meta;
      },
      async getIssue() {
        throw new Error("not used");
      },
      async getIssueComments(full, number) {
        return comments.get(`${full}#${number}`) ?? [];
      },
      async getIssueTimeline(full, number) {
        return timelines.get(`${full}#${number}`) ?? [];
      },
    };

    const outDir = mkdtempSync(path.join(tmpdir(), "bc-scan-"));
    mkdirSync(path.join(outDir, "data"), { recursive: true });
    writeFileSync(
      path.join(outDir, "data", "plans.json"),
      JSON.stringify([
        {
          path: "plans/acme-widget-1.md",
          title: "Fix crash on empty input",
          repo: "acme/widget",
          number: 1,
          kind: "good-first",
          model: "opencode/hy4-flash-free",
          generatedAt: "2026-12-15T00:00:00.000Z",
        },
      ]),
    );
    const config = loadConfig({
      DATA_DIR: "data",
      SEARCH_DELAY_MS: "0",
      MAX_GOOD_FIRST: "10",
      MAX_BOUNTIES: "10",
    });
    const result = await runScan(config, {
      client,
      outDir,
      now: new Date("2026-12-16T00:00:00Z"),
      log: () => {},
    });
    expect(calls).toBeGreaterThan(1);
    expect(result.goodFirst.length).toBeGreaterThanOrEqual(3);

    const clean = result.goodFirst.find((row) => row.url.endsWith("/issues/1"));
    expect(clean?.solveReady).toBe(true);
    expect(clean?.blockers).toEqual([]);
    expect(clean?.plan?.path).toBe("plans/acme-widget-1.md");

    const claimed = result.goodFirst.find((row) => row.url.endsWith("/issues/3"));
    expect(claimed?.solveReady).toBe(false);
    expect(claimed?.blockers).toContain("claimed-in-comments");

    const strict = result.goodFirst.find((row) => row.url.endsWith("/issues/4"));
    expect(strict?.blockers).toContain("ai-policy-detected");

    const bounty = result.bounties.find((row) => row.url.endsWith("/issues/10"));
    expect(bounty?.amountUsd).toBe(100);
    expect(result.bounties.some((row) => row.repo === "spam/flood")).toBe(false);
    expect(result.bounties.some((row) => row.repo === "tiny/repo")).toBe(false);
    expect(result.bounties.some((row) => row.url.endsWith("/issues/20"))).toBe(false);
    expect(result.bounties.some((row) => row.url.endsWith("/issues/40"))).toBe(false);

    const saved = JSON.parse(readFileSync(result.files.json, "utf8")) as ScanOutput;
    expect(saved.generatedAt).toBe("2026-12-16T00:00:00.000Z");
    expect(saved.goodFirst.length).toBe(result.goodFirst.length);
    const feed = readFileSync(result.files.feed, "utf8");
    expect(feed).toContain("## 1. Start here: good first issues");
    expect(feed).toContain("blocked: claimed-in-comments");
    expect(feed).toContain("blocked: ai-policy-detected");
    expect(feed).toContain("$100");
    expect(feed).toContain("[plan](plans/acme-widget-1.md)");
    const digest = readFileSync(result.files.digest, "utf8");
    expect(digest).toContain("acme/widget");
  });
});

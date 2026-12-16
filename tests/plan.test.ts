import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.ts";
import type { GitHubApi } from "../src/github.ts";
import { parseIssueRef, planRelativePath, runPlan } from "../src/plan.ts";
import type { Candidate, IssueData, ScanOutput } from "../src/types.ts";

function makeCandidate(overrides: Partial<Candidate> = {}): Candidate {
  return {
    url: "https://github.com/acme/widget/issues/1",
    number: 1,
    repo: "acme/widget",
    title: "Fix crash on empty input",
    kind: "good-first",
    language: "TypeScript",
    labels: ["good first issue", "bug"],
    comments: 0,
    updatedAt: "2026-12-15T00:00:00Z",
    amountUsd: null,
    trust: 55,
    solvability: 80,
    score: 135,
    solveReady: true,
    blockers: [],
    reasons: ["beginner-friendly label"],
    signals: {
      claimed: false,
      claimEvidence: null,
      linkedOpenPr: null,
      aiPolicy: null,
      hasRepro: true,
      hasCodeBlock: true,
      freshDays: 1,
      bodyLength: 120,
    },
    repoMeta: { stars: 500, ageDays: 400, pushDays: 2, hasContributing: true, license: "MIT" },
    plan: null,
    ...overrides,
  };
}

function makeMeta() {
  return {
    fullName: "acme/widget",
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
  };
}

function makeIssue(number: number): IssueData {
  return {
    url: `https://github.com/acme/widget/issues/${number}`,
    number,
    repo: "acme/widget",
    title: `Issue ${number}`,
    body: "Steps to reproduce:\n```ts\nrun('')\n```\nExpected: no crash",
    labels: ["good first issue", "bug"],
    author: "reporter",
    state: "open",
    commentsCount: 0,
    createdAt: "2026-12-01T00:00:00Z",
    updatedAt: "2026-12-15T00:00:00Z",
    assignees: [],
    isPullRequest: false,
  };
}

function makeClient(overrides: Partial<GitHubApi> = {}): GitHubApi {
  return {
    searchIssues: async () => [],
    getRepo: async () => makeMeta(),
    getIssue: async (_full, number) => makeIssue(number),
    getIssueComments: async () => [],
    getIssueTimeline: async () => [],
    ...overrides,
  };
}

function makeFakeOpencode(dir: string, scriptBody: string): string {
  const file = path.join(dir, "fake-opencode.sh");
  writeFileSync(file, `#!/bin/sh\n${scriptBody}\n`);
  chmodSync(file, 0o755);
  return file;
}

const OK_OUTPUT =
  `echo '{"type":"text","sessionID":"ses_plan","part":{"id":"p1","type":"text","text":"## Feasibility\\nHigh confidence.\\n\\n## Implementation plan\\n1. Fix it."}}'`;

function writeCandidates(outDir: string, output: ScanOutput): void {
  mkdirSync(path.join(outDir, "data"), { recursive: true });
  writeFileSync(path.join(outDir, "data", "candidates.json"), JSON.stringify(output, null, 2));
}

const NOW = new Date("2026-12-16T00:00:00Z");

describe("issue references", () => {
  test("parses URLs and shorthand", () => {
    expect(parseIssueRef("https://github.com/acme/widget/issues/123")).toEqual({ repo: "acme/widget", number: 123 });
    expect(parseIssueRef("https://github.com/acme/widget/issues/123/")).toEqual({ repo: "acme/widget", number: 123 });
    expect(parseIssueRef("github.com/acme/widget/issues/123?foo=bar")).toEqual({ repo: "acme/widget", number: 123 });
    expect(parseIssueRef("acme/widget#45")).toEqual({ repo: "acme/widget", number: 45 });
    expect(parseIssueRef("https://github.com/acme/widget/pull/5")).toBeNull();
    expect(parseIssueRef("not-an-issue")).toBeNull();
  });

  test("builds stable plan paths", () => {
    expect(planRelativePath("acme/widget", 12)).toBe("plans/acme-widget-12.md");
    expect(planRelativePath("Acme/My.Repo", 7)).toBe("plans/acme-my.repo-7.md");
  });
});

describe("runPlan", () => {
  test("plans top candidate, writes plan/index/run files, updates feed and cleans workspace", async () => {
    const outDir = mkdtempSync(path.join(tmpdir(), "bc-plan-top-"));
    const binDir = mkdtempSync(path.join(tmpdir(), "bc-plan-bin-"));
    const fakeBin = makeFakeOpencode(
      binDir,
      `if [ -n "$GITHUB_TOKEN" ] || [ -n "$GH_TOKEN" ]; then echo "TOKEN_LEAK"; exit 9; fi\n${OK_OUTPUT}`,
    );
    const config = loadConfig({
      DATA_DIR: "data",
      WORK_DIR: "work",
      OPENCODE_MODEL: "test/model",
      PLAN_AGENT: "plan",
      OPENCODE_BIN: fakeBin,
      PLAN_TIMEOUT_MINUTES: "1",
    });
    writeCandidates(outDir, {
      generatedAt: NOW.toISOString(),
      goodFirst: [makeCandidate()],
      bounties: [],
    });

    const cloneCalls: Array<{ repo: string; branch: string }> = [];
    const result = await runPlan(null, config, {
      outDir,
      now: NOW,
      client: makeClient(),
      log: () => {},
      cloneRepo: async (repo, branch, workspace) => {
        cloneCalls.push({ repo, branch });
        mkdirSync(workspace, { recursive: true });
        writeFileSync(path.join(workspace, "README.md"), "hello\n");
      },
    });

    expect(result.planned).toBe(1);
    expect(result.failed).toBe(0);
    expect(cloneCalls).toEqual([{ repo: "acme/widget", branch: "main" }]);
    const entry = result.results[0];
    expect(entry?.status).toBe("planned");
    expect(entry?.planPath).toBe("plans/acme-widget-1.md");

    const planFile = path.join(outDir, "plans/acme-widget-1.md");
    expect(existsSync(planFile)).toBe(true);
    const plan = readFileSync(planFile, "utf8");
    expect(plan).toContain("# Plan: acme/widget#1");
    expect(plan).toContain("High confidence.");
    expect(plan).toContain("https://github.com/acme/widget/issues/1");

    const index = readFileSync(path.join(outDir, "plans/README.md"), "utf8");
    expect(index).toContain("acme-widget-1.md");
    const plansJson = JSON.parse(readFileSync(path.join(outDir, "data/plans.json"), "utf8")) as unknown[];
    expect(plansJson).toHaveLength(1);

    const feed = readFileSync(path.join(outDir, "BOUNTIES.md"), "utf8");
    expect(feed).toContain("[plan](plans/acme-widget-1.md)");
    const saved = JSON.parse(readFileSync(path.join(outDir, "data/candidates.json"), "utf8")) as ScanOutput;
    expect(saved.goodFirst[0]?.plan?.path).toBe("plans/acme-widget-1.md");
    expect(readFileSync(path.join(outDir, "digest.md"), "utf8")).toContain("[plan](plans/acme-widget-1.md)");

    const runsDir = path.join(outDir, "data/runs");
    expect(readdirSync(runsDir)).toHaveLength(1);
    expect(readdirSync(path.join(outDir, "work"))).toHaveLength(0);
  });

  test("plans an explicit issue URL even when it is not in candidates.json", async () => {
    const outDir = mkdtempSync(path.join(tmpdir(), "bc-plan-single-"));
    const binDir = mkdtempSync(path.join(tmpdir(), "bc-plan-bin-"));
    const fakeBin = makeFakeOpencode(binDir, OK_OUTPUT);
    const config = loadConfig({
      DATA_DIR: "data",
      WORK_DIR: "work",
      OPENCODE_MODEL: "test/model",
      OPENCODE_BIN: fakeBin,
      PLAN_TIMEOUT_MINUTES: "1",
    });
    const result = await runPlan("acme/widget#2", config, {
      outDir,
      now: NOW,
      client: makeClient(),
      log: () => {},
      cloneRepo: async (_repo, _branch, workspace) => {
        mkdirSync(workspace, { recursive: true });
      },
    });
    expect(result.planned).toBe(1);
    expect(result.results[0]?.planPath).toBe("plans/acme-widget-2.md");
    expect(existsSync(path.join(outDir, "plans/acme-widget-2.md"))).toBe(true);
    expect(existsSync(path.join(outDir, "data/candidates.json"))).toBe(false);
  });

  test("skips already planned issues from data/plans.json even when scan reset candidate.plan", async () => {
    const outDir = mkdtempSync(path.join(tmpdir(), "bc-plan-dedupe-"));
    const binDir = mkdtempSync(path.join(tmpdir(), "bc-plan-bin-"));
    const fakeBin = makeFakeOpencode(binDir, OK_OUTPUT);
    const config = loadConfig({
      DATA_DIR: "data",
      WORK_DIR: "work",
      OPENCODE_MODEL: "test/model",
      OPENCODE_BIN: fakeBin,
      PLAN_TIMEOUT_MINUTES: "1",
    });
    writeCandidates(outDir, {
      generatedAt: NOW.toISOString(),
      goodFirst: [
        makeCandidate(),
        makeCandidate({
          url: "https://github.com/acme/widget/issues/2",
          number: 2,
          title: "Second issue",
        }),
      ],
      bounties: [],
    });
    writeFileSync(
      path.join(outDir, "data", "plans.json"),
      JSON.stringify([
        {
          path: "plans/acme-widget-1.md",
          title: "Fix crash on empty input",
          repo: "acme/widget",
          number: 1,
          kind: "good-first",
          model: "test/model",
          generatedAt: NOW.toISOString(),
        },
      ]),
    );
    const result = await runPlan(null, config, {
      top: 1,
      outDir,
      now: NOW,
      client: makeClient(),
      log: () => {},
      cloneRepo: async (_repo, _branch, workspace) => {
        mkdirSync(workspace, { recursive: true });
      },
    });
    expect(result.planned).toBe(1);
    expect(result.results[0]?.number).toBe(2);
    expect(result.results[0]?.planPath).toBe("plans/acme-widget-2.md");
    expect(existsSync(path.join(outDir, "plans/acme-widget-2.md"))).toBe(true);
    expect(existsSync(path.join(outDir, "plans/acme-widget-1.md"))).toBe(false);
  });

  test("skips candidates that became blocked (e.g. open PR) without invoking opencode", async () => {
    const outDir = mkdtempSync(path.join(tmpdir(), "bc-plan-skip-"));
    const binDir = mkdtempSync(path.join(tmpdir(), "bc-plan-bin-"));
    const marker = path.join(binDir, "invoked");
    const fakeBin = makeFakeOpencode(binDir, `touch "${marker}"\n${OK_OUTPUT}`);
    const config = loadConfig({
      DATA_DIR: "data",
      WORK_DIR: "work",
      OPENCODE_MODEL: "test/model",
      OPENCODE_BIN: fakeBin,
    });
    writeCandidates(outDir, {
      generatedAt: NOW.toISOString(),
      goodFirst: [makeCandidate()],
      bounties: [],
    });
    const result = await runPlan(null, config, {
      outDir,
      now: NOW,
      client: makeClient({
        getIssueTimeline: async () => [
          {
            event: "cross-referenced",
            source: { issue: { pull_request: {}, state: "open", html_url: "https://github.com/acme/widget/pull/9" } },
          },
        ],
      }),
      log: () => {},
      cloneRepo: async () => {
        throw new Error("should not clone");
      },
    });
    expect(result.skipped).toBe(1);
    expect(result.planned).toBe(0);
    expect(result.results[0]?.blockers).toContain("existing-open-pr");
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(path.join(outDir, "plans/acme-widget-1.md"))).toBe(false);
  });

  test("records a failed run and writes no plan when opencode fails", async () => {
    const outDir = mkdtempSync(path.join(tmpdir(), "bc-plan-fail-"));
    const binDir = mkdtempSync(path.join(tmpdir(), "bc-plan-bin-"));
    const fakeBin = makeFakeOpencode(binDir, `echo "boom" >&2\nexit 3`);
    const config = loadConfig({
      DATA_DIR: "data",
      WORK_DIR: "work",
      OPENCODE_MODEL: "test/model",
      OPENCODE_BIN: fakeBin,
      PLAN_TIMEOUT_MINUTES: "1",
    });
    const result = await runPlan("acme/widget#3", config, {
      outDir,
      now: NOW,
      client: makeClient(),
      log: () => {},
      cloneRepo: async (_repo, _branch, workspace) => {
        mkdirSync(workspace, { recursive: true });
      },
    });
    expect(result.failed).toBe(1);
    expect(result.results[0]?.status).toBe("failed");
    expect(result.results[0]?.error).toContain("exited with code 3");
    expect(existsSync(path.join(outDir, "plans/acme-widget-3.md"))).toBe(false);
    const runsDir = path.join(outDir, "data/runs");
    expect(readdirSync(runsDir)).toHaveLength(1);
    const runFile = JSON.parse(readFileSync(path.join(runsDir, readdirSync(runsDir)[0] ?? ""), "utf8")) as { ok: boolean };
    expect(runFile.ok).toBe(false);
  });
});

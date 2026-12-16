import { describe, expect, test } from "bun:test";
import {
  renderDigest,
  renderFeed,
  renderPlanIndex,
  renderPlanMarkdown,
  statusLabel,
} from "../src/report.ts";
import type { Candidate, ScanOutput } from "../src/types.ts";

function candidate(overrides: Partial<Candidate> = {}): Candidate {
  return {
    url: "https://github.com/acme/widget/issues/1",
    number: 1,
    repo: "acme/widget",
    title: "Fix crash | on empty input",
    kind: "good-first",
    language: "TypeScript",
    labels: ["good first issue"],
    comments: 0,
    updatedAt: "2026-12-15T00:00:00Z",
    amountUsd: null,
    trust: 50,
    solvability: 80,
    score: 130,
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

const output: ScanOutput = {
  generatedAt: "2026-12-16T00:00:00.000Z",
  goodFirst: [
    candidate(),
    candidate({
      url: "https://github.com/acme/widget/issues/2",
      number: 2,
      title: "Claimed issue",
      solveReady: false,
      blockers: ["claimed-in-comments"],
    }),
  ],
  bounties: [
    candidate({
      url: "https://github.com/acme/widget/issues/3",
      number: 3,
      kind: "bounty",
      title: "Add feature",
      amountUsd: 430,
      plan: { path: "plans/acme-widget-3.md", generatedAt: "2026-12-16T00:00:00.000Z", model: "test/model" },
    }),
  ],
};

describe("report rendering", () => {
  test("statusLabel summarizes blockers or readiness", () => {
    expect(statusLabel(candidate())).toBe("ready");
    expect(statusLabel(candidate({ solveReady: false, blockers: [] }))).toBe("needs-review");
    expect(statusLabel(candidate({ solveReady: false, blockers: ["existing-open-pr", "claimed-in-comments"] }))).toBe(
      "blocked: existing-open-pr, claimed-in-comments",
    );
  });

  test("renderFeed includes sections, escaped titles, amounts, plan links and next steps", () => {
    const feed = renderFeed(output);
    expect(feed).toContain("# Bounty & contribution feed");
    expect(feed).toContain("Fix crash \\| on empty input");
    expect(feed).toContain("[plan](plans/acme-widget-3.md)");
    expect(feed).toContain("$430");
    expect(feed).toContain("blocked: claimed-in-comments");
    expect(feed).toContain("bun run plan --top 3");
    expect(feed).toContain("nothing is posted to other repos");
  });

  test("renderDigest lists top picks", () => {
    const digest = renderDigest(output);
    expect(digest).toContain("acme/widget");
    expect(digest).toContain("bun run plan");
    expect(digest).toContain("[plan](plans/acme-widget-3.md)");
  });

  test("renderPlanIndex renders sorted table", () => {
    const index = renderPlanIndex([
      {
        path: "plans/acme-widget-1.md",
        title: "Fix crash | empty",
        repo: "acme/widget",
        number: 1,
        kind: "good-first",
        model: "test/model",
        generatedAt: "2026-12-15T00:00:00.000Z",
      },
      {
        path: "plans/other-repo-2.md",
        title: "Second",
        repo: "other/repo",
        number: 2,
        kind: "bounty",
        model: "m",
        generatedAt: "2026-12-16T00:00:00.000Z",
      },
    ]);
    expect(index).toContain("# Implementation plans");
    expect(index).toContain("[acme-widget-1.md](acme-widget-1.md)");
    expect(index.indexOf("other/repo")).toBeLessThan(index.indexOf("acme/widget"));
  });

  test("renderPlanMarkdown contains metadata, analysis and manual next steps", () => {
    const markdown = renderPlanMarkdown({
      candidate: candidate(),
      analysis: "## Feasibility\nHigh confidence.",
      model: "test/model",
      generatedAt: "2026-12-16T00:00:00.000Z",
      planPath: "plans/acme-widget-1.md",
    });
    expect(markdown).toContain("# Plan: acme/widget#1");
    expect(markdown).toContain("## Evaluation and implementation plan");
    expect(markdown).toContain("High confidence.");
    expect(markdown).toContain("Nothing was posted, pushed, or commented on");
    expect(markdown).toContain("gh repo fork acme/widget --clone");
    expect(markdown).toContain("opencode \"Read the plan at ../plans/acme-widget-1.md");
  });
});

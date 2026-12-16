import type { Candidate, CandidateKind, ScanOutput } from "./types.ts";
import { escapeMdInline, escapeMdTable, truncate } from "./util.ts";

export function statusLabel(candidate: Candidate): string {
  if (candidate.blockers.length > 0) return `blocked: ${candidate.blockers.join(", ")}`;
  if (candidate.solveReady) return "ready";
  return "needs-review";
}

function planCell(candidate: Candidate): string {
  return candidate.plan ? `[plan](${candidate.plan.path})` : "-";
}

function amountCell(amount: number | null): string {
  return amount ? `$${Math.round(amount).toLocaleString("en-US")}` : "?";
}

export function renderFeed(output: ScanOutput): string {
  const lines: string[] = [];
  lines.push("# Bounty & contribution feed", "");
  lines.push(`_Updated ${output.generatedAt}_`, "");
  lines.push(
    `${output.goodFirst.length} approachable issues and ${output.bounties.length} bounties. ` +
      '"ready" means no blockers were detected and the solvability score passed the threshold; ' +
      "always verify manually and respect each project's rules.",
    "",
  );

  lines.push("## 1. Start here: good first issues", "");
  lines.push("Active, established repos; unassigned; low competition.", "");
  lines.push(
    "| # | Repo | Issue | Lang | Stars | Comments | Solvability | Status | Plan | Updated |",
    "|---|------|-------|------|-------|----------|-------------|--------|------|---------|",
  );
  for (const [index, candidate] of output.goodFirst.entries()) {
    lines.push(
      `| ${index + 1} | ${candidate.repo} | [${escapeMdTable(candidate.title, 70)}](${candidate.url}) | ` +
        `${candidate.language ?? "-"} | ${candidate.repoMeta.stars.toLocaleString("en-US")} | ` +
        `${candidate.comments} | ${candidate.solvability} | ${escapeMdTable(statusLabel(candidate), 60)} | ` +
        `${planCell(candidate)} | ${candidate.updatedAt.slice(0, 10)} |`,
    );
  }
  if (output.goodFirst.length === 0) {
    lines.push("| - | none found today | | | | | | | | |");
  }

  lines.push("", "## 2. Bounties", "");
  lines.push("Filtered for basic trust signals. Amounts come from issue text/labels and may be wrong.", "");
  lines.push(
    "| # | Amount | Repo | Issue | Stars | Comments | Solvability | Status | Plan | Updated |",
    "|---|--------|------|-------|-------|----------|-------------|--------|------|---------|",
  );
  for (const [index, candidate] of output.bounties.entries()) {
    lines.push(
      `| ${index + 1} | ${amountCell(candidate.amountUsd)} | ${candidate.repo} | ` +
        `[${escapeMdTable(candidate.title, 70)}](${candidate.url}) | ` +
        `${candidate.repoMeta.stars.toLocaleString("en-US")} | ${candidate.comments} | ` +
        `${candidate.solvability} | ${escapeMdTable(statusLabel(candidate), 60)} | ` +
        `${planCell(candidate)} | ${candidate.updatedAt.slice(0, 10)} |`,
    );
  }
  if (output.bounties.length === 0) {
    lines.push("| - | none passed the filters today | | | | | | | | |");
  }

  lines.push(
    "",
    "## Next steps",
    "",
    "Generate read-only implementation plans in this repo (nothing is posted to other repos):",
    "",
    "```bash",
    "bun run plan --top 3",
    "bun run plan https://github.com/owner/repo/issues/123",
    "```",
    "",
    "Plans are written to `plans/`. If one looks good, open your own OpenCode session and solve it yourself.",
    "",
  );
  return `${lines.join("\n")}\n`;
}

export function renderDigest(output: ScanOutput): string {
  const lines: string[] = [];
  lines.push(`Picks as of ${output.generatedAt}. Full list: BOUNTIES.md`, "");
  lines.push("**Start here (good first issues)**");
  const goodFirst = output.goodFirst.slice(0, 7);
  if (goodFirst.length === 0) lines.push("- none today");
  for (const candidate of goodFirst) {
    const marker = candidate.solveReady ? "ready" : statusLabel(candidate);
    const plan = candidate.plan ? ` — [plan](${candidate.plan.path})` : "";
    lines.push(
      `- ${candidate.repo} (${candidate.repoMeta.stars.toLocaleString("en-US")}★, solvability ${candidate.solvability}, ${marker}) — ${candidate.url}${plan}`,
    );
  }
  lines.push("", "**Bounties**");
  const bounties = output.bounties.slice(0, 5);
  if (bounties.length === 0) lines.push("- none passed the filters today");
  for (const candidate of bounties) {
    const plan = candidate.plan ? ` — [plan](${candidate.plan.path})` : "";
    lines.push(
      `- ${amountCell(candidate.amountUsd)} — ${candidate.repo} (solvability ${candidate.solvability}, ${statusLabel(candidate)}) — ${candidate.url}${plan}`,
    );
  }
  lines.push(
    "",
    "Use `bun run plan <issue-url>` to write an evaluation/plan in `plans/` before deciding whether to solve it yourself.",
    "",
  );
  return `${lines.join("\n")}\n`;
}

export interface PlanIndexEntry {
  path: string;
  title: string;
  repo: string;
  number: number;
  kind: CandidateKind;
  model: string;
  generatedAt: string;
}

export function renderPlanIndex(entries: PlanIndexEntry[]): string {
  const sorted = [...entries].sort((a, b) => b.generatedAt.localeCompare(a.generatedAt));
  const lines: string[] = [];
  lines.push("# Implementation plans", "");
  lines.push(
    "Read-only evaluations produced by OpenCode headless inside this repository. " +
      "Nothing here was posted, pushed, or commented on in the source repositories.",
    "",
  );
  lines.push("| Planned | Repo | Issue | Kind | Model | Plan |");
  lines.push("|---------|------|-------|------|-------|------|");
  if (sorted.length === 0) {
    lines.push("| - | none yet | | | | |");
  }
  for (const entry of sorted) {
    const file = entry.path.replace(/^plans\//, "");
    lines.push(
      `| ${entry.generatedAt.slice(0, 10)} | ${entry.repo} | [#${entry.number} ${escapeMdTable(entry.title, 55)}](https://github.com/${entry.repo}/issues/${entry.number}) | ` +
        `${entry.kind} | ${escapeMdInline(entry.model || "-", 45)} | [${file}](${file}) |`,
    );
  }
  lines.push(
    "",
    "Generate more with `bun run plan --top 3` or `bun run plan <issue-url>`.",
    "",
  );
  return `${lines.join("\n")}\n`;
}

export interface RenderPlanInput {
  candidate: Candidate;
  analysis: string;
  model: string;
  generatedAt: string;
  planPath: string;
}

export function renderPlanMarkdown(input: RenderPlanInput): string {
  const { candidate, analysis, model, generatedAt, planPath } = input;
  const repo = candidate.repo;
  const branchSlug = `fix/issue-${candidate.number}`;
  const lines: string[] = [];
  lines.push(`# Plan: ${repo}#${candidate.number} — ${candidate.title}`, "");
  lines.push(
    "> Generated by **bounty-copilot** with OpenCode headless, as a read-only evaluation. " +
      `Nothing was posted, pushed, or commented on in \`${repo}\`.`,
    "",
  );
  lines.push(`- **Issue:** ${candidate.url}`);
  lines.push(`- **Repo:** ${repo} (${candidate.repoMeta.stars.toLocaleString("en-US")}★, ${candidate.language ?? "unknown language"})`);
  lines.push(`- **Kind:** ${candidate.kind}`);
  if (candidate.amountUsd) lines.push(`- **Bounty (as parsed):** $${candidate.amountUsd.toLocaleString("en-US")}`);
  lines.push(`- **Scores:** trust ${candidate.trust} · solvability ${candidate.solvability} · total ${candidate.score}`);
  lines.push(`- **Status:** ${statusLabel(candidate)}`);
  lines.push(`- **Generated:** ${generatedAt}`);
  lines.push(`- **Model:** ${model || "(OpenCode default)"}`);
  lines.push(`- **Plan file:** \`${planPath}\``);
  lines.push("");

  lines.push("## Why this issue was picked", "");
  for (const reason of candidate.reasons.slice(0, 12)) {
    lines.push(`- ${escapeMdInline(reason, 220)}`);
  }
  if (candidate.blockers.length > 0) {
    lines.push("", "**Blockers to check before contributing:** " + candidate.blockers.join(", "));
  }
  lines.push("");

  lines.push("## Evaluation and implementation plan", "");
  lines.push(analysis.trim() || "_The model returned an empty plan._", "");

  lines.push("## If you decide to solve it yourself", "");
  lines.push("1. Read the project's `CONTRIBUTING.md`, check whether AI-assisted PRs are allowed, and claim/comment on the issue if the project expects it.");
  lines.push("2. Fork and clone the repo:");
  lines.push("");
  lines.push("```bash");
  lines.push(`gh repo fork ${repo} --clone`);
  lines.push(`cd ${repo.split("/")[1] ?? "repo"}`);
  lines.push(`git checkout -b ${branchSlug}`);
  lines.push("```");
  lines.push("");
  lines.push("3. Open your own interactive OpenCode session in that clone and point it at this plan:");
  lines.push("");
  lines.push("```bash");
  lines.push(`opencode "Read the plan at ../plans/${planPath.split("/").pop()} (from bounty-copilot) and implement it. Run the tests and keep the diff focused."`);
  lines.push("```");
  lines.push("");
  lines.push("4. Review the diff yourself, push to your fork, and open the PR when you are happy with it.");
  lines.push("");
  return lines.join("\n");
}

export function clipForPrompt(text: string, max: number): string {
  return truncate(text.trim(), max);
}

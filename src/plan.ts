import { mkdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import type { Config } from "./config.ts";
import { evaluateIssue, inferKind } from "./evaluate.ts";
import { runCommand } from "./exec.ts";
import { GitHubClient, type GitHubApi } from "./github.ts";
import { runOpencode, type OpencodeRunResult } from "./opencode.ts";
import { buildPlanPrompt } from "./prompt.ts";
import { extractBountyAmount, sortCandidates } from "./rank.ts";
import {
  renderDigest,
  renderFeed,
  renderPlanIndex,
  renderPlanMarkdown,
  type PlanIndexEntry,
} from "./report.ts";
import type {
  Candidate,
  IssueComment,
  NormalizedIssue,
  RepoMeta,
  ScanOutput,
} from "./types.ts";
import { errorMessage, slugify } from "./util.ts";

export interface IssueRef {
  repo: string;
  number: number;
}

export function parseIssueRef(input: string): IssueRef | null {
  const trimmed = input.trim();
  const urlMatch = trimmed.match(
    /^(?:https?:\/\/)?(?:www\.)?github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/issues\/(\d+)(?:[/?#].*)?$/i,
  );
  if (urlMatch) {
    const owner = urlMatch[1];
    const repo = urlMatch[2];
    const number = urlMatch[3];
    if (!owner || !repo || !number) return null;
    return { repo: `${owner}/${repo}`, number: Number.parseInt(number, 10) };
  }
  const shortMatch = trimmed.match(/^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)$/);
  if (shortMatch) {
    const repo = shortMatch[1];
    const number = shortMatch[2];
    if (!repo || !number) return null;
    return { repo, number: Number.parseInt(number, 10) };
  }
  return null;
}

export function planRelativePath(repo: string, number: number): string {
  const owner = repo.split("/")[0] ?? "repo";
  const name = repo.split("/")[1] ?? "repo";
  return `plans/${slugify(owner)}-${slugify(name)}-${number}.md`;
}

async function readJsonFile<T>(filePath: string): Promise<T | null> {
  try {
    const text = await readFile(filePath, "utf8");
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

async function writeJsonFile(filePath: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await Bun.write(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

function looksLikeScanOutput(value: unknown): value is ScanOutput {
  if (!value || typeof value !== "object") return false;
  const obj = value as Partial<ScanOutput>;
  return Array.isArray(obj.goodFirst) && Array.isArray(obj.bounties);
}

export interface PlanOptions {
  top?: number;
  outDir?: string;
  client?: GitHubApi;
  now?: Date;
  force?: boolean;
  log?: (message: string) => void;
  opencodeRunner?: typeof runOpencode;
  cloneRepo?: (repo: string, defaultBranch: string, workspace: string, log: (message: string) => void) => Promise<void>;
}

export interface PlanRunResult {
  ok: boolean;
  status: "planned" | "failed" | "skipped";
  issueUrl: string;
  repo: string;
  number: number;
  title: string;
  planPath?: string;
  model: string;
  durationMs?: number;
  error?: string;
  blockers?: string[];
}

export interface RunPlanResult {
  results: PlanRunResult[];
  planned: number;
  failed: number;
  skipped: number;
}

interface FreshIssueBundle {
  issue: NormalizedIssue;
  repoMeta: RepoMeta;
  comments: IssueComment[];
  candidate: Candidate;
}

async function fetchFreshCandidate(
  client: GitHubApi,
  repo: string,
  number: number,
  config: Config,
  now: Date,
  hint?: { kind?: Candidate["kind"]; amountUsd?: number | null },
): Promise<FreshIssueBundle> {
  const issueData = await client.getIssue(repo, number);
  const repoMeta = await client.getRepo(repo);
  const issue: NormalizedIssue = { ...issueData, language: repoMeta.language };
  const comments = issue.commentsCount > 0 ? await client.getIssueComments(repo, number).catch(() => []) : [];
  const kind = hint?.kind ?? inferKind(issue.labels, issue.title, issue.body);
  const amountUsd =
    hint?.amountUsd !== undefined && hint.amountUsd !== null
      ? hint.amountUsd
      : kind === "bounty"
        ? extractBountyAmount(issue.title, issue.labels, issue.body)
        : null;
  const candidate = await evaluateIssue(client, issue, repoMeta, kind, amountUsd, config, now, { comments });
  return { issue, repoMeta, comments, candidate };
}

async function cloneShallow(repo: string, defaultBranch: string, workspace: string, log: (message: string) => void): Promise<void> {
  await mkdir(path.dirname(workspace), { recursive: true });
  const url = `https://github.com/${repo}.git`;
  const args = ["clone", "--depth", "1", "--quiet", "--branch", defaultBranch, url, workspace];
  let result = await runCommand("git", args, { timeoutMs: 180_000 });
  if (result.code !== 0) {
    log(`shallow clone with branch ${defaultBranch} failed, retrying default clone`);
    await rm(workspace, { recursive: true, force: true });
    result = await runCommand("git", ["clone", "--depth", "1", "--quiet", url, workspace], { timeoutMs: 180_000 });
  }
  if (result.code !== 0) {
    throw new Error(`git clone failed for ${repo}: ${(result.stderr || result.stdout).trim().slice(0, 400)}`);
  }
}

async function deleteDirectoryIfExists(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true }).catch(() => {});
}

export async function runPlan(
  input: string | null,
  config: Config,
  options: PlanOptions = {},
): Promise<RunPlanResult> {
  const outDir = options.outDir ?? process.cwd();
  const log = options.log ?? (() => {});
  const now = options.now ?? new Date();
  const client =
    options.client ??
    new GitHubClient({
      token: config.githubToken,
      apiBase: config.apiBase,
      searchDelayMs: config.searchDelayMs,
    });
  const opencodeRunner = options.opencodeRunner ?? runOpencode;
  const cloneRepo = options.cloneRepo ?? cloneShallow;
  const candidatesPath = path.join(outDir, config.dataDir, "candidates.json");
  const plansIndexPath = path.join(outDir, config.dataDir, "plans.json");
  const plansDir = path.join(outDir, "plans");
  const runsDir = path.join(outDir, config.dataDir, "runs");

  const scanOutput = await readJsonFile<ScanOutput>(candidatesPath);
  const scanData = looksLikeScanOutput(scanOutput) ? scanOutput : null;
  const previousIndex = (await readJsonFile<PlanIndexEntry[]>(plansIndexPath)) ?? [];
  const plannedKeys = new Set<string>();
  for (const entry of previousIndex) {
    if (entry && typeof entry.repo === "string" && typeof entry.number === "number") {
      plannedKeys.add(`${entry.repo.toLowerCase()}#${entry.number}`);
    }
  }

  const results: PlanRunResult[] = [];
  const toPlan: Array<{ repo: string; number: number; hint?: { kind: Candidate["kind"]; amountUsd: number | null }; title?: string }> = [];

  if (input) {
    const ref = parseIssueRef(input);
    if (!ref) {
      const message = `Invalid issue reference: ${input}. Use a GitHub issue URL or owner/repo#123.`;
      return {
        results: [{ ok: false, status: "failed", issueUrl: input, repo: "", number: 0, title: "", model: config.model || "opencode-default", error: message }],
        planned: 0,
        failed: 1,
        skipped: 0,
      };
    }
    toPlan.push({ repo: ref.repo, number: ref.number });
  } else {
    const top = options.top ?? config.planTop;
    if (top <= 0) {
      log("Plan top is 0; nothing to plan.");
      return { results: [], planned: 0, failed: 0, skipped: 0 };
    }
    if (!scanData) {
      const message = `No scan data found at ${candidatesPath}. Run "bun run scan" first.`;
      return {
        results: [{ ok: false, status: "failed", issueUrl: "", repo: "", number: 0, title: "", model: config.model || "opencode-default", error: message }],
        planned: 0,
        failed: 1,
        skipped: 0,
      };
    }
    const all = sortCandidates(
      [...scanData.goodFirst, ...scanData.bounties].filter((candidate) => candidate.solveReady),
    );
    for (const candidate of all) {
      const key = `${candidate.repo.toLowerCase()}#${candidate.number}`;
      if (!options.force && (candidate.plan || plannedKeys.has(key))) continue;
      toPlan.push({
        repo: candidate.repo,
        number: candidate.number,
        hint: { kind: candidate.kind, amountUsd: candidate.amountUsd },
        title: candidate.title,
      });
      if (toPlan.length >= top) break;
    }
    if (toPlan.length === 0) {
      log("No unplanned solve-ready candidates found. Run scan or pass an issue URL explicitly.");
      return { results: [], planned: 0, failed: 0, skipped: 0 };
    }
  }

  const indexByPath = new Map<string, PlanIndexEntry>();
  for (const entry of previousIndex) {
    if (entry && typeof entry.path === "string") indexByPath.set(entry.path, entry);
  }

  let scanDataChanged = false;

  for (const target of toPlan) {
    const started = Date.now();
    const modelLabel = config.model || "opencode-default";
    let workspace = "";
    try {
      log(`Analyzing ${target.repo}#${target.number}...`);
      const fresh = await fetchFreshCandidate(client, target.repo, target.number, config, now, target.hint);
      const { issue, repoMeta, comments, candidate } = fresh;
      const issueUrl = issue.url || `https://github.com/${target.repo}/issues/${target.number}`;
      const title = issue.title || target.title || "";

      if (issue.isPullRequest || issue.state !== "open") {
        const reason = issue.isPullRequest ? "target is a pull request, not an issue" : `issue is ${issue.state}`;
        results.push({
          ok: false,
          status: "failed",
          issueUrl,
          repo: target.repo,
          number: target.number,
          title,
          model: modelLabel,
          error: reason,
        });
        continue;
      }
      if (!input && candidate.blockers.length > 0) {
        log(`Skipping ${issueUrl}: fresh blockers (${candidate.blockers.join(", ")})`);
        results.push({
          ok: true,
          status: "skipped",
          issueUrl,
          repo: target.repo,
          number: target.number,
          title,
          model: modelLabel,
          blockers: candidate.blockers,
        });
        continue;
      }

      const relPath = planRelativePath(target.repo, target.number);
      const absPlanPath = path.join(outDir, relPath);
      workspace = path.join(outDir, config.workDir, `plan-${slugify(target.repo)}-${target.number}-${Date.now()}`);
      await cloneRepo(target.repo, repoMeta.defaultBranch, workspace, log);

      const prompt = buildPlanPrompt({ issue, comments, repoMeta });
      const run = await opencodeRunner({
        bin: config.opencodeBin,
        dir: workspace,
        prompt,
        ...(config.model ? { model: config.model } : {}),
        ...(config.planAgent ? { agent: config.planAgent } : {}),
        title: `bounty-copilot plan: ${target.repo}#${target.number}`,
        timeoutMs: config.planTimeoutMs,
      });

      await writeJsonFile(path.join(runsDir, `plan-${slugify(target.repo)}-${target.number}-${Date.now()}.json`), {
        generatedAt: now.toISOString(),
        issueUrl,
        repo: target.repo,
        number: target.number,
        model: modelLabel,
        agent: config.planAgent,
        ok: run.ok,
        exitCode: run.exitCode,
        durationMs: run.durationMs,
        timedOut: run.timedOut,
        sessionId: run.sessionId,
        error: run.error ?? null,
        analysis: run.text,
      });

      if (!run.ok) {
        results.push({
          ok: false,
          status: "failed",
          issueUrl,
          repo: target.repo,
          number: target.number,
          title,
          model: modelLabel,
          durationMs: run.durationMs,
          error: run.error ?? "opencode failed",
        });
        if (!input) break; // Likely a config/model problem; don't repeat it.
        continue;
      }
      if (!run.text.trim()) {
        results.push({
          ok: false,
          status: "failed",
          issueUrl,
          repo: target.repo,
          number: target.number,
          title,
          model: modelLabel,
          durationMs: run.durationMs,
          error: "opencode returned an empty plan",
        });
        if (!input) break;
        continue;
      }

      const generatedAt = now.toISOString();
      candidate.plan = { path: relPath, generatedAt, model: modelLabel };
      const markdown = renderPlanMarkdown({
        candidate,
        analysis: run.text,
        model: config.model,
        generatedAt,
        planPath: relPath,
      });
      await mkdir(path.dirname(absPlanPath), { recursive: true });
      await Bun.write(absPlanPath, markdown);

      indexByPath.set(relPath, {
        path: relPath,
        title,
        repo: target.repo,
        number: target.number,
        kind: candidate.kind,
        model: modelLabel,
        generatedAt,
      });

      if (scanData) {
        const apply = (list: Candidate[]) => {
          for (const item of list) {
            if (item.url === issueUrl) {
              item.plan = candidate.plan;
              scanDataChanged = true;
            }
          }
        };
        apply(scanData.goodFirst);
        apply(scanData.bounties);
      }

      log(`Wrote ${relPath} (${run.durationMs}ms, agent=${config.planAgent || "default"})`);
      results.push({
        ok: true,
        status: "planned",
        issueUrl,
        repo: target.repo,
        number: target.number,
        title,
        planPath: relPath,
        model: modelLabel,
        durationMs: Date.now() - started,
      });
    } catch (error) {
      results.push({
        ok: false,
        status: "failed",
        issueUrl: "",
        repo: target.repo,
        number: target.number,
        title: target.title ?? "",
        model: config.model || "opencode-default",
        durationMs: Date.now() - started,
        error: errorMessage(error),
      });
      // Per-issue failures (fetch/clone/etc.) shouldn't stop planning the next candidate.
    } finally {
      if (workspace && !config.keepWorkspace) await deleteDirectoryIfExists(workspace);
      else if (workspace) log(`Kept workspace at ${workspace}`);
    }
  }

  const planned = results.filter((result) => result.status === "planned").length;
  const failed = results.filter((result) => result.status === "failed").length;
  const skipped = results.filter((result) => result.status === "skipped").length;

  if (planned > 0) {
    const entries = [...indexByPath.values()];
    await mkdir(plansDir, { recursive: true });
    await writeJsonFile(plansIndexPath, entries);
    await Bun.write(path.join(plansDir, "README.md"), renderPlanIndex(entries));
    if (scanData && scanDataChanged) {
      await writeJsonFile(candidatesPath, scanData);
      await Bun.write(path.join(outDir, "BOUNTIES.md"), renderFeed(scanData));
      await Bun.write(path.join(outDir, "digest.md"), renderDigest(scanData));
    }
  }

  return { results, planned, failed, skipped };
}

export type { OpencodeRunResult };

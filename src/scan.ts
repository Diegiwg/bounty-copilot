import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { Config } from "./config.ts";
import { evaluateIssue } from "./evaluate.ts";
import { GitHubClient, type GitHubApi, normalizeIssue } from "./github.ts";
import {
  analyzeBody,
  capPerRepo,
  evaluateCandidate,
  extractBountyAmount,
  healthy,
  isRepoAllowed,
  sortCandidates,
} from "./rank.ts";
import { renderDigest, renderFeed } from "./report.ts";
import type {
  Candidate,
  CandidateKind,
  NormalizedIssue,
  RepoMeta,
  ScanOutput,
  ScanResult,
} from "./types.ts";
import { daysBetween, errorMessage } from "./util.ts";

export function buildQueries(config: Config, kind: CandidateKind, now: Date): string[] {
  const since = new Date(now.getTime() - config.maxIssueAgeDays * 86_400_000).toISOString().slice(0, 10);
  const base = `is:issue is:open no:assignee archived:false updated:>${since}`;
  const templates =
    kind === "good-first"
      ? [
          `${base} label:"good first issue" comments:<5`,
          `${base} label:"help wanted" label:"good first issue" comments:<5`,
          `${base} label:"good-first-issue" comments:<5`,
        ]
      : [
          `${base} label:bounty`,
          `${base} label:algora`,
          `${base} label:"💎 Bounty"`,
          `${base} "/bounty" in:comments`,
        ];
  if (config.languages.length === 0) return templates;
  return templates.flatMap((query) => config.languages.map((lang) => `${query} language:${lang}`));
}

async function collectIssues(
  client: GitHubApi,
  queries: string[],
  log: (message: string) => void,
): Promise<NormalizedIssue[]> {
  const seen = new Set<string>();
  const issues: NormalizedIssue[] = [];
  for (const query of queries) {
    let items: unknown[];
    try {
      items = await client.searchIssues(query);
    } catch (error) {
      log(`search failed for ${query}: ${errorMessage(error)}`);
      continue;
    }
    for (const raw of items) {
      const issue = normalizeIssue(raw);
      if (!issue.url || !issue.repo || issue.number === 0) continue;
      if (issue.isPullRequest || issue.state !== "open" || issue.assignees.length > 0) continue;
      if (seen.has(issue.url)) continue;
      seen.add(issue.url);
      issues.push(issue);
    }
  }
  return issues;
}

interface PoolItem {
  issue: NormalizedIssue;
  repoMeta: RepoMeta;
  kind: CandidateKind;
  amountUsd: number | null;
  cheapScore: number;
}

async function buildShortlist(
  client: GitHubApi,
  config: Config,
  kind: CandidateKind,
  now: Date,
  log: (message: string) => void,
): Promise<PoolItem[]> {
  const queries = buildQueries(config, kind, now);
  const collected = await collectIssues(client, queries, log);

  const bountyCountByRepo = new Map<string, number>();
  if (kind === "bounty") {
    for (const issue of collected) {
      const key = issue.repo.toLowerCase();
      bountyCountByRepo.set(key, (bountyCountByRepo.get(key) ?? 0) + 1);
    }
  }

  const pool: PoolItem[] = [];
  for (const issue of collected) {
    if (!isRepoAllowed(issue.repo, config)) continue;
    if (kind === "bounty" && (bountyCountByRepo.get(issue.repo.toLowerCase()) ?? 0) > config.maxBountiesPerRepo) {
      continue; // Flooded with bounties: classic spam signal.
    }
    let repoMeta: RepoMeta;
    try {
      repoMeta = await client.getRepo(issue.repo);
    } catch (error) {
      log(`repo lookup failed for ${issue.repo}: ${errorMessage(error)}`);
      continue;
    }
    if (!healthy(repoMeta, config, kind)) continue;

    const amountUsd = kind === "bounty" ? extractBountyAmount(issue.title, issue.labels, issue.body) : null;
    if (kind === "bounty" && amountUsd !== null && amountUsd > config.maxPlausibleBounty) continue;
    if (kind === "bounty") {
      const hasBountyLabel = issue.labels.some((label) => /bounty|algora|💎/i.test(label));
      if (amountUsd === null && !hasBountyLabel) continue; // Likely a false positive from the "/bounty" search.
    }

    issue.language = repoMeta.language;
    const body = analyzeBody(issue.body);
    const cheap = evaluateCandidate(
      {
        issue,
        repoMeta,
        kind,
        amountUsd,
        signals: {
          claimed: false,
          claimEvidence: null,
          linkedOpenPr: null,
          aiPolicy: null,
          hasRepro: body.hasRepro,
          hasCodeBlock: body.hasCodeBlock,
          freshDays: Math.max(0, daysBetween(now, issue.updatedAt)),
          bodyLength: issue.body.trim().length,
        },
      },
      config,
      now,
    );
    pool.push({ issue, repoMeta, kind, amountUsd, cheapScore: cheap.score });
  }

  const limit = kind === "good-first" ? config.maxGoodFirst : config.maxBounties;
  const poolSize = Math.max(limit * 2 + 5, limit);
  const sortedPool = [...pool].sort((a, b) => {
    if (b.cheapScore !== a.cheapScore) return b.cheapScore - a.cheapScore;
    return a.issue.url.localeCompare(b.issue.url);
  });
  return capPoolPerRepo(sortedPool, config.perRepoCap).slice(0, poolSize);
}

function capPoolPerRepo(items: PoolItem[], cap: number): PoolItem[] {
  const counts = new Map<string, number>();
  const result: PoolItem[] = [];
  for (const item of items) {
    const key = item.issue.repo.toLowerCase();
    const count = counts.get(key) ?? 0;
    counts.set(key, count + 1);
    if (count < cap) result.push(item);
  }
  return result;
}

async function finalizeKind(
  client: GitHubApi,
  config: Config,
  kind: CandidateKind,
  now: Date,
  log: (message: string) => void,
): Promise<Candidate[]> {
  const shortlist = await buildShortlist(client, config, kind, now, log);
  const rows: Candidate[] = [];
  for (const item of shortlist) {
    try {
      const candidate = await evaluateIssue(
        client,
        item.issue,
        item.repoMeta,
        kind,
        item.amountUsd,
        config,
        now,
      );
      rows.push(candidate);
    } catch (error) {
      log(`evaluation failed for ${item.issue.url}: ${errorMessage(error)}`);
    }
  }
  const limit = kind === "good-first" ? config.maxGoodFirst : config.maxBounties;
  return capPerRepo(sortCandidates(rows), config.perRepoCap).slice(0, limit);
}

export interface ScanDeps {
  client?: GitHubApi;
  now?: Date;
  outDir?: string;
  log?: (message: string) => void;
}

async function loadExistingPlans(filePath: string): Promise<Map<string, NonNullable<Candidate["plan"]>>> {
  const plans = new Map<string, NonNullable<Candidate["plan"]>>();
  try {
    const raw = JSON.parse(await readFile(filePath, "utf8")) as unknown;
    if (!Array.isArray(raw)) return plans;
    for (const entry of raw) {
      if (!entry || typeof entry !== "object") continue;
      const item = entry as { path?: unknown; repo?: unknown; number?: unknown; generatedAt?: unknown; model?: unknown };
      if (typeof item.path !== "string" || typeof item.repo !== "string" || typeof item.number !== "number") continue;
      plans.set(`${item.repo.toLowerCase()}#${item.number}`, {
        path: item.path,
        generatedAt: typeof item.generatedAt === "string" ? item.generatedAt : "",
        model: typeof item.model === "string" ? item.model : "",
      });
    }
  } catch {
    // No previous plan index yet.
  }
  return plans;
}

export async function runScan(config: Config, deps: ScanDeps = {}): Promise<ScanResult> {
  const client = deps.client ?? new GitHubClient({
    token: config.githubToken,
    apiBase: config.apiBase,
    searchDelayMs: config.searchDelayMs,
  });
  const now = deps.now ?? new Date();
  const outDir = deps.outDir ?? process.cwd();
  const log = deps.log ?? (() => {});

  const goodFirst = await finalizeKind(client, config, "good-first", now, log);
  const rawBounties = config.maxBounties > 0
    ? await finalizeKind(client, config, "bounty", now, log)
    : [];
  const goodFirstUrls = new Set(goodFirst.map((candidate) => candidate.url));
  const bounties = rawBounties.filter((candidate) => !goodFirstUrls.has(candidate.url));

  const existingPlans = await loadExistingPlans(path.join(outDir, config.dataDir, "plans.json"));
  if (existingPlans.size > 0) {
    for (const candidate of [...goodFirst, ...bounties]) {
      const existing = existingPlans.get(`${candidate.repo.toLowerCase()}#${candidate.number}`);
      if (existing) candidate.plan = existing;
    }
  }

  const output: ScanOutput = {
    generatedAt: now.toISOString(),
    goodFirst,
    bounties,
  };

  const feedPath = path.join(outDir, "BOUNTIES.md");
  const digestPath = path.join(outDir, "digest.md");
  const jsonPath = path.join(outDir, config.dataDir, "candidates.json");

  await mkdir(path.dirname(jsonPath), { recursive: true });
  await Bun.write(feedPath, renderFeed(output));
  await Bun.write(digestPath, renderDigest(output));
  await Bun.write(jsonPath, `${JSON.stringify(output, null, 2)}\n`);

  log(
    `wrote ${goodFirst.length} good-first issues and ${bounties.length} bounties to ${feedPath}`,
  );

  return {
    ...output,
    outDir,
    files: { feed: feedPath, digest: digestPath, json: jsonPath },
  };
}

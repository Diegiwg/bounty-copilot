import { parseIntEnv, parseList } from "./util.ts";

export interface Config {
  githubToken: string;
  apiBase: string;
  languages: string[];
  maxGoodFirst: number;
  maxBounties: number;
  maxIssueAgeDays: number;
  minStarsGoodFirst: number;
  minStarsBounty: number;
  minRepoAgeDays: number;
  maxPushAgeDays: number;
  maxPlausibleBounty: number;
  maxBountiesPerRepo: number;
  perRepoCap: number;
  blocklist: string[];
  allowlist: string[];
  searchDelayMs: number;
  minSolveSolvability: number;
  dataDir: string;
  workDir: string;
  opencodeBin: string;
  model: string;
  planAgent: string;
  planTop: number;
  planTimeoutMs: number;
  keepWorkspace: boolean;
}

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const planMinutes = parseIntEnv(env.PLAN_TIMEOUT_MINUTES, 15, { min: 1, max: 240 });
  return {
    githubToken: env.GITHUB_TOKEN || env.GH_TOKEN || "",
    apiBase: (env.GITHUB_API_URL || "https://api.github.com").replace(/\/+$/, ""),
    languages: parseList(env.LANGS).map((lang) => lang.toLowerCase()),
    maxGoodFirst: parseIntEnv(env.MAX_GOOD_FIRST, 12, { min: 1, max: 100 }),
    maxBounties: parseIntEnv(env.MAX_BOUNTIES, 10, { min: 0, max: 100 }),
    maxIssueAgeDays: parseIntEnv(env.MAX_ISSUE_AGE_DAYS, 45, { min: 1, max: 365 }),
    minStarsGoodFirst: parseIntEnv(env.MIN_STARS_GOOD_FIRST, 100, { min: 0 }),
    minStarsBounty: parseIntEnv(env.MIN_STARS_BOUNTY, 50, { min: 0 }),
    minRepoAgeDays: parseIntEnv(env.MIN_REPO_AGE_DAYS, 90, { min: 0 }),
    maxPushAgeDays: parseIntEnv(env.MAX_PUSH_AGE_DAYS, 30, { min: 0 }),
    maxPlausibleBounty: parseIntEnv(env.MAX_PLAUSIBLE_BOUNTY, 3000, { min: 0 }),
    maxBountiesPerRepo: parseIntEnv(env.MAX_BOUNTIES_PER_REPO, 8, { min: 1 }),
    perRepoCap: parseIntEnv(env.PER_REPO_CAP, 3, { min: 1 }),
    blocklist: parseList(env.REPO_BLOCKLIST || env.BLOCKLIST).map((repo) => repo.toLowerCase()),
    allowlist: parseList(env.REPO_ALLOWLIST).map((repo) => repo.toLowerCase()),
    searchDelayMs: parseIntEnv(env.SEARCH_DELAY_MS, 1500, { min: 0, max: 60_000 }),
    minSolveSolvability: parseIntEnv(env.MIN_SOLVE_SOLVABILITY, 45, { min: 0, max: 100 }),
    dataDir: env.DATA_DIR || "data",
    workDir: env.WORK_DIR || ".work",
    opencodeBin: env.OPENCODE_BIN || "opencode",
    model: env.OPENCODE_MODEL || "",
    planAgent: env.PLAN_AGENT || "plan",
    planTop: parseIntEnv(env.PLAN_TOP, 3, { min: 0, max: 50 }),
    planTimeoutMs: planMinutes * 60_000,
    keepWorkspace: (env.KEEP_WORKSPACE || "").toLowerCase() === "true",
  };
}

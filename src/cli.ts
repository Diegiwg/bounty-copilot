#!/usr/bin/env bun
import { loadConfig, type Config } from "./config.ts";
import { runCommand } from "./exec.ts";
import { runPlan, parseIssueRef } from "./plan.ts";
import { runScan } from "./scan.ts";
import { parseList } from "./util.ts";

const HELP = `bounty-copilot — find approachable issues and plan them in your own repo

Usage:
  bun run src/cli.ts scan [options]
  bun run src/cli.ts plan [issue-url|owner/repo#123] [options]
  bun run src/cli.ts doctor
  bun run src/cli.ts help

Commands:
  scan     Search GitHub, filter/rank issues, write BOUNTIES.md, digest.md and data/candidates.json
  plan     Use OpenCode headless (read-only) to evaluate an issue and write plans/<repo>-<n>.md
           With no issue argument, plans the top unplanned solve-ready candidates from data/candidates.json
  doctor   Check local tooling (bun, git, opencode) and relevant environment variables
  help     Show this message

Scan options:
  --out <dir>          Directory for generated files (default: current directory)
  --languages <list>   Comma-separated languages, e.g. python,typescript
  --max-first <n>      Max good-first-issue rows
  --max-bounty <n>     Max bounty rows (0 disables bounty queries)

Plan options:
  --top <n>            How many top candidates to plan when no issue argument is given
  --out <dir>          Directory containing data/candidates.json and plans/ (default: current directory)
  --model <model>      OpenCode model, e.g. provider/model
  --agent <name>       OpenCode agent (default: plan, read-only)
  --force              Re-plan candidates that already have a plan
  --keep-workspace     Keep the temporary clone under .work/ for debugging

Environment:
  GITHUB_TOKEN         GitHub token (optional, strongly recommended for scan)
  OPENCODE_MODEL       Model passed to OpenCode (optional if OpenCode has a default)
  LANGS, MAX_GOOD_FIRST, MAX_BOUNTIES, REPO_ALLOWLIST, REPO_BLOCKLIST, PLAN_TOP, PLAN_AGENT,
  PLAN_TIMEOUT_MINUTES, OPENCODE_BIN, DATA_DIR, WORK_DIR, KEEP_WORKSPACE
  See .env.example and README.md for the full list.
`;

interface ParsedFlags {
  positional: string[];
  values: Map<string, string>;
  flags: Set<string>;
  errors: string[];
}

function parseFlags(argv: string[], valueFlags: string[], boolFlags: string[]): ParsedFlags {
  const valueSet = new Set(valueFlags);
  const boolSet = new Set(boolFlags);
  const parsed: ParsedFlags = {
    positional: [],
    values: new Map(),
    flags: new Set(),
    errors: [],
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === undefined) continue;
    if (arg === "--") {
      parsed.positional.push(...argv.slice(index + 1));
      break;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
      const inlineValue = eq === -1 ? undefined : arg.slice(eq + 1);
      if (boolSet.has(name)) {
        if (inlineValue !== undefined) {
          parsed.flags.add(name);
        } else {
          parsed.flags.add(name);
        }
        continue;
      }
      if (valueSet.has(name)) {
        const value = inlineValue ?? argv[index + 1];
        if (value === undefined || (inlineValue === undefined && value.startsWith("--"))) {
          parsed.errors.push(`Missing value for --${name}`);
          continue;
        }
        parsed.values.set(name, value);
        if (inlineValue === undefined) index += 1;
        continue;
      }
      parsed.errors.push(`Unknown option: --${name}`);
      continue;
    }
    parsed.positional.push(arg);
  }
  return parsed;
}

function parsePositiveInt(value: string | undefined, name: string, errors: string[]): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed < 0) {
    errors.push(`Invalid integer for --${name}: ${value}`);
    return undefined;
  }
  return parsed;
}

function applyConfigOverrides(config: Config, values: Map<string, string>): Config {
  const next = { ...config };
  const languages = values.get("languages");
  if (languages !== undefined) next.languages = parseList(languages).map((lang) => lang.toLowerCase());
  const maxFirst = values.get("max-first");
  if (maxFirst !== undefined) next.maxGoodFirst = Math.max(1, Number.parseInt(maxFirst, 10));
  const maxBounty = values.get("max-bounty");
  if (maxBounty !== undefined) next.maxBounties = Math.max(0, Number.parseInt(maxBounty, 10));
  const model = values.get("model");
  if (model !== undefined) next.model = model;
  const agent = values.get("agent");
  if (agent !== undefined) next.planAgent = agent;
  const top = values.get("top");
  if (top !== undefined) next.planTop = Math.max(0, Number.parseInt(top, 10));
  return next;
}

async function commandScan(argv: string[]): Promise<number> {
  const parsed = parseFlags(argv, ["out", "languages", "max-first", "max-bounty"], []);
  if (parsed.errors.length > 0) {
    for (const error of parsed.errors) console.error(error);
    return 2;
  }
  if (parsed.positional.length > 0) {
    console.error(`Unexpected argument for scan: ${parsed.positional[0]}`);
    return 2;
  }
  for (const key of ["max-first", "max-bounty"]) {
    if (parsed.values.has(key)) {
      const value = parsed.values.get(key);
      if (value === undefined || !/^\d+$/.test(value)) {
        console.error(`Invalid integer for --${key}: ${value}`);
        return 2;
      }
    }
  }
  const config = applyConfigOverrides(loadConfig(), parsed.values);
  const outDir = parsed.values.get("out");
  const log = (message: string) => console.log(`[scan] ${message}`);
  const result = await runScan(config, { ...(outDir ? { outDir } : {}), log });
  console.log(
    `[scan] done: ${result.goodFirst.length} good-first issues, ${result.bounties.length} bounties -> ${result.files.feed}`,
  );
  return 0;
}

async function commandPlan(argv: string[]): Promise<number> {
  const parsed = parseFlags(
    argv,
    ["top", "out", "model", "agent"],
    ["force", "keep-workspace"],
  );
  if (parsed.errors.length > 0) {
    for (const error of parsed.errors) console.error(error);
    return 2;
  }
  if (parsed.positional.length > 1) {
    console.error(`Expected at most one issue reference, got: ${parsed.positional.join(" ")}`);
    return 2;
  }
  if (parsed.values.has("top") && !/^\d+$/.test(parsed.values.get("top") ?? "")) {
    console.error(`Invalid integer for --top: ${parsed.values.get("top")}`);
    return 2;
  }
  const input = parsed.positional[0] ?? null;
  if (input !== null && !parseIssueRef(input)) {
    console.error(`Invalid issue reference: ${input}`);
    console.error("Use a GitHub issue URL (https://github.com/owner/repo/issues/123) or owner/repo#123.");
    return 2;
  }
  const config = applyConfigOverrides(loadConfig(), parsed.values);
  if (parsed.flags.has("keep-workspace")) config.keepWorkspace = true;
  const top = parsePositiveInt(parsed.values.get("top"), "top", parsed.errors);
  const outDir = parsed.values.get("out");
  const log = (message: string) => console.log(`[plan] ${message}`);

  const result = await runPlan(input, config, {
    ...(top !== undefined ? { top } : {}),
    ...(outDir ? { outDir } : {}),
    force: parsed.flags.has("force"),
    log,
  });

  for (const entry of result.results) {
    const label = entry.issueUrl || `${entry.repo}#${entry.number}`;
    if (entry.status === "planned") {
      console.log(`[plan] planned ${label} -> ${entry.planPath}`);
    } else if (entry.status === "skipped") {
      console.log(`[plan] skipped ${label} (${entry.blockers?.join(", ") || "already planned"})`);
    } else {
      console.error(`[plan] failed ${label}: ${entry.error ?? "unknown error"}`);
    }
  }
  return result.failed > 0 ? 1 : 0;
}

async function commandDoctor(): Promise<number> {
  const config = loadConfig();
  let failures = 0;
  console.log(`bounty-copilot doctor (bun ${Bun.version})`);

  const git = await runCommand("git", ["--version"], { timeoutMs: 10_000 });
  if (git.code === 0) console.log(`[ok]   git: ${git.stdout.trim()}`);
  else {
    console.log(`[fail] git not runnable: ${(git.stderr || git.stdout).trim() || "not found"}`);
    failures += 1;
  }

  const opencode = await runCommand(config.opencodeBin, ["--version"], { timeoutMs: 20_000 });
  if (opencode.code === 0) {
    console.log(`[ok]   opencode: ${(opencode.stdout || opencode.stderr).trim()}`);
  } else {
    console.log(`[fail] opencode (${config.opencodeBin}) not runnable: ${(opencode.stderr || opencode.stdout).trim() || "not found"}`);
    failures += 1;
  }

  if (config.githubToken) console.log("[ok]   GitHub token: configured");
  else console.log("[warn] GitHub token: not set (public API works with low rate limits; set GITHUB_TOKEN)");

  if (config.model) console.log(`[ok]   OpenCode model: ${config.model}`);
  else console.log("[warn] OPENCODE_MODEL not set; OpenCode will use its configured default model");

  console.log(`[info] plan agent: ${config.planAgent || "(default)"}, timeout: ${Math.round(config.planTimeoutMs / 60000)}m, top: ${config.planTop}`);
  console.log(
    `[info] scan filters: langs=${config.languages.join(",") || "any"}, maxGoodFirst=${config.maxGoodFirst}, maxBounties=${config.maxBounties}`,
  );
  if (config.allowlist.length > 0) console.log(`[info] repo allowlist: ${config.allowlist.join(", ")}`);
  if (config.blocklist.length > 0) console.log(`[info] repo blocklist: ${config.blocklist.join(", ")}`);

  return failures > 0 ? 1 : 0;
}

async function main(): Promise<number> {
  const [command, ...rest] = Bun.argv.slice(2);
  switch (command) {
    case undefined:
    case "help":
    case "--help":
    case "-h":
      console.log(HELP);
      return 0;
    case "scan":
      return commandScan(rest);
    case "plan":
      return commandPlan(rest);
    case "doctor":
      return commandDoctor();
    default:
      console.error(`Unknown command: ${command}`);
      console.error("Run `bun run src/cli.ts help` for usage.");
      return 2;
  }
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error) => {
    console.error(error instanceof Error ? error.stack ?? error.message : String(error));
    process.exitCode = 1;
  });

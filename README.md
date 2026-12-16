# bounty-copilot

Find approachable open-source issues, rank them by how solvable they look, and have **OpenCode headless** write a read-only evaluation + implementation plan in **your own repository**.

If a plan looks good, you open your own OpenCode session and solve it yourself. Nothing is ever posted, pushed, forked, or commented on in other people's repositories.

```
GitHub Search API ──▶ trust + solvability ranking ──▶ BOUNTIES.md / digest / candidates.json
                               │
                               ▼  (optional, top N or one URL)
                    shallow clone in .work/ ──▶ `opencode run --agent plan`
                               │                    (read-only, static inspection)
                               ▼
                    plans/<owner>-<repo>-<issue>.md  (committed here)
```

## Features

- **Daily scan** of `good first issue`, `help wanted`, `good-first-issue`, and bounty-labelled issues.
- **Explainable ranking**: trust score (stars, activity, CONTRIBUTING, license) + solvability score (labels, reproduction signals, freshness, competition, bounty amount).
- **Blocker detection** before you waste time: already assigned, claimed in comments (`/attempt`, "I'd like to work on this", ...), linked open PR, inactive/archived/fork repo, suspicious bounty flood, and repo policies that appear to ban AI-generated contributions.
- **Read-only plans with OpenCode headless (best-effort bonus)**: clones the target repo into `.work/`, runs `opencode run --agent plan` (no edits, no tests executed, no network tools), and writes a structured plan under `plans/`. If planning fails (model outage, timeout, clone error), the scan still commits the feed and opens the digest issue with all issue links.
- **No duplicate plans**: planned issues are tracked in `data/plans.json` and skipped by top-N planning on later runs (use `--force` to re-plan explicitly).
- **Zero runtime npm dependencies**: Bun built-ins plus `git` and `opencode`. Everything in this repo is Bun + TypeScript.
- **No PAT required in Actions**: the workflow only writes to this repository using the default `GITHUB_TOKEN`; target repositories are only read/cloned. GitHub tokens are stripped from the OpenCode child process.
- **Human in the loop by design**: the bot never claims issues, never opens PRs, and never touches other repos.

## Why Bun + TypeScript instead of Python?

Both would work (the scanner is mostly API calls and string scoring), but Bun + TypeScript was the better fit here:

- **End-to-end types** for GitHub API payloads, candidate signals, and plan metadata, checked with `tsc --noEmit`.
- **Zero dependencies at runtime** — Bun has `fetch`, `Bun.spawn`, `Bun.write`, and a test runner built in, so there is no `requirements.txt` or virtualenv to manage in CI.
- **Fast startup and tests** (`bun test` runs the whole suite in ~0.2s).
- **Natural fit with OpenCode**, which is TypeScript-native and installed with one Bun command in Actions.
- **Same language for code and config**; easier to extend into tooling later.

## Prerequisites

- [Bun](https://bun.sh) 1.3+
- `git`
- [OpenCode](https://opencode.ai) CLI (only needed for `plan`, not for `scan`)
- A GitHub token for scanning (recommended; public API works without one but has a 60 req/h rate limit)
- A model/provider configured for OpenCode when generating plans

Check your setup:

```bash
bun run doctor
```

## Quick start (local)

```bash
git clone https://github.com/Diegiwg/bounty-copilot.git
cd bounty-copilot
bun install

cp .env.example .env
# Edit .env: set GITHUB_TOKEN (or export GITHUB_TOKEN=$(gh auth token)),
# OPENCODE_MODEL, and your provider API key if needed.
# Bun loads .env automatically.
```

### 1. Scan

```bash
bun run scan
```

Options:

```bash
bun run scan --languages python,typescript --max-first 10 --max-bounty 5 --out .
```

Outputs:

| File | What it is |
|------|------------|
| `BOUNTIES.md` | Ranked feed with scores, blockers, and plan links |
| `digest.md` | Short summary (used for the daily GitHub issue; gitignored) |
| `data/candidates.json` | Full machine-readable candidates with reasons/signals |

### 2. Plan an issue (or the top candidates)

```bash
# Top 3 unplanned, solve-ready candidates from data/candidates.json
bun run plan --top 3

# Or any specific issue
bun run plan https://github.com/owner/repo/issues/123
bun run plan owner/repo#123
```

Plan options:

| Flag | Meaning |
|------|---------|
| `--top <n>` | How many top unplanned solve-ready candidates to plan (default: `PLAN_TOP` or 3) |
| `--out <dir>` | Directory containing `data/candidates.json` and `plans/` (default: `.`) |
| `--model <provider/model>` | Override `OPENCODE_MODEL` |
| `--agent <name>` | OpenCode agent (default: `plan`, read-only) |
| `--force` | Re-plan candidates that already have a plan |
| `--keep-workspace` | Keep the temporary clone under `.work/` for debugging |

What a plan run does:

1. Fetches the issue, repo metadata, comments, and timeline fresh from GitHub.
2. Re-checks blockers in the background (for top-N mode, blocked candidates are skipped).
3. Shallow-clones the repo into `.work/` (deleted afterwards unless `KEEP_WORKSPACE=true`).
4. Runs OpenCode in headless JSON mode with the read-only `plan` agent and a strict prompt that treats issue text/README/CONTRIBUTING as untrusted content.
5. Writes `plans/<owner>-<repo>-<issue>.md`, updates `plans/README.md`, `data/plans.json`, and adds a `[plan]` link to `BOUNTIES.md` / `digest.md`.
6. Stores diagnostics (without secrets) under `data/runs/` (gitignored).

The plan contains:

- Why the issue was picked (scores, signals, blockers)
- `Feasibility`, `Understanding the issue`, `Likely files and symbols`, `Implementation plan`, `Test plan`, `Risks and open questions`, `Recommended next step`
- A suggested manual workflow: fork/clone commands and an `opencode "..."` command to solve it in your own session

### 3. Solve it yourself

When you find an issue you like, follow the "If you decide to solve it yourself" section at the bottom of the plan: check `CONTRIBUTING.md`, claim/comment if the project asks for it, fork, paste the plan into your own interactive OpenCode session, review the diff, and open the PR yourself.

## GitHub Actions setup

The repo ships with two workflows:

- **`scan.yml`** — runs daily at 08:00 IST or manually. Has two jobs:
  1. `scan` (always runs): scans issues, commits `BOUNTIES.md` + `data/candidates.json`, uploads artifacts, and opens a digest issue with all issue links in **this** repo.
  2. `plan` (bonus, best-effort, `continue-on-error`): only runs when `plan_top` is not `0`; installs OpenCode, plans the top N unplanned candidates, and commits `plans/` + `data/plans.json` (and the updated feed links). If the model is down, times out, or a clone fails, the scan job and digest issue are already done and still succeed.
- **`plan.yml`** — manual `workflow_dispatch` to plan a single issue URL on demand and commit its plan here.

Setup:

1. Push this repo to GitHub.
2. Go to **Settings → Actions → General → Workflow permissions** and select **Read and write permissions** (needed to commit the feed/plans and open the digest issue in your repo).
3. (Optional) By default the workflows use OpenCode's free model `opencode/hy4-flash-free`, which needs no API key. To use another model, add its provider key under **Settings → Secrets and variables → Actions → Secrets** (e.g. `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `OPENROUTER_API_KEY`, `GROQ_API_KEY`, or `OPENCODE_API_KEY`) and set a repository **variable** under **Secrets and variables → Actions → Variables**:
   - `OPENCODE_MODEL` = `provider/model` (for example `anthropic/claude-sonnet-5-5`), overriding the free default.
   - Optional: `PLAN_TOP` (default `3`), `LANGS` (`python,typescript`), `MAX_GOOD_FIRST`, `MAX_BOUNTIES`, `REPO_ALLOWLIST`, `REPO_BLOCKLIST`, `MIN_STARS_GOOD_FIRST`, etc.
4. That's it — the default free model works without configuring any secret or variable.
5. Run **Actions → Scan for issues → Run workflow**. Check `BOUNTIES.md` and `plans/`. The workflow also has a `plan_top` input (default `3`); set it to `0` to scan only.
6. To plan a specific issue later: **Actions → Plan an issue → Run workflow** and paste the issue URL.

No personal access token is needed: the workflows only write to this repository through the default `GITHUB_TOKEN`. Other repositories are only read via the public API and cloned read-only.

## Configuration

All settings are environment variables (Bun loads `.env` locally; Actions uses env/secrets/vars).

| Variable | Default | Description |
|----------|---------|-------------|
| `GITHUB_TOKEN` | – | Token for GitHub API calls (`GH_TOKEN` also accepted) |
| `OPENCODE_MODEL` | OpenCode default (workflows: `opencode/hy4-flash-free`) | Model in `provider/model` format passed to `opencode run --model` |
| `OPENCODE_BIN` | `opencode` | Path/name of the OpenCode CLI binary |
| `PLAN_AGENT` | `plan` | OpenCode agent for planning; `plan` is built-in read-only |
| `PLAN_TOP` | `3` | Default number of candidates to plan in top-N mode |
| `PLAN_TIMEOUT_MINUTES` | `15` | Timeout per OpenCode plan run |
| `KEEP_WORKSPACE` | `false` | Keep `.work/` clones for debugging |
| `LANGS` | any | Comma-separated language filter, e.g. `python,typescript` |
| `MAX_GOOD_FIRST` | `12` | Max good-first-issue rows |
| `MAX_BOUNTIES` | `10` | Max bounty rows (`0` disables bounty queries) |
| `MAX_ISSUE_AGE_DAYS` | `45` | Only issues updated in the last N days are searched |
| `MIN_STARS_GOOD_FIRST` | `100` | Minimum repo stars for good-first issues |
| `MIN_STARS_BOUNTY` | `50` | Minimum repo stars for bounties |
| `MIN_REPO_AGE_DAYS` | `90` | Reject brand-new repos |
| `MAX_PUSH_AGE_DAYS` | `30` | Reject stale repos |
| `MAX_PLAUSIBLE_BOUNTY` | `3000` | Reject implausible bounty amounts above this |
| `MAX_BOUNTIES_PER_REPO` | `8` | Reject repos flooded with bounty issues |
| `PER_REPO_CAP` | `3` | Max rows per repo in each section |
| `MIN_SOLVE_SOLVABILITY` | `45` | Minimum solvability score to be marked `ready` |
| `REPO_ALLOWLIST` | – | Only include these repos (comma-separated `owner/repo`) |
| `REPO_BLOCKLIST` | – | Always exclude these repos |
| `SEARCH_DELAY_MS` | `1500` | Pause between GitHub Search API calls |
| `DATA_DIR` | `data` | Directory for `candidates.json`, `plans.json`, `runs/` |
| `WORK_DIR` | `.work` | Directory for temporary shallow clones |

## How ranking works

Each candidate gets a transparent breakdown stored in `data/candidates.json`:

- **Trust** (~0–95): `sqrt(min(stars, 5000))` + `CONTRIBUTING.md` (+10) + recent activity (+0–10) + license (+2).
- **Solvability** (0–100): base 10, beginner/documentation/testing/bug labels, body length, code blocks and reproduction signals, few comments (+), freshness (+), no linked open PR (+10, or −35 if there is one), unclaimed in comments (+8, or −20 if claimed), bounty amount bonus, AI-policy penalty (−25).
- **Total** = trust + solvability + small bounty bonus.
- **Blockers** (make an issue not `ready`, shown in the feed): `claimed-in-comments`, `existing-open-pr`, `ai-policy-detected`, `repo-archived`, `repo-is-fork`, `repo-too-new`, `repo-inactive`, `repo-blocklisted`, `repo-not-in-allowlist`.

`ready` means no blockers were detected and `solvability >= MIN_SOLVE_SOLVABILITY`. Heuristics are best-effort — always read the issue, `CONTRIBUTING.md`, and recent comments yourself.

## Safety and limitations

- **No writes to other repositories.** There is no fork/push/PR/comment code path on GitHub at all; this tool only reads public data and clones into a temporary local directory.
- **OpenCode runs read-only.** The default `plan` agent does not edit files, and the prompt forbids modifying files, running project code/tests/installers, or fetching URLs.
- **Prompt injection hygiene.** Issue bodies, comments, `CONTRIBUTING.md`, and repo files are untrusted input. They are clearly delimited in the prompt; `GITHUB_TOKEN`/`GH_TOKEN` are removed from the OpenCode child process environment; the clone is discarded after planning.
- **Plans are not guaranteed correct.** The model inspects code statically and may miss context, and may hallucinate paths if not careful (the prompt asks it to verify). Review before acting.
- **Policy checks are heuristic.** AI-contribution bans and claims are detected with regexes; false negatives/positives happen. Always check the project's rules yourself.
- **Bounty amounts are parsed from title/labels/body** and can be wrong or misleading; treat `?` as unknown and verify payout terms before working on anything.
- **Rate limits.** `bun run scan` makes a few dozen GitHub API calls per run. Authenticated runs have a much higher limit; unauthenticated runs may hit 60 req/h.
- **Private repos** are not cloned by default (`git clone https://github.com/...`); the scanner is aimed at public open-source issues.

## Development

```bash
bun install
bun test          # unit + integration tests (fake clients / fake opencode)
bun run typecheck # tsc --noEmit
bun run doctor    # check local tools and env
```

Project layout:

```
src/
  cli.ts        CLI commands: scan, plan, doctor, help
  config.ts     Environment-driven configuration
  github.ts     Minimal GitHub REST client (search, repo, issue, comments, timeline)
  evaluate.ts   Turns raw issue + comments + timeline into candidate signals/scores
  rank.ts       Pure scoring, blocker detection, amount parsing, AI policy/claim detection
  scan.ts       Orchestrates scan, shortlists, writes BOUNTIES.md / digest / candidates.json
  prompt.ts     Builds the read-only planning prompt (with untrusted-content fencing)
  opencode.ts   Headless `opencode run --format json` wrapper + JSONL parser
  exec.ts       Safe Bun.spawn wrapper with timeout/process-group cleanup
  report.ts     Markdown renderers for feed, digest, plan index, and plans
  plan.ts       Clones repo into .work/, runs OpenCode, persists plans/index/run logs
  util.ts       Small helpers
tests/          Bun test suites with fake GitHub clients and fake opencode binaries
.github/workflows/
  scan.yml      Daily/manual scan + optional top-N planning + digest issue
  plan.yml      Manual single-issue planning
```

## Roadmap ideas

- SQLite/JSON history to avoid re-planning/repeating issues and track status over time.
- Optional `--since` / saved-search profiles.
- Richer AI-policy detection (README, `.github/` templates, repo topics) and localized claim detection.
- Attachment/screenshot summaries and linked-issue context.
- Export a plan as a ready-to-paste prompt file for interactive OpenCode sessions.

## License

MIT — see [LICENSE](LICENSE).

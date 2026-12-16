# AGENTS.md

Guidance for coding agents working on `bounty-copilot`.

## Project

Bun + TypeScript CLI and GitHub Actions workflow that:

1. Scans GitHub for approachable issues (`good first issue`, `help wanted`, bounties).
2. Ranks them with a trust score and a solvability score, flagging blockers such
   as existing PRs, claims in comments, and repos that ban AI contributions.
3. Optionally asks OpenCode headless (read-only `plan` agent) to evaluate top
   candidates and write implementation plans under `plans/` in this repo.
4. Never writes to other repositories: no forks, pushes, PRs, or comments.

## Commands

```bash
bun install
bun test
bun run typecheck
bun run doctor
bun run scan
bun run plan --top 3
bun run plan https://github.com/owner/repo/issues/123
```

## Conventions

- Runtime has zero npm dependencies: only Bun built-ins and `git`/`opencode`.
- Keep modules small and testable: pure scoring/prompt/report logic separate from I/O.
- Never pass untrusted issue text as shell commands; spawn processes with argument arrays.
- Never expose GitHub tokens to the OpenCode child process.
- Clones used for planning live in `.work/` and are discarded (or left only when
  `KEEP_WORKSPACE=true`). Never modify or push to them.
- Do not commit generated files under `.work/`, `data/runs/`, or `.env`.
- Update tests and README when behaviour changes.

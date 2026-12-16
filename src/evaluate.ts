import type { Config } from "./config.ts";
import type { GitHubApi } from "./github.ts";
import {
  analyzeBody,
  detectAiPolicy,
  detectClaim,
  evaluateCandidate,
  extractBountyAmount,
  findLinkedOpenPr,
} from "./rank.ts";
import type {
  Candidate,
  CandidateKind,
  CandidateSignals,
  IssueComment,
  NormalizedIssue,
  RepoMeta,
} from "./types.ts";
import { daysBetween } from "./util.ts";

export function inferKind(labels: string[], title = "", body = ""): CandidateKind {
  const lowered = labels.map((label) => label.toLowerCase());
  if (lowered.some((label) => /bounty|algora|💎/.test(label))) return "bounty";
  if (/"\/bounty"|\/bounty\b/i.test(`${title}\n${body}`)) return "bounty";
  return "good-first";
}

export function buildSignals(
  issue: NormalizedIssue,
  repoMeta: RepoMeta,
  comments: IssueComment[],
  timeline: unknown[],
  now: Date,
): CandidateSignals {
  const body = analyzeBody(issue.body);
  const claim = detectClaim(comments);
  const aiPolicy = detectAiPolicy(
    [repoMeta.contributingText, issue.title, issue.body, ...comments.map((comment) => comment.body)].join("\n"),
  );
  return {
    claimed: claim.claimed,
    claimEvidence: claim.evidence,
    linkedOpenPr: findLinkedOpenPr(timeline),
    aiPolicy,
    hasRepro: body.hasRepro,
    hasCodeBlock: body.hasCodeBlock,
    freshDays: Math.max(0, daysBetween(now, issue.updatedAt)),
    bodyLength: issue.body.trim().length,
  };
}

export async function evaluateIssue(
  client: GitHubApi,
  issue: NormalizedIssue,
  repoMeta: RepoMeta,
  kind: CandidateKind,
  amountUsd: number | null,
  config: Config,
  now: Date,
  preloaded: { comments?: IssueComment[]; timeline?: unknown[] } = {},
): Promise<Candidate> {
  const comments =
    preloaded.comments ??
    (issue.commentsCount > 0
      ? await client.getIssueComments(issue.repo, issue.number).catch(() => [])
      : []);
  const timeline =
    preloaded.timeline ?? (await client.getIssueTimeline(issue.repo, issue.number).catch(() => []));
  const signals = buildSignals(issue, repoMeta, comments, timeline, now);
  const withLanguage: NormalizedIssue = { ...issue, language: issue.language ?? repoMeta.language };
  return evaluateCandidate({ issue: withLanguage, repoMeta, kind, signals, amountUsd }, config, now);
}

export function resolveBountyAmount(issue: NormalizedIssue): number | null {
  return extractBountyAmount(issue.title, issue.labels, issue.body);
}

import type {
  Candidate,
  CandidateKind,
  CandidateSignals,
  IssueComment,
  NormalizedIssue,
  RepoMeta,
} from "./types.ts";
import { daysBetween, round, truncate } from "./util.ts";

const AMOUNT_RE = /\$\s?(\d[\d,]*(?:\.\d+)?)\s?(k\b)?/i;

export function extractBountyAmount(title: string, labels: string[], body: string): number | null {
  const best = (text: string): number => {
    let max = 0;
    for (const match of text.matchAll(new RegExp(AMOUNT_RE.source, "gi"))) {
      const rawNumber = match[1];
      if (!rawNumber) continue;
      const value = Number.parseFloat(rawNumber.replace(/,/g, ""));
      if (!Number.isFinite(value)) continue;
      const multiplier = match[2] ? 1000 : 1;
      max = Math.max(max, value * multiplier);
    }
    return max;
  };
  const head = best([title, ...labels].join(" "));
  if (head > 0) return head;
  const fromBody = best(body.slice(0, 2000));
  return fromBody > 0 ? fromBody : null;
}

const CLAIM_PATTERNS: RegExp[] = [
  /\/attempt\b/i,
  /\/claim\b/i,
  /\b(?:i'?d like to work|i would like to work|i want to work|i'?ll take|i will take|i can work|can i work|let me work)\b/i,
  /\b(?:i am working|i'?m working|i'?ll work|working on (?:this|it)|taking (?:this|it) up|picked (?:this|it) up)\b/i,
  /\b(?:assign (?:this )?(?:issue )?to me|please assign|assign me|claiming (?:this|the issue)|i'?d love to (?:work|take))\b/i,
];

function isBotAuthor(author: string): boolean {
  return author.toLowerCase().endsWith("[bot]") || author.toLowerCase().endsWith("-bot");
}

export function detectClaim(comments: IssueComment[]): { claimed: boolean; evidence: string | null } {
  for (const comment of comments) {
    if (isBotAuthor(comment.author)) continue;
    const compact = comment.body.replace(/\s+/g, " ").trim();
    if (!compact) continue;
    if (CLAIM_PATTERNS.some((pattern) => pattern.test(compact))) {
      return {
        claimed: true,
        evidence: `${comment.author || "someone"} on ${comment.createdAt.slice(0, 10)}: ${truncate(compact, 140)}`,
      };
    }
  }
  return { claimed: false, evidence: null };
}

const AI_BAN_PATTERNS: RegExp[] = [
  /\b(?:no|not|never|don'?t|do not|cannot|can'?t|won'?t|aren'?t|isn'?t|prohibit(?:ed)?|ban(?:ned)?|forbid(?:den)?|reject(?:ed)?|disallow(?:ed)?)\b[^.\n]{0,100}\b(?:ai|a\.i\.|llm|chatgpt|copilot|claude|codex)(?:[- ]?(?:generated|assisted|written|created|based))?\b[^.\n]{0,80}\b(?:contribution|pull request|pr|issue|code|commit|patch|submission|fix|help)s?\b/i,
  /\b(?:ai|llm|chatgpt|copilot)(?:[- ]?(?:generated|assisted|written|created))?\s+(?:contributions?|pull requests?|prs?|code|commits?|patches?|submissions?)\b[^.\n]{0,80}\b(?:not (?:accepted|allowed|welcome|permitted)|prohibited|banned|forbidden|rejected|will be closed|unwelcome)\b/i,
  /\b(?:ai|llm)(?:[- ]?(?:generated|assisted|written|created))\s+(?:contributions?|pull requests?|prs?|code|commits?|patches?|submissions?)\s+(?:are|is)\s+(?:not|never|unwelcome|prohibited|banned|forbidden)\b/i,
  /\b(?:we|maintainers?|project)\s+(?:do not|don'?t|does not|doesn'?t|will not|won'?t)\s+(?:accept|merge|review|allow)\b[^.\n]{0,80}\b(?:ai|llm|chatgpt|copilot|generated)\b/i,
];

export function detectAiPolicy(text: string): string | null {
  if (!text.trim()) return null;
  const normalized = text.replace(/\r\n/g, "\n");
  for (const pattern of AI_BAN_PATTERNS) {
    const match = normalized.match(pattern);
    if (match) {
      const start = Math.max(0, (match.index ?? 0) - 40);
      const end = Math.min(normalized.length, (match.index ?? 0) + match[0].length + 40);
      return normalized.slice(start, end).replace(/\s+/g, " ").trim();
    }
  }
  return null;
}

export function analyzeBody(body: string): { hasCodeBlock: boolean; hasRepro: boolean } {
  const lower = body.toLowerCase();
  const hasCodeBlock = body.includes("```");
  let signalCount = 0;
  const keywords = [
    "steps to reproduce",
    "to reproduce",
    "reproduce",
    "expected behavior",
    "expected result",
    "expected:",
    "actual behavior",
    "actual result",
    "actual:",
    "stack trace",
    "traceback",
    "error:",
    "screenshot",
    "example:",
    "minimal reproduction",
  ];
  for (const keyword of keywords) {
    if (lower.includes(keyword)) signalCount += 1;
  }
  return { hasCodeBlock, hasRepro: hasCodeBlock || signalCount >= 2 };
}

export function findLinkedOpenPr(timeline: unknown[]): string | null {
  for (const raw of timeline) {
    if (!raw || typeof raw !== "object") continue;
    const event = raw as {
      event?: string;
      source?: {
        issue?: {
          html_url?: string;
          state?: string;
          pull_request?: unknown;
        };
      };
    };
    if (event.event !== "cross-referenced") continue;
    const sourceIssue = event.source?.issue;
    if (!sourceIssue?.pull_request) continue;
    if ((sourceIssue.state ?? "open").toLowerCase() !== "open") continue;
    return sourceIssue.html_url ?? "linked pull request";
  }
  return null;
}

export function healthy(
  meta: RepoMeta,
  config: {
    minStarsGoodFirst: number;
    minStarsBounty: number;
    minRepoAgeDays: number;
    maxPushAgeDays: number;
  },
  kind: CandidateKind,
): boolean {
  if (meta.isFork || meta.archived) return false;
  if (meta.stars < (kind === "good-first" ? config.minStarsGoodFirst : config.minStarsBounty)) return false;
  if (meta.ageDays < config.minRepoAgeDays) return false;
  if (meta.pushDays > config.maxPushAgeDays) return false;
  return true;
}

export function isRepoAllowed(
  repo: string,
  config: { allowlist: string[]; blocklist: string[] },
): boolean {
  const lower = repo.toLowerCase();
  if (config.blocklist.includes(lower)) return false;
  if (config.allowlist.length > 0 && !config.allowlist.includes(lower)) return false;
  return true;
}

export function computeTrust(meta: Pick<RepoMeta, "stars" | "pushDays" | "hasContributing" | "license">): {
  score: number;
  reasons: string[];
} {
  const reasons: string[] = [];
  let score = Math.sqrt(Math.min(meta.stars, 5000));
  reasons.push(`${meta.stars.toLocaleString("en-US")} stars`);
  if (meta.hasContributing) {
    score += 10;
    reasons.push("CONTRIBUTING.md present");
  }
  const activity = Math.max(0, 30 - meta.pushDays) / 3;
  score += activity;
  reasons.push(`pushed ${meta.pushDays}d ago`);
  if (meta.license) {
    score += 2;
    reasons.push(`license ${meta.license}`);
  }
  return { score: round(score), reasons };
}

export interface SolvabilityInput {
  kind: CandidateKind;
  labels: string[];
  body: string;
  commentsCount: number;
  updatedAt: string;
  amountUsd: number | null;
  now: Date;
  signals: Pick<CandidateSignals, "claimed" | "linkedOpenPr" | "aiPolicy" | "hasRepro" | "hasCodeBlock">;
}

export function computeSolvability(input: SolvabilityInput): { score: number; reasons: string[] } {
  let score = 10;
  const reasons: string[] = [];

  const lowered = input.labels.map((label) => label.toLowerCase());
  const hasLabel = (pattern: RegExp) => lowered.some((label) => pattern.test(label));

  if (hasLabel(/good[- ]first|good first issue|up-for-grabs|beginner/)) {
    score += 20;
    reasons.push("beginner-friendly label");
  }
  if (hasLabel(/help wanted/)) score += 4;
  if (hasLabel(/doc|typo/)) {
    score += 10;
    reasons.push("documentation/typo label");
  }
  if (hasLabel(/test/)) {
    score += 6;
    reasons.push("testing label");
  }
  if (hasLabel(/bug|fix|crash/)) {
    score += 8;
    reasons.push("bug label");
  }
  if (hasLabel(/enhancement|feature|idea/)) score += 2;
  if (hasLabel(/bounty|algora|💎/)) reasons.push("bounty label");

  const bodyLength = input.body.trim().length;
  if (bodyLength >= 200 && bodyLength <= 8000) score += 5;
  else if (bodyLength > 0 && bodyLength < 200) score += 1;
  if (bodyLength > 12_000) {
    score -= 4;
    reasons.push("very long issue body");
  }
  if (input.signals.hasCodeBlock) score += 8;
  if (input.signals.hasRepro) {
    score += 10;
    reasons.push("body has reproduction/clarity signals");
  } else if (bodyLength > 0) {
    score -= 2;
  }
  if (bodyLength === 0) reasons.push("empty issue body");

  if (input.commentsCount === 0) {
    score += 10;
    reasons.push("no comments yet");
  } else if (input.commentsCount <= 2) {
    score += 5;
    reasons.push(`${input.commentsCount} comment(s)`);
  } else if (input.commentsCount >= 8) {
    score -= 8;
    reasons.push(`${input.commentsCount} comments (high competition)`);
  }

  const freshDays = Math.max(0, daysBetween(input.now, input.updatedAt));
  if (freshDays <= 7) score += 10;
  else if (freshDays <= 30) score += 6;
  else score += 2;

  if (input.signals.linkedOpenPr) {
    score -= 35;
    reasons.push("open PR already linked");
  } else {
    score += 10;
  }
  if (input.signals.claimed) {
    score -= 20;
    reasons.push("someone claimed it in comments");
  } else {
    score += 8;
  }
  if (input.signals.aiPolicy) {
    score -= 25;
    reasons.push("repo policy appears to ban AI contributions");
  }

  if (input.kind === "bounty" && input.amountUsd) {
    score += Math.min(input.amountUsd, 1500) / 150;
  }

  return { score: round(Math.max(0, Math.min(100, score))), reasons };
}

export interface CandidateDraft {
  issue: NormalizedIssue;
  repoMeta: RepoMeta;
  kind: CandidateKind;
  signals: CandidateSignals;
  amountUsd: number | null;
}

export function evaluateCandidate(
  draft: CandidateDraft,
  config: { minSolveSolvability: number; minRepoAgeDays: number; maxPushAgeDays: number; allowlist: string[]; blocklist: string[] },
  now: Date,
): Candidate {
  const { issue, repoMeta, kind, signals, amountUsd } = draft;
  const trust = computeTrust(repoMeta);
  const solvability = computeSolvability({
    kind,
    labels: issue.labels,
    body: issue.body,
    commentsCount: issue.commentsCount,
    updatedAt: issue.updatedAt,
    amountUsd,
    now,
    signals,
  });

  const blockers: string[] = [];
  if (signals.claimed) blockers.push("claimed-in-comments");
  if (signals.linkedOpenPr) blockers.push("existing-open-pr");
  if (signals.aiPolicy) blockers.push("ai-policy-detected");
  if (repoMeta.archived) blockers.push("repo-archived");
  if (repoMeta.isFork) blockers.push("repo-is-fork");
  if (repoMeta.ageDays < config.minRepoAgeDays) blockers.push("repo-too-new");
  if (repoMeta.pushDays > config.maxPushAgeDays) blockers.push("repo-inactive");
  if (config.blocklist.includes(issue.repo.toLowerCase())) blockers.push("repo-blocklisted");
  if (config.allowlist.length > 0 && !config.allowlist.includes(issue.repo.toLowerCase())) {
    blockers.push("repo-not-in-allowlist");
  }

  const reasons = [...trust.reasons, ...solvability.reasons];
  if (signals.claimed && signals.claimEvidence) reasons.push(`claim: ${signals.claimEvidence}`);
  if (signals.linkedOpenPr) reasons.push(`open PR: ${signals.linkedOpenPr}`);
  if (signals.aiPolicy) reasons.push(`AI policy: ${signals.aiPolicy}`);

  const bountyBonus = kind === "bounty" && amountUsd ? Math.min(amountUsd, 1500) / 150 : 0;
  const score = round(trust.score + solvability.score + bountyBonus);
  const solveReady = blockers.length === 0 && solvability.score >= config.minSolveSolvability;

  return {
    url: issue.url,
    number: issue.number,
    repo: issue.repo,
    title: issue.title,
    kind,
    language: issue.language ?? repoMeta.language,
    labels: issue.labels,
    comments: issue.commentsCount,
    updatedAt: issue.updatedAt,
    amountUsd,
    trust: trust.score,
    solvability: solvability.score,
    score,
    solveReady,
    blockers,
    reasons,
    signals,
    repoMeta: {
      stars: repoMeta.stars,
      ageDays: repoMeta.ageDays,
      pushDays: repoMeta.pushDays,
      hasContributing: repoMeta.hasContributing,
      license: repoMeta.license,
    },
    plan: null,
  };
}

export function sortCandidates(candidates: Candidate[]): Candidate[] {
  return [...candidates].sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (b.solvability !== a.solvability) return b.solvability - a.solvability;
    return a.url.localeCompare(b.url);
  });
}

export function capPerRepo(candidates: Candidate[], cap: number): Candidate[] {
  const counts = new Map<string, number>();
  const result: Candidate[] = [];
  for (const candidate of candidates) {
    const key = candidate.repo.toLowerCase();
    const count = counts.get(key) ?? 0;
    counts.set(key, count + 1);
    if (count < cap) result.push(candidate);
  }
  return result;
}

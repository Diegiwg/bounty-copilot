export type CandidateKind = "good-first" | "bounty";

export interface RepoMeta {
  fullName: string;
  stars: number;
  forks: number;
  ageDays: number;
  pushDays: number;
  isFork: boolean;
  archived: boolean;
  language: string | null;
  license: string | null;
  defaultBranch: string;
  sizeKb: number;
  hasContributing: boolean;
  contributingText: string;
}

export interface IssueData {
  url: string;
  number: number;
  repo: string;
  title: string;
  body: string;
  labels: string[];
  author: string;
  state: string;
  commentsCount: number;
  createdAt: string;
  updatedAt: string;
  assignees: string[];
  isPullRequest: boolean;
}

export interface IssueComment {
  author: string;
  body: string;
  createdAt: string;
  association?: string;
}

export interface CandidateSignals {
  claimed: boolean;
  claimEvidence: string | null;
  linkedOpenPr: string | null;
  aiPolicy: string | null;
  hasRepro: boolean;
  hasCodeBlock: boolean;
  freshDays: number;
  bodyLength: number;
}

export interface PlanMeta {
  path: string;
  generatedAt: string;
  model: string;
}

export interface Candidate {
  url: string;
  number: number;
  repo: string;
  title: string;
  kind: CandidateKind;
  language: string | null;
  labels: string[];
  comments: number;
  updatedAt: string;
  amountUsd: number | null;
  trust: number;
  solvability: number;
  score: number;
  solveReady: boolean;
  blockers: string[];
  reasons: string[];
  signals: CandidateSignals;
  repoMeta: {
    stars: number;
    ageDays: number;
    pushDays: number;
    hasContributing: boolean;
    license: string | null;
  };
  plan: PlanMeta | null;
}

export interface ScanOutput {
  generatedAt: string;
  goodFirst: Candidate[];
  bounties: Candidate[];
}

export interface ScanResult extends ScanOutput {
  outDir: string;
  files: {
    feed: string;
    digest: string;
    json: string;
  };
}

export interface NormalizedIssue {
  url: string;
  number: number;
  repo: string;
  title: string;
  body: string;
  labels: string[];
  author: string;
  state: string;
  commentsCount: number;
  createdAt: string;
  updatedAt: string;
  assignees: string[];
  isPullRequest: boolean;
  language: string | null;
}

import type { IssueComment, IssueData, NormalizedIssue, RepoMeta } from "./types.ts";
import { errorMessage, sleep } from "./util.ts";

export interface GitHubApi {
  searchIssues(query: string, perPage?: number): Promise<unknown[]>;
  getRepo(full: string): Promise<RepoMeta>;
  getIssue(full: string, number: number): Promise<IssueData>;
  getIssueComments(full: string, number: number): Promise<IssueComment[]>;
  getIssueTimeline(full: string, number: number): Promise<unknown[]>;
}

export class GitHubError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "GitHubError";
    this.status = status;
  }
}

export interface GitHubClientOptions {
  token?: string;
  apiBase?: string;
  searchDelayMs?: number;
}

interface RawLabel {
  name?: string;
}

interface RawIssue {
  html_url?: string;
  number?: number;
  title?: string;
  body?: string | null;
  labels?: Array<RawLabel | string>;
  user?: { login?: string } | null;
  state?: string;
  comments?: number;
  created_at?: string;
  updated_at?: string;
  assignees?: Array<{ login?: string }>;
  assignee?: { login?: string } | null;
  pull_request?: unknown;
  repository_url?: string;
}

interface RawComment {
  user?: { login?: string } | null;
  body?: string | null;
  created_at?: string;
  author_association?: string;
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function repoFromUrl(url: string | undefined): string {
  if (!url) return "";
  const marker = "/repos/";
  const index = url.indexOf(marker);
  if (index === -1) return "";
  return url.slice(index + marker.length).replace(/\/+$/, "");
}

export function normalizeIssue(raw: unknown, fallbackRepo = "", language: string | null = null): NormalizedIssue {
  const item = (raw ?? {}) as RawIssue;
  const repo = repoFromUrl(item.repository_url) || fallbackRepo;
  const labels = (item.labels ?? [])
    .map((label) => (typeof label === "string" ? label : asString(label?.name)))
    .filter((label) => label.length > 0);
  const assignees = (item.assignees ?? [])
    .map((assignee) => asString(assignee?.login))
    .filter((login) => login.length > 0);
  if (assignees.length === 0 && item.assignee?.login) assignees.push(item.assignee.login);
  const number = typeof item.number === "number" ? item.number : 0;
  const url =
    asString(item.html_url) || (repo && number ? `https://github.com/${repo}/issues/${number}` : "");
  return {
    url,
    number,
    repo,
    title: asString(item.title),
    body: asString(item.body ?? ""),
    labels,
    author: asString(item.user?.login),
    state: asString(item.state, "open"),
    commentsCount: typeof item.comments === "number" ? item.comments : 0,
    createdAt: asString(item.created_at),
    updatedAt: asString(item.updated_at),
    assignees,
    isPullRequest: item.pull_request !== undefined && item.pull_request !== null,
    language,
  };
}

function decodeBase64(value: string): string {
  const binary = atob(value.replace(/\s+/g, ""));
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

export class GitHubClient implements GitHubApi {
  private readonly token: string;
  private readonly apiBase: string;
  private readonly searchDelayMs: number;
  private readonly repoCache = new Map<string, Promise<RepoMeta>>();

  constructor(options: GitHubClientOptions = {}) {
    this.token = options.token ?? "";
    this.apiBase = (options.apiBase ?? "https://api.github.com").replace(/\/+$/, "");
    this.searchDelayMs = options.searchDelayMs ?? 0;
  }

  private headers(accept = "application/vnd.github+json"): Record<string, string> {
    return {
      Accept: accept,
      "User-Agent": "bounty-copilot",
      "X-GitHub-Api-Version": "2022-11-28",
      ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}),
    };
  }

  private async fetchWithRetry(url: string, accept?: string): Promise<Response> {
    const maxAttempts = 3;
    let lastError: unknown;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      try {
        const response = await fetch(url, {
          headers: this.headers(accept),
          signal: AbortSignal.timeout(20_000),
        });
        if (response.ok) return response;
        const body = await response.text().catch(() => "");
        const message = `GitHub API ${response.status} for ${url}: ${body.slice(0, 300)}`;
        const rateLimited =
          response.status === 429 ||
          (response.status === 403 && response.headers.get("x-ratelimit-remaining") === "0");
        const retryable = rateLimited || [500, 502, 503, 504].includes(response.status);
        if (!retryable || attempt === maxAttempts - 1) {
          throw new GitHubError(message, response.status);
        }
        const retryAfter = Number.parseInt(response.headers.get("retry-after") ?? "", 10);
        const waitMs = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 1500 * 2 ** attempt;
        lastError = new GitHubError(message, response.status);
        await sleep(waitMs);
        continue;
      } catch (error) {
        if (error instanceof GitHubError && error.status < 500 && error.status !== 429) throw error;
        lastError = error;
        if (attempt === maxAttempts - 1) break;
        await sleep(1000 * 2 ** attempt);
      }
    }
    throw new Error(`GitHub request failed for ${url}: ${errorMessage(lastError)}`);
  }

  private async getJson<T>(pathOrUrl: string): Promise<T> {
    const url = pathOrUrl.startsWith("http") ? pathOrUrl : `${this.apiBase}${pathOrUrl}`;
    const response = await this.fetchWithRetry(url);
    return (await response.json()) as T;
  }

  private async getText(pathOrUrl: string): Promise<string> {
    const url = pathOrUrl.startsWith("http") ? pathOrUrl : `${this.apiBase}${pathOrUrl}`;
    const response = await this.fetchWithRetry(url, "application/vnd.github.raw+json");
    const contentType = response.headers.get("content-type") ?? "";
    const text = await response.text();
    if (contentType.includes("application/json")) {
      try {
        const data = JSON.parse(text) as { content?: string; encoding?: string };
        if (data.content && data.encoding === "base64") return decodeBase64(data.content);
      } catch {
        // Fall through and return raw text.
      }
    }
    return text;
  }

  async searchIssues(query: string, perPage = 50): Promise<unknown[]> {
    const params = new URLSearchParams({
      q: query,
      sort: "updated",
      order: "desc",
      per_page: String(perPage),
    });
    try {
      const data = await this.getJson<{ items?: unknown[] }>(`/search/issues?${params.toString()}`);
      return data.items ?? [];
    } finally {
      if (this.searchDelayMs > 0) await sleep(this.searchDelayMs);
    }
  }

  async getRepo(full: string): Promise<RepoMeta> {
    const key = full.toLowerCase();
    const cached = this.repoCache.get(key);
    if (cached) return cached;
    const promise = this.fetchRepo(full).catch((error) => {
      this.repoCache.delete(key);
      throw error;
    });
    this.repoCache.set(key, promise);
    return promise;
  }

  private async fetchRepo(full: string): Promise<RepoMeta> {
    const raw = await this.getJson<{
      full_name?: string;
      stargazers_count?: number;
      forks_count?: number;
      created_at?: string;
      pushed_at?: string;
      fork?: boolean;
      archived?: boolean;
      language?: string | null;
      license?: { spdx_id?: string | null } | null;
      default_branch?: string;
      size?: number;
    }>(`/repos/${full}`);
    const now = new Date();
    const createdAt = raw.created_at ? new Date(raw.created_at) : now;
    const pushedAt = raw.pushed_at ? new Date(raw.pushed_at) : now;
    const ageDays = Math.floor((now.getTime() - createdAt.getTime()) / 86_400_000);
    const pushDays = Math.floor((now.getTime() - pushedAt.getTime()) / 86_400_000);

    let hasContributing = false;
    let contributingText = "";
    try {
      const profile = await this.getJson<{
        files?: { contributing?: { url?: string } | null };
      }>(`/repos/${full}/community/profile`);
      const contributingUrl = profile.files?.contributing?.url;
      if (contributingUrl) {
        hasContributing = true;
        try {
          contributingText = (await this.getText(contributingUrl)).slice(0, 20_000);
        } catch {
          contributingText = "";
        }
      }
    } catch {
      // Community profile is optional; ignore failures.
    }

    const spdx = raw.license?.spdx_id;
    return {
      fullName: raw.full_name ?? full,
      stars: raw.stargazers_count ?? 0,
      forks: raw.forks_count ?? 0,
      ageDays,
      pushDays,
      isFork: Boolean(raw.fork),
      archived: Boolean(raw.archived),
      language: raw.language ?? null,
      license: spdx && spdx !== "NOASSERTION" ? spdx : null,
      defaultBranch: raw.default_branch ?? "main",
      sizeKb: raw.size ?? 0,
      hasContributing,
      contributingText,
    };
  }

  async getIssue(full: string, number: number): Promise<IssueData> {
    const raw = await this.getJson<RawIssue>(`/repos/${full}/issues/${number}`);
    const normalized = normalizeIssue(raw, full);
    return {
      url: normalized.url,
      number: normalized.number,
      repo: full,
      title: normalized.title,
      body: normalized.body,
      labels: normalized.labels,
      author: normalized.author,
      state: normalized.state,
      commentsCount: normalized.commentsCount,
      createdAt: normalized.createdAt,
      updatedAt: normalized.updatedAt,
      assignees: normalized.assignees,
      isPullRequest: normalized.isPullRequest,
    };
  }

  async getIssueComments(full: string, number: number): Promise<IssueComment[]> {
    const raw = await this.getJson<RawComment[]>(`/repos/${full}/issues/${number}/comments?per_page=100`);
    return (raw ?? []).map((comment) => ({
      author: asString(comment.user?.login),
      body: asString(comment.body ?? ""),
      createdAt: asString(comment.created_at),
      association: comment.author_association,
    }));
  }

  async getIssueTimeline(full: string, number: number): Promise<unknown[]> {
    const raw = await this.getJson<unknown[]>(`/repos/${full}/issues/${number}/timeline?per_page=100`);
    return Array.isArray(raw) ? raw : [];
  }
}

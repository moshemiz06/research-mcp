import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type {
  AdapterStatus,
  ArtifactLink,
  ResearchArtifact,
  SearchQuery,
  SourceAdapter,
  SourceSearchResult,
} from "../types.js";
import { fetchJson, formatError, truncateText } from "../utils/http.js";
import {
  classifyUrl,
  dedupeLinks,
  extractLinksAndKeysFromText,
  normalizeGithubRepo,
  recencyToCutoffDate,
  toIsoDate,
} from "../utils/identifiers.js";
import { relaxLexicalQuery, toLexicalQuery } from "../utils/query.js";

const execFileAsync = promisify(execFile);

let cachedGhToken: string | null | undefined;
let cachedTokenSource: "env" | "gh-cli" | "none" = "none";

export async function resolveGithubToken(): Promise<{
  token?: string;
  source: "env" | "gh-cli" | "none";
}> {
  const envToken = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  if (envToken?.trim()) {
    return { token: envToken.trim(), source: "env" };
  }
  if (cachedGhToken !== undefined) {
    return { token: cachedGhToken ?? undefined, source: cachedTokenSource };
  }
  try {
    const { stdout } = await execFileAsync("gh", ["auth", "token"], { timeout: 2500 });
    const token = stdout.trim();
    if (token) {
      cachedGhToken = token;
      cachedTokenSource = "gh-cli";
      return { token, source: "gh-cli" };
    }
  } catch {
    // gh CLI not installed or not authenticated; fall back cleanly to unauthenticated requests.
  }
  cachedGhToken = null;
  cachedTokenSource = "none";
  return { token: undefined, source: "none" };
}

export async function githubHeaders(): Promise<Record<string, string>> {
  const { token } = await resolveGithubToken();
  const headers: Record<string, string> = {
    accept: "application/vnd.github+json",
    "x-github-api-version": "2022-11-28",
  };
  if (token) {
    headers.authorization = `Bearer ${token}`;
  }
  return headers;
}

interface GithubRepoItem {
  full_name: string;
  name: string;
  html_url: string;
  description: string | null;
  homepage: string | null;
  stargazers_count: number;
  forks_count: number;
  open_issues_count: number;
  language: string | null;
  topics?: string[];
  license?: { spdx_id?: string | null; name?: string | null } | null;
  created_at: string;
  updated_at: string;
  pushed_at: string;
  owner?: { login?: string };
  archived?: boolean;
}

interface GithubSearchResponse {
  total_count: number;
  items: GithubRepoItem[];
}

export class GitHubAdapter implements SourceAdapter {
  readonly id = "github" as const;
  readonly name = "GitHub";
  readonly description = "Open-source repositories, eval harnesses, implementations, and tools";
  readonly domains = ["ai", "science", "math", "software", "general"] as const satisfies Array<
    "ai" | "science" | "math" | "software" | "general"
  >;

  async getStatus(): Promise<AdapterStatus> {
    const { token, source } = await resolveGithubToken();
    return {
      id: this.id,
      name: this.name,
      available: true,
      configured: Boolean(token),
      backend:
        source === "env"
          ? "authenticated (GITHUB_TOKEN)"
          : source === "gh-cli"
            ? "authenticated (gh CLI)"
            : "unauthenticated (public API)",
      setupHint: token
        ? undefined
        : "Optional: set GITHUB_TOKEN or run `gh auth login` for higher rate limits (30/min search, 5000/hr inspect).",
      domains: [...this.domains],
    };
  }

  async search(query: SearchQuery): Promise<SourceSearchResult> {
    const started = Date.now();
    try {
      const headers = await githubHeaders();
      const runQuery = async (
        qText: string,
        overrideSort?: "stars" | "updated",
        perPageOverride?: number,
      ): Promise<GithubRepoItem[]> => {
        const parts = [qText];
        if (query.filters?.language) {
          parts.push(`language:${query.filters.language}`);
        }
        const cutoff = recencyToCutoffDate(query.recency);
        if (cutoff) {
          parts.push(`pushed:>=${toIsoDate(cutoff)}`);
        }

        const params = new URLSearchParams({
          q: parts.join(" "),
          per_page: String(perPageOverride ?? Math.min(Math.max(query.limit, 1), 25)),
        });
        const sortChoice =
          overrideSort ??
          (query.sort === "popular" ? "stars" : query.sort === "recent" ? "updated" : undefined);
        if (sortChoice) {
          params.set("sort", sortChoice);
          params.set("order", "desc");
        }

        const url = `https://api.github.com/search/repositories?${params.toString()}`;
        const data = await fetchJson<GithubSearchResponse>(url, { headers });
        return data.items ?? [];
      };

      const lexical = toLexicalQuery(query.query, 5) || query.query.trim();
      const lexicalTerms = lexical.split(/\s+/).filter(Boolean);
      const relaxed = relaxLexicalQuery(query.query);

      // For multi-word queries (>= 3 terms), run a parallel star-sorted flagship query alongside
      // the exact lexical query (+0ms latency) so established libraries (e.g., yjs/automerge/loro,
      // scGPT) surface alongside exact niche repos even on a single-call `research brief`.
      const runParallelFlagship =
        Boolean(relaxed && relaxed !== lexical && lexicalTerms.length >= 3 && query.sort !== "recent");

      const [primaryItems, flagshipItems] = runParallelFlagship
        ? await Promise.all([
            runQuery(lexical),
            runQuery(relaxed!, "stars", Math.min(6, Math.max(query.limit, 4))).catch(
              () => [] as GithubRepoItem[],
            ),
          ])
        : [await runQuery(lexical), [] as GithubRepoItem[]];

      const items: GithubRepoItem[] = [...primaryItems];
      const seen = new Set(items.map((r) => r.full_name.toLowerCase()));
      for (const repo of flagshipItems) {
        if (!seen.has(repo.full_name.toLowerCase())) {
          seen.add(repo.full_name.toLowerCase());
          items.push(repo);
        }
      }

      // Sequential recall fallback only if we didn't already run the parallel relaxed query
      if (!runParallelFlagship && items.length < 3 && relaxed && relaxed !== lexical) {
        const extra = await runQuery(relaxed).catch(() => [] as GithubRepoItem[]);
        for (const repo of extra) {
          if (!seen.has(repo.full_name.toLowerCase())) {
            seen.add(repo.full_name.toLowerCase());
            items.push(repo);
          }
        }
      }

      const artifacts: ResearchArtifact[] = items.map((repo, idx) => {
        const slug = normalizeGithubRepo(repo.full_name) ?? repo.full_name.toLowerCase();
        const canonicalKeys = new Set<string>([`github:${slug}`]);
        const links: ArtifactLink[] = [
          { type: "github", url: repo.html_url, canonicalKey: `github:${slug}` },
        ];

        if (repo.homepage && /^https?:\/\//i.test(repo.homepage)) {
          const classified = classifyUrl(repo.homepage);
          links.push({
            ...classified.link,
            type: classified.link.type === "other" ? "homepage" : classified.link.type,
          });
          for (const k of classified.canonicalKeys) canonicalKeys.add(k);
        }

        if (repo.description) {
          const extracted = extractLinksAndKeysFromText(repo.description);
          links.push(...extracted.links);
          for (const k of extracted.canonicalKeys) canonicalKeys.add(k);
        }

        const tags = [
          ...(repo.language ? [repo.language] : []),
          ...(repo.topics ?? []).slice(0, 8),
        ];

        return {
          id: `github:${slug}`,
          kind: "repo",
          source: "github",
          title: repo.full_name,
          url: repo.html_url,
          summary: truncateText(repo.description ?? "(No repository description)", 500),
          authors: repo.owner?.login ? [repo.owner.login] : [],
          publishedAt: repo.created_at,
          updatedAt: repo.pushed_at || repo.updated_at,
          metrics: {
            stars: repo.stargazers_count,
            forks: repo.forks_count,
          },
          tags,
          links: dedupeLinks(links),
          canonicalKeys: [...canonicalKeys],
          sourceRank: idx,
          meta: {
            language: repo.language,
            license: repo.license?.spdx_id ?? repo.license?.name ?? undefined,
            archived: repo.archived ?? false,
          },
        };
      });

      return {
        source: this.id,
        artifacts,
        durationMs: Date.now() - started,
      };
    } catch (err) {
      return {
        source: this.id,
        artifacts: [],
        durationMs: Date.now() - started,
        warning: `GitHub search failed: ${formatError(err)}`,
      };
    }
  }
}

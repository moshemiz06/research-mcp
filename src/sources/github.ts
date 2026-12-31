import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type {
  AdapterStatus,
  ArtifactLink,
  ResearchArtifact,
  SearchQuery,
  SourceAdapter,
  SourceSearchResult,
} from "../types.js";
import { getSaphoEnv } from "../utils/env.js";
import { fetchJson, formatError, truncateText } from "../utils/http.js";
import {
  classifyUrl,
  dedupeLinks,
  extractLinksAndKeysFromText,
  normalizeGithubRepo,
  recencyToCutoffDate,
  toIsoDate,
} from "../utils/identifiers.js";
import { extractComparisonEntities, relaxLexicalQuery, toLexicalQuery } from "../utils/query.js";

const execFileAsync = promisify(execFile);

let cachedGhToken: string | null | undefined;
let cachedTokenSource: "env" | "gh-cli" | "none" = "none";

export function parseGhHostsYamlToken(yaml: string): string | undefined {
  const lines = yaml.split(/\r?\n/);
  let inGithub = false;
  let hostIndent: number | undefined;
  let hostLevelToken: string | undefined;
  for (const line of lines) {
    if (!line.trim() || line.trim().startsWith("#")) continue;
    const indent = line.match(/^(\s*)/)?.[1]?.length ?? 0;
    if (indent === 0) {
      inGithub = /^github\.com\s*:/.test(line.trim());
      hostIndent = undefined;
      continue;
    }
    if (!inGithub) continue;
    if (hostIndent === undefined) hostIndent = indent;
    if (indent === hostIndent) {
      // Multi-account gh hosts.yml has a `users:` block; fall back to `gh auth token` for the active account
      if (/^users\s*:/.test(line.trim())) return undefined;
      const match = line.trim().match(/^oauth_token\s*:\s*['"]?([^'"#\s]+)['"]?/);
      if (match?.[1]) hostLevelToken = match[1].trim();
    }
  }
  return hostLevelToken;
}

async function readGhHostsYamlToken(): Promise<string | undefined> {
  const xdgConfig = process.env.XDG_CONFIG_HOME?.trim() || join(homedir(), ".config");
  try {
    const raw = await readFile(join(xdgConfig, "gh", "hosts.yml"), "utf8");
    return parseGhHostsYamlToken(raw);
  } catch {
    return undefined;
  }
}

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
  const yamlToken = await readGhHostsYamlToken();
  if (yamlToken) {
    cachedGhToken = yamlToken;
    cachedTokenSource = "gh-cli";
    return { token: yamlToken, source: "gh-cli" };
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
      const comparisonEntities = extractComparisonEntities(query.query);

      // When a query compares >= 2 named projects/tools (e.g., "libSQL Turso DuckDB",
      // "Yjs Automerge Loro", "vLLM SGLang TensorRT-LLM"), GitHub's strict lexical AND
      // misses every single flagship repo. Run a parallel OR `in:name` star-sorted query
      // alongside the exact query (+0ms latency). Otherwise, for >= 3-term queries, run
      // our relaxed star-sorted flagship query.
      const comparisonQuery =
        comparisonEntities.length >= 2 && query.sort !== "recent"
          ? `${comparisonEntities
              .slice(0, 4)
              .map((e) => e.raw)
              .join(" OR ")} in:name`
          : undefined;

      const parallelFlagshipQuery =
        comparisonQuery ??
        (relaxed && relaxed !== lexical && lexicalTerms.length >= 3 && query.sort !== "recent"
          ? relaxed
          : undefined);

      const runParallelFlagship = Boolean(parallelFlagshipQuery);

      // Fresh-gem lane: when searching by relevance with no narrow recency filter and
      // we aren't under a tight pulse deadline, pull a small recent-window slice (created
      // within 180d, >= 5 stars) in parallel so brand-new niche repos aren't buried by
      // 50k-star classics before ranking even sees them.
      const runFreshLane =
        query.sort === "relevance" &&
        query.recency === "any" &&
        !comparisonQuery &&
        (query.deadlineMs === undefined || query.deadlineMs >= 3_500) &&
        getSaphoEnv("DISABLE_FRESH_SLOTS") !== "1";

      const freshCutoffIso = toIsoDate(new Date(Date.now() - 180 * 24 * 60 * 60 * 1000));
      const topicSlug =
        lexicalTerms.length >= 1 && lexicalTerms.length <= 3
          ? lexicalTerms.join("-").toLowerCase().replace(/[^a-z0-9-]/g, "")
          : undefined;
      const freshLaneQuery =
        topicSlug && topicSlug.length >= 4 && topicSlug.length <= 35
          ? `(${lexical} OR topic:${topicSlug}) created:>=${freshCutoffIso} stars:>=5`
          : `${lexical} created:>=${freshCutoffIso} stars:>=5`;

      const [primaryItems, flagshipItems, freshItems] = await Promise.all([
        runQuery(lexical),
        runParallelFlagship
          ? runQuery(
              parallelFlagshipQuery!,
              "stars",
              Math.min(comparisonQuery ? 8 : 6, Math.max(query.limit, 6)),
            ).catch(() => [] as GithubRepoItem[])
          : Promise.resolve([] as GithubRepoItem[]),
        runFreshLane
          ? runQuery(freshLaneQuery, "stars", 5).catch(() => [] as GithubRepoItem[])
          : Promise.resolve([] as GithubRepoItem[]),
      ]);

      const rankedItems: Array<{ repo: GithubRepoItem; rank: number }> = [];
      const seen = new Set<string>();
      primaryItems.forEach((repo, i) => {
        const key = repo.full_name.toLowerCase();
        if (!seen.has(key)) {
          seen.add(key);
          rankedItems.push({ repo, rank: i });
        }
      });
      flagshipItems.forEach((repo, i) => {
        const key = repo.full_name.toLowerCase();
        if (!seen.has(key)) {
          seen.add(key);
          // Give parallel flagship matches their own rank (+1 offset) rather than
          // penalizing them behind every exact-match niche repo.
          rankedItems.push({ repo, rank: i + 1 });
        }
      });
      freshItems.forEach((repo, i) => {
        const key = repo.full_name.toLowerCase();
        if (!seen.has(key)) {
          seen.add(key);
          rankedItems.push({ repo, rank: i + 2 });
        }
      });

      // Sequential recall fallback only if we didn't already run the parallel relaxed query
      if (!runParallelFlagship && rankedItems.length < 3 && relaxed && relaxed !== lexical) {
        const extra = await runQuery(relaxed).catch(() => [] as GithubRepoItem[]);
        extra.forEach((repo, i) => {
          const key = repo.full_name.toLowerCase();
          if (!seen.has(key)) {
            seen.add(key);
            rankedItems.push({ repo, rank: rankedItems.length + i });
          }
        });
      }

      const artifacts: ResearchArtifact[] = rankedItems.map(({ repo, rank }) => {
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
          sourceRank: rank,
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

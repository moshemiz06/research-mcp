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
  dedupeLinks,
  extractLinksAndKeysFromText,
  normalizeGithubRepo,
  recencyToCutoffDate,
} from "../utils/identifiers.js";
import { expandQueryConcepts, toLexicalQuery, tokenizeStemmed } from "../utils/query.js";
import { githubHeaders, resolveGithubToken } from "./github.js";

interface GithubReleaseItem {
  id: number;
  tag_name: string;
  name: string | null;
  html_url: string;
  body: string | null;
  draft: boolean;
  prerelease: boolean;
  published_at: string | null;
  created_at: string;
  author?: { login?: string } | null;
}

interface GithubRepoSearchMinimal {
  items?: Array<{ full_name: string; stargazers_count: number }>;
}

interface GithubGraphQLDiscussionsResponse {
  data?: {
    search?: {
      nodes?: Array<{
        title?: string;
        url?: string;
        bodyText?: string;
        createdAt?: string;
        updatedAt?: string;
        upvoteCount?: number;
        comments?: { totalCount?: number };
        author?: { login?: string } | null;
        repository?: { nameWithOwner?: string };
        category?: { name?: string };
      }>;
    };
  };
}

const NON_REPO_SLASH_PAIRS = new Set([
  "js/ts",
  "ts/js",
  "cjs/umd",
  "umd/cjs",
  "cjs/esm",
  "esm/cjs",
  "esm/umd",
  "umd/esm",
  "http/https",
  "https/http",
  "get/post",
  "post/get",
  "read/write",
  "write/read",
  "input/output",
  "in/out",
  "i/o",
  "cpu/gpu",
  "gpu/cpu",
  "win/mac",
  "mac/linux",
  "ios/android",
  "android/ios",
  "true/false",
  "yes/no",
  "and/or",
  "on/off",
  "pass/fail",
  "ci/cd",
  "ui/ux",
  "ux/ui",
  "a/b",
  "b/a",
  "ml/ai",
  "ai/ml",
  "web/mobile",
  "client/server",
  "sync/async",
  "async/sync",
  "dev/prod",
  "prod/dev",
  "src/dist",
  "docs/tests",
  "json/yaml",
  "yaml/json",
  "utf8/utf16",
]);

/**
 * Extracts explicit `owner/repo` slugs mentioned directly in a query while rejecting
 * common prose/format slash pairs (e.g. `js/ts`, `cjs/umd`, `read/write`, `v1/v2`).
 */
export function extractExplicitRepos(query: string): string[] {
  const matches = query.match(/\b[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\b/g) ?? [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const m of matches) {
    const lower = m.toLowerCase();
    if (NON_REPO_SLASH_PAIRS.has(lower)) continue;
    if (/^(?:https?|v\d+|\d+)\//i.test(lower)) continue;
    const [owner, repo] = lower.split("/");
    if (!owner || !repo) continue;
    // Reject pairs where both sides are tiny 1-2 char abbreviations or pure digits
    if ((owner.length <= 2 && repo.length <= 2) || /^\d+$/.test(owner) || /^\d+$/.test(repo)) {
      continue;
    }
    const slug = normalizeGithubRepo(m);
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);
    out.push(slug);
  }
  return out;
}

function scoreReleaseMatch(
  release: GithubReleaseItem,
  repoSlug: string,
  concepts: Array<Set<string>>,
): number {
  if (concepts.length === 0) return 0.6;
  const hay = tokenizeStemmed(`${repoSlug} ${release.tag_name} ${release.name ?? ""} ${release.body ?? ""}`);
  let hits = 0;
  for (const group of concepts) {
    for (const v of group) {
      if (hay.has(v)) {
        hits += 1;
        break;
      }
    }
  }
  return hits / concepts.length;
}

export class GitHubReleasesAdapter implements SourceAdapter {
  readonly id = "github_releases" as const;
  readonly name = "GitHub Releases & Discussions";
  readonly description =
    "Tagged release notes, changelogs, breaking changes, and GitHub Discussions for open-source projects";
  readonly domains = ["software", "ai", "science", "general"] as const satisfies Array<
    "software" | "ai" | "science" | "general"
  >;

  async getStatus(): Promise<AdapterStatus> {
    const { token, source } = await resolveGithubToken();
    return {
      id: this.id,
      name: this.name,
      available: true,
      configured: true,
      backend: token
        ? `Releases + Discussions (${source === "env" ? "GITHUB_TOKEN" : "gh CLI"})`
        : "Releases (public REST API; set GITHUB_TOKEN or gh auth for Discussions)",
      domains: [...this.domains],
    };
  }

  async search(query: SearchQuery): Promise<SourceSearchResult> {
    const started = Date.now();
    try {
      const headers = await githubHeaders();
      const { token } = await resolveGithubToken();
      const timeoutMs = query.deadlineMs ? Math.min(4_500, Math.max(1_500, query.deadlineMs - 300)) : 4_500;
      const cutoff = recencyToCutoffDate(query.recency);

      // 1. Identify up to 2 target repos: explicit `owner/repo` first, else quick repo lookup
      let targetRepos = extractExplicitRepos(query.query).slice(0, 2);
      const lexical = toLexicalQuery(query.query, 4) || query.query.trim();

      if (targetRepos.length === 0) {
        // Strip release/changelog boilerplate words so GitHub finds the actual project repo
        const projectQuery = lexical
          .replace(
            /\b(release|releases|changelog|breaking|changes|migration|migrate|deprecated|bug|error|regression|issue|issues|upgrade|workaround|version|v\d+(?:\.\d+)*)\b/gi,
            " ",
          )
          .replace(/\s+/g, " ")
          .trim();

        const lookupQ = projectQuery || lexical;
        const repoSearchUrl = `https://api.github.com/search/repositories?q=${encodeURIComponent(lookupQ)}&sort=stars&order=desc&per_page=3`;
        const repoData = await fetchJson<GithubRepoSearchMinimal>(repoSearchUrl, {
          headers,
          timeoutMs,
        }).catch(() => ({ items: [] }));

        targetRepos = (repoData.items ?? [])
          .slice(0, 2)
          .map((r) => normalizeGithubRepo(r.full_name))
          .filter((s): s is string => Boolean(s));
      }

      const releasePromises = targetRepos.map(async (slug) => {
        const items = await fetchJson<GithubReleaseItem[]>(
          `https://api.github.com/repos/${slug}/releases?per_page=6`,
          { headers, timeoutMs },
        ).catch(() => [] as GithubReleaseItem[]);
        return { slug, items: items.filter((r) => !r.draft) };
      });

      // 2. Optional GitHub Discussions search via GraphQL when authenticated
      const discussionPromise = token
        ? fetchJson<GithubGraphQLDiscussionsResponse>("https://api.github.com/graphql", {
            method: "POST",
            headers: {
              ...headers,
              "content-type": "application/json",
            },
            body: JSON.stringify({
              query: `query($q: String!) {
                search(query: $q, type: DISCUSSION, first: 6) {
                  nodes {
                    ... on Discussion {
                      title
                      url
                      bodyText
                      createdAt
                      updatedAt
                      upvoteCount
                      comments { totalCount }
                      author { login }
                      repository { nameWithOwner }
                      category { name }
                    }
                  }
                }
              }`,
              variables: { q: lexical },
            }),
            timeoutMs,
          }).catch(() => undefined)
        : Promise.resolve(undefined);

      const [releaseGroups, discussionRes] = await Promise.all([
        Promise.all(releasePromises),
        discussionPromise,
      ]);

      const concepts = expandQueryConcepts(query.query);
      const artifacts: ResearchArtifact[] = [];

      // Normalize releases, keeping the newest & best-matching releases per repo
      for (const group of releaseGroups) {
        const scored = group.items
          .filter((r) => {
            if (!cutoff) return true;
            const ts = Date.parse(r.published_at || r.created_at);
            return Number.isNaN(ts) || ts >= cutoff.getTime();
          })
          .map((release, idx) => ({
            release,
            match: scoreReleaseMatch(release, group.slug, concepts),
            idx,
          }))
          .sort((a, b) => b.match - a.match || a.idx - b.idx)
          .slice(0, 3);

        for (const [rankIdx, { release }] of scored.entries()) {
          const body = release.body?.trim() ?? "";
          const extracted = extractLinksAndKeysFromText(body);
          const links: ArtifactLink[] = [
            { type: "github", url: release.html_url, label: `Release ${release.tag_name}` },
            {
              type: "github",
              url: `https://github.com/${group.slug}`,
              canonicalKey: `github:${group.slug}`,
              label: group.slug,
            },
            ...extracted.links,
          ];
          // Keep each tagged release distinct in clustering (don't collapse v2.0.1 and v2.0.0
          // via the parent repo's `github:owner/repo` key; parent repo stays in `links`).
          const canonicalKeys = new Set<string>([
            `ghrelease:${group.slug}@${release.tag_name.toLowerCase()}`,
          ]);
          const titleSuffix =
            release.name && release.name !== release.tag_name
              ? `${release.tag_name} — ${release.name}`
              : release.tag_name;

          artifacts.push({
            id: `ghrelease:${group.slug}@${release.tag_name}`,
            kind: "package",
            source: "github_releases",
            title: `${group.slug} release ${titleSuffix}`,
            url: release.html_url,
            summary: truncateText(
              body || `Release ${release.tag_name} of ${group.slug}`,
              550,
            ),
            authors: [group.slug.split("/")[0] ?? release.author?.login ?? ""].filter(Boolean),
            publishedAt: release.published_at || release.created_at,
            metrics: {},
            tags: ["release", release.prerelease ? "prerelease" : "stable", group.slug],
            links: dedupeLinks(links),
            canonicalKeys: [...canonicalKeys],
            sourceRank: rankIdx,
            meta: { repo: group.slug, tag: release.tag_name, prerelease: release.prerelease },
          });
        }
      }

      // Normalize GitHub Discussions
      const discussions = discussionRes?.data?.search?.nodes ?? [];
      for (const [idx, disc] of discussions.entries()) {
        if (!disc?.url || !disc.title) continue;
        if (cutoff && (disc.updatedAt || disc.createdAt)) {
          const ts = Date.parse(disc.updatedAt || disc.createdAt || "");
          if (!Number.isNaN(ts) && ts < cutoff.getTime()) continue;
        }
        const repoSlug = disc.repository?.nameWithOwner
          ? normalizeGithubRepo(disc.repository.nameWithOwner)
          : undefined;
        const links: ArtifactLink[] = [
          { type: "discussion", url: disc.url, label: "GitHub Discussion" },
        ];
        if (repoSlug) {
          links.push({
            type: "github",
            url: `https://github.com/${repoSlug}`,
            canonicalKey: `github:${repoSlug}`,
            label: repoSlug,
          });
        }
        artifacts.push({
          id: `ghdisc:${disc.url.replace(/^https?:\/\/github\.com\//i, "")}`,
          kind: "discussion",
          source: "github_releases",
          title: repoSlug ? `[${repoSlug}] ${disc.title}` : disc.title,
          url: disc.url,
          summary: truncateText(disc.bodyText ?? "", 450),
          authors: [disc.author?.login, repoSlug?.split("/")[0]].filter((s): s is string => Boolean(s)),
          publishedAt: disc.createdAt,
          updatedAt: disc.updatedAt,
          metrics: {
            upvotes: disc.upvoteCount,
            comments: disc.comments?.totalCount,
          },
          tags: ["github-discussion", ...(disc.category?.name ? [disc.category.name] : [])],
          links: dedupeLinks(links),
          canonicalKeys: [`url:${disc.url.toLowerCase()}`],
          sourceRank: idx + 2,
        });
      }

      return {
        source: this.id,
        artifacts: artifacts.slice(0, query.limit),
        durationMs: Date.now() - started,
        backend: token ? "releases+discussions" : "releases-only",
      };
    } catch (err) {
      return {
        source: this.id,
        artifacts: [],
        durationMs: Date.now() - started,
        warning: `GitHub Releases search failed: ${formatError(err)}`,
      };
    }
  }
}

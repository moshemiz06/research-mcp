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
  toIsoDate,
} from "../utils/identifiers.js";
import { toLexicalQuery } from "../utils/query.js";
import { githubHeaders, resolveGithubToken } from "./github.js";

interface GithubIssueItem {
  id: number;
  number: number;
  title: string;
  html_url: string;
  repository_url: string;
  state: string;
  comments: number;
  body?: string | null;
  created_at: string;
  updated_at: string;
  user?: { login?: string };
  labels?: Array<{ name?: string }>;
  reactions?: { total_count?: number };
  pull_request?: unknown;
}

interface GithubIssueSearchResponse {
  items?: GithubIssueItem[];
}

export class GitHubIssuesAdapter implements SourceAdapter {
  readonly id = "github_issues" as const;
  readonly name = "GitHub Issues & PRs";
  readonly description = "RFCs, benchmark discussions, bug workarounds, and architecture threads across GitHub repos";
  readonly domains = ["ai", "software", "general"] as const satisfies Array<
    "ai" | "software" | "general"
  >;

  async getStatus(): Promise<AdapterStatus> {
    const { token, source } = await resolveGithubToken();
    return {
      id: this.id,
      name: this.name,
      available: true,
      // Opt-in by default so repo results aren't drowned out by issue threads unless requested
      configured: false,
      backend:
        source === "env"
          ? "authenticated (GITHUB_TOKEN, opt-in via --sources github_issues)"
          : source === "gh-cli"
            ? "authenticated (gh CLI, opt-in via --sources github_issues)"
            : "public API (opt-in via --sources github_issues)",
      setupHint: token
        ? "Pass --sources github_issues (or include 'github_issues' in sources) to search GitHub issues, RFCs, and PRs."
        : "Optional: authenticate with `gh auth login` or GITHUB_TOKEN and pass --sources github_issues.",
      domains: [...this.domains],
    };
  }

  async search(query: SearchQuery): Promise<SourceSearchResult> {
    const started = Date.now();
    try {
      const lexical = toLexicalQuery(query.query, 5) || query.query.trim();
      const parts = [lexical];
      const cutoff = recencyToCutoffDate(query.recency);
      if (cutoff) {
        parts.push(`updated:>=${toIsoDate(cutoff)}`);
      }

      const params = new URLSearchParams({
        q: parts.join(" "),
        per_page: String(Math.min(Math.max(query.limit, 1), 15)),
      });
      if (query.sort === "popular") {
        params.set("sort", "reactions");
        params.set("order", "desc");
      } else if (query.sort === "recent") {
        params.set("sort", "updated");
        params.set("order", "desc");
      }

      const data = await fetchJson<GithubIssueSearchResponse>(
        `https://api.github.com/search/issues?${params.toString()}`,
        { headers: await githubHeaders() },
      );

      const artifacts: ResearchArtifact[] = (data.items ?? []).map((item, idx) => {
        const repoSlug = normalizeGithubRepo(
          item.repository_url.replace("https://api.github.com/repos/", "https://github.com/"),
        );
        const canonicalKeys = new Set<string>([`ghissue:${item.id}`]);
        const links: ArtifactLink[] = [
          {
            type: "discussion",
            url: item.html_url,
            label: `${item.pull_request ? "PR" : "Issue"} #${item.number}`,
          },
        ];

        if (repoSlug) {
          links.push({
            type: "github",
            url: `https://github.com/${repoSlug}`,
            canonicalKey: `github:${repoSlug}`,
          });
        }

        const bodyText = item.body?.replace(/\s+/g, " ").trim() ?? "";
        if (bodyText) {
          const extracted = extractLinksAndKeysFromText(bodyText.slice(0, 3000));
          links.push(...extracted.links);
          for (const k of extracted.canonicalKeys) canonicalKeys.add(k);
        }

        return {
          id: `ghissue:${repoSlug ? `${repoSlug}#${item.number}` : item.id}`,
          kind: "discussion",
          source: "github_issues",
          title: `${repoSlug ? `[${repoSlug}#${item.number}] ` : ""}${item.title}`,
          url: item.html_url,
          summary: truncateText(bodyText || `GitHub ${item.pull_request ? "PR" : "issue"} (${item.state})`, 500),
          authors: item.user?.login ? [item.user.login] : [],
          publishedAt: item.created_at,
          updatedAt: item.updated_at,
          metrics: {
            likes: item.reactions?.total_count,
            comments: item.comments,
          },
          tags: [
            item.state,
            ...(item.labels ?? [])
              .map((l) => l.name)
              .filter((n): n is string => Boolean(n))
              .slice(0, 5),
          ],
          links: dedupeLinks(links),
          canonicalKeys: [...canonicalKeys],
          sourceRank: idx,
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
        warning: `GitHub Issues search failed: ${formatError(err)}`,
      };
    }
  }
}

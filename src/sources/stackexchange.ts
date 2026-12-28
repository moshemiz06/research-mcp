import type {
  AdapterStatus,
  ArtifactLink,
  DomainCategory,
  ResearchArtifact,
  SearchQuery,
  SourceAdapter,
  SourceSearchResult,
} from "../types.js";
import { fetchJson, formatError, stripHtml, truncateText } from "../utils/http.js";
import { dedupeLinks, recencyToCutoffDate } from "../utils/identifiers.js";
import { toLexicalQuery } from "../utils/query.js";

interface SeQuestion {
  question_id: number;
  title: string;
  link: string;
  score: number;
  answer_count: number;
  is_answered: boolean;
  creation_date: number;
  last_activity_date?: number;
  tags?: string[];
  owner?: { display_name?: string };
}

interface SeResponse {
  items?: SeQuestion[];
}

function sitesForDomain(domain: DomainCategory): Array<{ site: string; label: string }> {
  if (domain === "math") {
    return [
      { site: "mathoverflow", label: "MathOverflow" },
      { site: "math", label: "Math SE" },
    ];
  }
  if (domain === "science") {
    return [
      { site: "physics", label: "Physics SE" },
      { site: "stats", label: "CrossValidated" },
    ];
  }
  if (domain === "software") {
    return [{ site: "stackoverflow", label: "StackOverflow" }];
  }
  if (domain === "ai") {
    return [{ site: "stats", label: "CrossValidated" }];
  }
  return [
    { site: "stackoverflow", label: "StackOverflow" },
    { site: "mathoverflow", label: "MathOverflow" },
  ];
}

export class StackExchangeAdapter implements SourceAdapter {
  readonly id = "stackexchange" as const;
  readonly name = "StackExchange (MathOverflow, Stats, Physics, StackOverflow)";
  readonly description = "Research-level math, statistics, physics, and software engineering Q&A";
  readonly domains = ["math", "science", "software", "general"] as const satisfies Array<
    "math" | "science" | "software" | "general"
  >;

  async getStatus(): Promise<AdapterStatus> {
    return {
      id: this.id,
      name: this.name,
      available: true,
      configured: true,
      backend: "StackExchange API 2.3 (public, domain-routed)",
      domains: [...this.domains],
    };
  }

  async search(query: SearchQuery): Promise<SourceSearchResult> {
    const started = Date.now();
    const sites = sitesForDomain(query.domain);
    const q = toLexicalQuery(query.query, 4) || query.query.trim();
    const perSite = Math.max(2, Math.min(Math.ceil(query.limit / sites.length), 8));
    const cutoff = recencyToCutoffDate(query.recency);
    const sortParam =
      query.sort === "popular" ? "votes" : query.sort === "recent" ? "creation" : "relevance";

    const warnings: string[] = [];
    const settled = await Promise.allSettled(
      sites.map(async ({ site, label }) => {
        const params = new URLSearchParams({
          order: "desc",
          sort: sortParam,
          q,
          site,
          pagesize: String(perSite),
        });
        if (cutoff) {
          params.set("fromdate", String(Math.floor(cutoff.getTime() / 1000)));
        }
        const data = await fetchJson<SeResponse>(
          `https://api.stackexchange.com/2.3/search/advanced?${params.toString()}`,
          { timeoutMs: 10_000 },
        );
        return { site, label, items: data.items ?? [] };
      }),
    );

    const artifacts: ResearchArtifact[] = [];
    for (const res of settled) {
      if (res.status === "rejected") {
        warnings.push(formatError(res.reason));
        continue;
      }
      const { site, label, items } = res.value;
      for (const [idx, item] of items.entries()) {
        const title = stripHtml(item.title);
        const canonicalKey = `se:${site}:${item.question_id}`;
        const links: ArtifactLink[] = [
          {
            type: "discussion",
            url: item.link,
            label: `${label} (${item.score} votes, ${item.answer_count} answers)`,
            canonicalKey,
          },
        ];

        artifacts.push({
          id: canonicalKey,
          kind: "discussion",
          source: "stackexchange",
          title: `[${label}] ${title}`,
          url: item.link,
          summary: `${item.is_answered ? "Answered" : "Open"} ${label} thread (${item.score} votes, ${item.answer_count} answers). Tags: ${(item.tags ?? []).join(", ")}`,
          authors: item.owner?.display_name ? [stripHtml(item.owner.display_name)] : [],
          publishedAt: new Date(item.creation_date * 1000).toISOString(),
          updatedAt: item.last_activity_date
            ? new Date(item.last_activity_date * 1000).toISOString()
            : undefined,
          metrics: {
            points: item.score,
            comments: item.answer_count,
          },
          tags: [site, ...(item.tags ?? []).slice(0, 5)],
          links: dedupeLinks(links),
          canonicalKeys: [canonicalKey],
          sourceRank: idx,
        });
      }
    }

    return {
      source: this.id,
      artifacts,
      durationMs: Date.now() - started,
      warning: warnings.length > 0 ? `StackExchange partial warning (${warnings.join("; ")})` : undefined,
    };
  }
}

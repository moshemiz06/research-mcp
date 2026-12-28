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
  recencyToCutoffDate,
} from "../utils/identifiers.js";
import { toLexicalQuery } from "../utils/query.js";

interface LessWrongHit {
  objectID: string;
  title?: string;
  slug?: string;
  authorDisplayName?: string;
  authorSlug?: string;
  baseScore?: number;
  commentCount?: number;
  curated?: boolean;
  af?: boolean;
  postedAt?: string;
  body?: string;
  tags?: Array<{ name?: string }>;
}

interface LessWrongSearchResponseItem {
  hits?: LessWrongHit[];
}

export class LessWrongAdapter implements SourceAdapter {
  readonly id = "lesswrong" as const;
  readonly name = "LessWrong & Alignment Forum";
  readonly description =
    "Deep technical posts on AI agents, evals, RL, interpretability, alignment, forecasting, and reasoning";
  readonly domains = ["ai", "science", "math", "general"] as const satisfies Array<
    "ai" | "science" | "math" | "general"
  >;

  async getStatus(): Promise<AdapterStatus> {
    return {
      id: this.id,
      name: this.name,
      available: true,
      configured: true,
      backend: "LessWrong public search & GraphQL API",
      domains: [...this.domains],
    };
  }

  async search(query: SearchQuery): Promise<SourceSearchResult> {
    const started = Date.now();
    try {
      const q = toLexicalQuery(query.query, 6) || query.query.trim();
      const body = [
        {
          indexName: "test_posts",
          params: {
            query: q,
            hitsPerPage: Math.min(Math.max(query.limit, 1), 15),
          },
        },
      ];

      const data = await fetchJson<LessWrongSearchResponseItem[]>(
        "https://www.lesswrong.com/api/search",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
          timeoutMs: 10_000,
        },
      );

      const cutoff = recencyToCutoffDate(query.recency);
      let hits = data?.[0]?.hits ?? [];

      if (cutoff) {
        hits = hits.filter((h) => {
          const ts = h.postedAt ? Date.parse(h.postedAt) : NaN;
          return Number.isNaN(ts) || ts >= cutoff.getTime();
        });
      }
      if (query.sort === "popular") {
        hits = [...hits].sort((a, b) => (b.baseScore ?? 0) - (a.baseScore ?? 0));
      } else if (query.sort === "recent") {
        hits = [...hits].sort(
          (a, b) => (Date.parse(b.postedAt ?? "") || 0) - (Date.parse(a.postedAt ?? "") || 0),
        );
      }

      const artifacts: ResearchArtifact[] = hits
        .filter((h) => Boolean(h.title && h.objectID))
        .map((hit, idx) => {
          const postUrl = hit.slug
            ? `https://www.lesswrong.com/posts/${hit.objectID}/${hit.slug}`
            : `https://www.lesswrong.com/posts/${hit.objectID}`;
          const canonicalKeys = new Set<string>([`lesswrong:${hit.objectID}`]);
          const links: ArtifactLink[] = [
            {
              type: "discussion",
              url: postUrl,
              label: hit.af ? "Alignment Forum / LessWrong" : "LessWrong",
              canonicalKey: `lesswrong:${hit.objectID}`,
            },
          ];

          const snippet = hit.body?.replace(/\s+/g, " ").trim() ?? "";
          if (snippet) {
            const extracted = extractLinksAndKeysFromText(snippet);
            links.push(...extracted.links);
            for (const k of extracted.canonicalKeys) canonicalKeys.add(k);
          }

          const tags = [
            ...(hit.af ? ["alignment-forum"] : []),
            ...(hit.curated ? ["curated"] : []),
            ...(hit.tags ?? []).map((t) => t.name).filter((n): n is string => Boolean(n)),
          ].slice(0, 6);

          return {
            id: `lesswrong:${hit.objectID}`,
            kind: "discussion",
            source: "lesswrong",
            title: hit.title!,
            url: postUrl,
            summary: truncateText(snippet || "LessWrong / Alignment Forum technical post", 550),
            authors: hit.authorDisplayName ? [hit.authorDisplayName] : [],
            publishedAt: hit.postedAt,
            metrics: {
              points: hit.baseScore,
              comments: hit.commentCount,
            },
            tags,
            links: dedupeLinks(links),
            canonicalKeys: [...canonicalKeys],
            sourceRank: idx,
            meta: {
              postId: hit.objectID,
              curated: hit.curated ?? false,
              alignmentForum: hit.af ?? false,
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
        warning: `LessWrong search failed: ${formatError(err)}`,
      };
    }
  }
}

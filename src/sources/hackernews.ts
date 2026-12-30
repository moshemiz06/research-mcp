import type {
  AdapterStatus,
  ArtifactLink,
  ResearchArtifact,
  SearchQuery,
  SourceAdapter,
  SourceSearchResult,
} from "../types.js";
import { fetchJson, formatError, stripHtml, truncateText } from "../utils/http.js";
import {
  classifyUrl,
  dedupeLinks,
  extractLinksAndKeysFromText,
  recencyToCutoffDate,
} from "../utils/identifiers.js";
import { relaxLexicalQuery, toLexicalQuery } from "../utils/query.js";

interface HnHit {
  objectID: string;
  title?: string;
  url?: string | null;
  story_text?: string | null;
  author?: string;
  points?: number | null;
  num_comments?: number | null;
  created_at?: string;
  created_at_i?: number;
  _tags?: string[];
}

interface HnSearchResponse {
  hits?: HnHit[];
}

export class HackerNewsAdapter implements SourceAdapter {
  readonly id = "hackernews" as const;
  readonly name = "Hacker News";
  readonly description = "Show HN launches, engineering discussions, practitioner critiques, and research threads";
  readonly domains = ["ai", "science", "software", "general"] as const satisfies Array<
    "ai" | "science" | "software" | "general"
  >;

  async getStatus(): Promise<AdapterStatus> {
    return {
      id: this.id,
      name: this.name,
      available: true,
      configured: true,
      backend: "Algolia HN API (public)",
      domains: [...this.domains],
    };
  }

  async search(query: SearchQuery): Promise<SourceSearchResult> {
    const started = Date.now();
    try {
      const endpoint =
        query.sort === "recent"
          ? "https://hn.algolia.com/api/v1/search_by_date"
          : "https://hn.algolia.com/api/v1/search";

      const deadlineMs = query.deadlineMs;
      const defaultTimeoutMs = 4_500;
      const remainingMs = () =>
        deadlineMs !== undefined ? Math.max(0, deadlineMs - (Date.now() - started)) : defaultTimeoutMs;
      const reqTimeout =
        deadlineMs !== undefined
          ? Math.max(400, Math.min(defaultTimeoutMs, deadlineMs - 100))
          : defaultTimeoutMs;

      const runHn = async (qText: string, timeoutMs: number): Promise<HnHit[]> => {
        const params = new URLSearchParams({
          query: qText,
          tags: "story",
          hitsPerPage: String(Math.min(Math.max(query.limit, 1), 25)),
        });

        const cutoff = recencyToCutoffDate(query.recency);
        if (cutoff) {
          const unixSec = Math.floor(cutoff.getTime() / 1000);
          params.set("numericFilters", `created_at_i>${unixSec}`);
        }

        const data = await fetchJson<HnSearchResponse>(`${endpoint}?${params.toString()}`, {
          timeoutMs,
        });
        return data.hits ?? [];
      };

      const lexical = toLexicalQuery(query.query, 4) || query.query.trim();
      const relaxed = relaxLexicalQuery(query.query);
      const hasDistinctRelaxed = Boolean(relaxed && relaxed !== lexical);
      const tightDeadline = deadlineMs !== undefined && deadlineMs <= 2_500;

      let hits: HnHit[];
      if (tightDeadline && hasDistinctRelaxed) {
        const [lexRes, relRes] = await Promise.allSettled([
          runHn(lexical, reqTimeout),
          runHn(relaxed!, reqTimeout),
        ]);
        if (lexRes.status === "rejected" && relRes.status === "rejected") {
          throw lexRes.reason;
        }
        const lexHits = lexRes.status === "fulfilled" ? lexRes.value : [];
        const relHits = relRes.status === "fulfilled" ? relRes.value : [];
        if (lexRes.status === "rejected") {
          hits = [...relHits];
        } else if (lexHits.length < 2) {
          hits = [...lexHits];
          const seen = new Set(hits.map((h) => h.objectID));
          for (const h of relHits) {
            if (!seen.has(h.objectID)) {
              seen.add(h.objectID);
              hits.push(h);
            }
          }
        } else {
          hits = [...lexHits];
        }
      } else {
        hits = await runHn(lexical, reqTimeout);
        if (hits.length < 2 && hasDistinctRelaxed) {
          const rem = remainingMs();
          if (rem >= 700) {
            const relaxedTimeout =
              deadlineMs !== undefined
                ? Math.max(400, Math.min(defaultTimeoutMs, rem - 100))
                : defaultTimeoutMs;
            const extra = await runHn(relaxed!, relaxedTimeout).catch(() => [] as HnHit[]);
            const seen = new Set(hits.map((h) => h.objectID));
            for (const h of extra) {
              if (!seen.has(h.objectID)) {
                seen.add(h.objectID);
                hits.push(h);
              }
            }
          }
        }
      }
      if (query.sort === "popular") {
        hits = [...hits].sort((a, b) => (b.points ?? 0) - (a.points ?? 0));
      }

      const artifacts: ResearchArtifact[] = hits
        .filter((h) => Boolean(h.title))
        .map((hit, idx) => {
          const hnUrl = `https://news.ycombinator.com/item?id=${hit.objectID}`;
          const canonicalKeys = new Set<string>([`hn:${hit.objectID}`]);
          const links: ArtifactLink[] = [
            {
              type: "discussion",
              url: hnUrl,
              label: `HN (${hit.points ?? 0} pts, ${hit.num_comments ?? 0} comments)`,
              canonicalKey: `hn:${hit.objectID}`,
            },
          ];

          if (hit.url && /^https?:\/\//i.test(hit.url)) {
            const classified = classifyUrl(hit.url);
            links.push(classified.link);
            for (const k of classified.canonicalKeys) canonicalKeys.add(k);
          }

          const storyText = hit.story_text ? stripHtml(hit.story_text) : "";
          if (storyText) {
            const extracted = extractLinksAndKeysFromText(storyText);
            links.push(...extracted.links);
            for (const k of extracted.canonicalKeys) canonicalKeys.add(k);
          }

          const isShowHn = (hit._tags ?? []).includes("show_hn") || hit.title?.startsWith("Show HN:");

          return {
            id: `hn:${hit.objectID}`,
            kind: "discussion",
            source: "hackernews",
            title: hit.title!,
            url: hnUrl,
            summary: truncateText(
              storyText ||
                (hit.url ? `Links to ${hit.url}` : "Hacker News discussion thread"),
              450,
            ),
            authors: hit.author ? [hit.author] : [],
            publishedAt: hit.created_at,
            metrics: {
              points: hit.points ?? 0,
              comments: hit.num_comments ?? 0,
            },
            tags: isShowHn ? ["show_hn"] : [],
            links: dedupeLinks(links),
            canonicalKeys: [...canonicalKeys],
            sourceRank: idx,
            meta: {
              hnId: hit.objectID,
              storyUrl: hit.url ?? undefined,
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
        warning: `Hacker News search failed: ${formatError(err)}`,
      };
    }
  }
}

export async function fetchHnFrontPage(limit = 15): Promise<ResearchArtifact[]> {
  const data = await fetchJson<HnSearchResponse>(
    `https://hn.algolia.com/api/v1/search?tags=front_page&hitsPerPage=${Math.min(Math.max(limit, 1), 30)}`,
  );
  return (data.hits ?? [])
    .filter((h) => Boolean(h.title))
    .map((hit, idx) => {
      const hnUrl = `https://news.ycombinator.com/item?id=${hit.objectID}`;
      const canonicalKeys = new Set<string>([`hn:${hit.objectID}`]);
      const links: ArtifactLink[] = [
        { type: "discussion", url: hnUrl, canonicalKey: `hn:${hit.objectID}` },
      ];
      if (hit.url && /^https?:\/\//i.test(hit.url)) {
        const classified = classifyUrl(hit.url);
        links.push(classified.link);
        for (const k of classified.canonicalKeys) canonicalKeys.add(k);
      }
      return {
        id: `hn:${hit.objectID}`,
        kind: "discussion",
        source: "hackernews",
        title: hit.title!,
        url: hnUrl,
        summary: hit.url ? `Links to ${hit.url}` : "HN front-page discussion",
        authors: hit.author ? [hit.author] : [],
        publishedAt: hit.created_at,
        metrics: {
          points: hit.points ?? 0,
          comments: hit.num_comments ?? 0,
        },
        tags: (hit._tags ?? []).includes("show_hn") ? ["show_hn"] : [],
        links: dedupeLinks(links),
        canonicalKeys: [...canonicalKeys],
        sourceRank: idx,
        meta: { hnId: hit.objectID, storyUrl: hit.url ?? undefined },
      };
    });
}

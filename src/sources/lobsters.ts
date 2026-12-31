import type {
  AdapterStatus,
  ArtifactLink,
  ResearchArtifact,
  SearchQuery,
  SourceAdapter,
  SourceSearchResult,
} from "../types.js";
import { fetchJson, formatError, truncateText } from "../utils/http.js";
import { classifyUrl, dedupeLinks, recencyToCutoffDate } from "../utils/identifiers.js";
import { expandQueryConcepts, tokenizeStemmed } from "../utils/query.js";

interface LobstersStory {
  short_id: string;
  created_at: string;
  title: string;
  url: string;
  score: number;
  comment_count: number;
  description_plain?: string;
  description?: string;
  submitter_user?: string;
  tags?: string[];
  short_id_url?: string;
  comments_url?: string;
}

const KNOWN_LOBSTERS_TAGS = new Map<string, string>([
  ["rust", "rust"],
  ["python", "python"],
  ["javascript", "javascript"],
  ["typescript", "javascript"],
  ["go", "go"],
  ["golang", "go"],
  ["c++", "c++"],
  ["zig", "zig"],
  ["ai", "ai"],
  ["llm", "ai"],
  ["ml", "ai"],
  ["database", "databases"],
  ["databases", "databases"],
  ["sqlite", "databases"],
  ["postgres", "databases"],
  ["duckdb", "databases"],
  ["compiler", "compilers"],
  ["compilers", "compilers"],
  ["linux", "linux"],
  ["security", "security"],
  ["distributed", "distributed"],
  ["performance", "performance"],
  ["wasm", "wasm"],
  ["webassembly", "wasm"],
  ["networking", "networking"],
  ["release", "release"],
  ["math", "math"],
]);

const FEED_TTL_MS = 15 * 60 * 1000;
const feedCache = new Map<string, { updatedAt: number; stories: LobstersStory[] }>();

async function fetchLobstersFeed(url: string, timeoutMs: number): Promise<LobstersStory[]> {
  const now = Date.now();
  const cached = feedCache.get(url);
  if (cached && now - cached.updatedAt < FEED_TTL_MS) return cached.stories;

  const stories = await fetchJson<LobstersStory[]>(url, { timeoutMs });
  const list = Array.isArray(stories) ? stories : [];
  feedCache.set(url, { updatedAt: now, stories: list });
  return list;
}

export function matchLobstersTags(query: string): string[] {
  const words = query.toLowerCase().split(/[^a-z0-9+#-]+/).filter(Boolean);
  const tags = new Set<string>();
  for (const w of words) {
    const mapped = KNOWN_LOBSTERS_TAGS.get(w);
    if (mapped) tags.add(mapped);
  }
  return [...tags].slice(0, 2);
}

export class LobstersAdapter implements SourceAdapter {
  readonly id = "lobsters" as const;
  readonly name = "Lobste.rs";
  readonly description = "High-signal systems, programming, compilers, databases, and engineering discussions";
  readonly domains = ["software", "ai", "math", "general"] as const satisfies Array<
    "software" | "ai" | "math" | "general"
  >;

  async getStatus(): Promise<AdapterStatus> {
    return {
      id: this.id,
      name: this.name,
      available: true,
      configured: true,
      backend: "public JSON feeds (hottest, newest, and tag feeds)",
      domains: [...this.domains],
    };
  }

  async search(query: SearchQuery): Promise<SourceSearchResult> {
    const started = Date.now();
    try {
      const timeoutMs = query.deadlineMs
        ? Math.max(1_000, Math.min(4_500, query.deadlineMs - 150))
        : 4_500;
      const tags = matchLobstersTags(query.query);
      const urls = [
        "https://lobste.rs/hottest.json",
        "https://lobste.rs/newest.json",
        ...tags.map((t) => `https://lobste.rs/t/${encodeURIComponent(t)}.json`),
      ];

      const settled = await Promise.allSettled(
        urls.map((u) => fetchLobstersFeed(u, timeoutMs)),
      );

      const seenIds = new Set<string>();
      const stories: LobstersStory[] = [];
      for (const res of settled) {
        if (res.status !== "fulfilled") continue;
        for (const s of res.value) {
          if (!s?.short_id || seenIds.has(s.short_id)) continue;
          seenIds.add(s.short_id);
          stories.push(s);
        }
      }

      const cutoff = recencyToCutoffDate(query.recency);
      const concepts = expandQueryConcepts(query.query);
      const scored: Array<{ story: LobstersStory; score: number }> = [];

      for (const story of stories) {
        if (cutoff && story.created_at) {
          const ts = Date.parse(story.created_at);
          if (!Number.isNaN(ts) && ts < cutoff.getTime()) continue;
        }
        if (concepts.length === 0) {
          scored.push({ story, score: 0.5 });
          continue;
        }
        const titleToks = tokenizeStemmed(story.title);
        const bodyToks = tokenizeStemmed(
          `${story.description_plain ?? ""} ${(story.tags ?? []).join(" ")} ${story.url ?? ""}`,
        );
        let hits = 0;
        for (const group of concepts) {
          let tHit = false;
          let bHit = false;
          for (const v of group) {
            if (titleToks.has(v)) {
              tHit = true;
              break;
            }
            if (!bHit && bodyToks.has(v)) bHit = true;
          }
          if (tHit) hits += 1.0;
          else if (bHit) hits += 0.55;
        }
        const ratio = hits / concepts.length;
        if (ratio >= 0.35) {
          scored.push({ story, score: ratio });
        }
      }

      if (query.sort === "recent") {
        scored.sort((a, b) => Date.parse(b.story.created_at) - Date.parse(a.story.created_at));
      } else if (query.sort === "popular") {
        scored.sort((a, b) => (b.story.score ?? 0) - (a.story.score ?? 0));
      } else {
        scored.sort(
          (a, b) =>
            b.score * 2 + Math.log10(1 + (b.story.score ?? 0)) * 0.3 -
            (a.score * 2 + Math.log10(1 + (a.story.score ?? 0)) * 0.3),
        );
      }

      const artifacts: ResearchArtifact[] = scored
        .slice(0, query.limit)
        .map(({ story }, idx) => {
          const discussionUrl =
            story.comments_url || story.short_id_url || `https://lobste.rs/s/${story.short_id}`;
          const targetUrl = story.url && /^https?:\/\//i.test(story.url) ? story.url : discussionUrl;
          const classified = classifyUrl(targetUrl);
          const links: ArtifactLink[] = [
            { type: "discussion", url: discussionUrl, label: "Lobste.rs discussion" },
            classified.link,
          ];
          const canonicalKeys = new Set<string>([
            `lobsters:${story.short_id}`,
            ...classified.canonicalKeys,
          ]);

          return {
            id: `lobsters:${story.short_id}`,
            kind: "discussion",
            source: "lobsters",
            title: story.title,
            url: targetUrl,
            summary: truncateText(
              story.description_plain ||
                `Lobste.rs (${story.score} pts, ${story.comment_count} comments) · Tags: ${(story.tags ?? []).join(", ")}`,
              450,
            ),
            authors: story.submitter_user ? [story.submitter_user] : [],
            publishedAt: story.created_at,
            metrics: {
              points: story.score,
              comments: story.comment_count,
            },
            tags: ["lobsters", ...(story.tags ?? [])].slice(0, 7),
            links: dedupeLinks(links),
            canonicalKeys: [...canonicalKeys],
            sourceRank: idx,
          };
        });

      return {
        source: this.id,
        artifacts,
        durationMs: Date.now() - started,
        backend: tags.length > 0 ? `hottest+newest+tags(${tags.join(",")})` : "hottest+newest",
      };
    } catch (err) {
      return {
        source: this.id,
        artifacts: [],
        durationMs: Date.now() - started,
        warning: `Lobste.rs search failed: ${formatError(err)}`,
      };
    }
  }
}

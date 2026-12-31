import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { XMLParser } from "fast-xml-parser";
import type {
  AdapterStatus,
  ArtifactLink,
  ResearchArtifact,
  SearchQuery,
  SourceAdapter,
  SourceSearchResult,
} from "../types.js";
import { fetchText, formatError, stripHtml, truncateText } from "../utils/http.js";
import {
  classifyUrl,
  dedupeLinks,
  extractLinksAndKeysFromText,
  recencyToCutoffDate,
} from "../utils/identifiers.js";
import { expandQueryConcepts, tokenizeStemmed } from "../utils/query.js";

export interface BlogFeedConfig {
  name: string;
  url: string;
  tags: string[];
}

export const DEFAULT_BLOG_FEEDS: BlogFeedConfig[] = [
  {
    name: "Anthropic Engineering",
    url: "https://raw.githubusercontent.com/Olshansk/rss-feeds/main/feeds/feed_anthropic_engineering.xml",
    tags: ["ai", "engineering", "agents"],
  },
  {
    name: "Hugging Face Blog",
    url: "https://huggingface.co/blog/feed.xml",
    tags: ["ai", "open-source", "ml"],
  },
  {
    name: "Simon Willison",
    url: "https://simonwillison.net/atom/everything/",
    tags: ["ai", "software", "tools"],
  },
  {
    name: "Lil'Log (Lilian Weng)",
    url: "https://lilianweng.github.io/index.xml",
    tags: ["ai", "research", "agents"],
  },
  {
    name: "Hamel Husain",
    url: "https://hamel.dev/index.xml",
    tags: ["ai", "evals", "engineering"],
  },
  {
    name: "Eugene Yan",
    url: "https://eugeneyan.com/rss/",
    tags: ["ai", "ml", "systems"],
  },
  {
    name: "Interconnects (Nathan Lambert)",
    url: "https://www.interconnects.ai/feed",
    tags: ["ai", "rl", "post-training"],
  },
  {
    name: "Ahead of AI (Sebastian Raschka)",
    url: "https://magazine.sebastianraschka.com/feed",
    tags: ["ai", "ml", "research"],
  },
  {
    name: "OpenAI",
    url: "https://openai.com/news/rss.xml",
    tags: ["ai", "research"],
  },
  {
    name: "Google DeepMind",
    url: "https://deepmind.google/blog/rss.xml",
    tags: ["ai", "science", "research"],
  },
  {
    name: "Cloudflare Blog",
    url: "https://blog.cloudflare.com/rss/",
    tags: ["software", "systems", "infrastructure"],
  },
  {
    name: "PyTorch Blog",
    url: "https://pytorch.org/blog/feed.xml",
    tags: ["ai", "ml", "systems", "pytorch"],
  },
  {
    name: "BAIR (Berkeley AI Research)",
    url: "https://bair.berkeley.edu/blog/feed.xml",
    tags: ["ai", "research", "rl"],
  },
  {
    name: "Google Research Blog",
    url: "https://research.google/blog/rss/",
    tags: ["ai", "science", "research"],
  },
  {
    name: "Meta Engineering",
    url: "https://engineering.fb.com/feed/",
    tags: ["ai", "software", "systems", "infrastructure"],
  },
  {
    name: "Qwen Blog",
    url: "https://qwenlm.github.io/blog/index.xml",
    tags: ["ai", "open-weights", "research"],
  },
  {
    name: "Import AI (Jack Clark)",
    url: "https://importai.substack.com/feed",
    tags: ["ai", "research", "policy"],
  },
  {
    name: "SemiAnalysis",
    url: "https://www.semianalysis.com/feed",
    tags: ["ai", "hardware", "systems"],
  },
  {
    name: "Julia Evans",
    url: "https://jvns.ca/atom.xml",
    tags: ["software", "systems", "linux"],
  },
  {
    name: "matklad",
    url: "https://matklad.github.io/feed.xml",
    tags: ["software", "rust", "compilers", "systems"],
  },
];

interface CachedBlogEntry {
  feedName: string;
  title: string;
  url: string;
  summary: string;
  publishedAt?: string;
  tags: string[];
}

interface DiskBlogCache {
  updatedAt: number;
  entries: CachedBlogEntry[];
}

const CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours

function cacheFilePath(): string {
  const xdgCache = process.env.XDG_CACHE_HOME || join(homedir(), ".cache");
  return join(xdgCache, "research-mcp", "blogs-cache.json");
}

function userFeedsPath(): string {
  const xdgConfig = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
  return join(xdgConfig, "research-mcp", "feeds.json");
}

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  removeNSPrefix: true,
});

function extractTextVal(v: unknown): string {
  if (typeof v === "string") return v;
  if (v && typeof v === "object" && "#text" in v) {
    return String((v as { "#text": unknown })["#text"] ?? "");
  }
  return "";
}

function extractAtomLink(linkField: unknown): string {
  if (typeof linkField === "string") return linkField;
  const list = Array.isArray(linkField) ? linkField : linkField ? [linkField] : [];
  for (const item of list) {
    if (typeof item === "string") return item;
    if (item && typeof item === "object") {
      const obj = item as Record<string, unknown>;
      const rel = String(obj["@_rel"] ?? "alternate");
      const href = obj["@_href"];
      if (typeof href === "string" && (rel === "alternate" || !obj["@_rel"])) {
        return href;
      }
    }
  }
  const first = list[0] as Record<string, unknown> | undefined;
  return typeof first?.["@_href"] === "string" ? first["@_href"] : "";
}

export function parseFeedXml(xml: string, feed: BlogFeedConfig): CachedBlogEntry[] {
  const parsed = xmlParser.parse(xml) as Record<string, unknown>;
  const entries: CachedBlogEntry[] = [];

  // RSS 2.0
  const channel = (parsed.rss as Record<string, unknown> | undefined)?.channel as
    | Record<string, unknown>
    | undefined;
  const rssItems = channel?.item;
  if (rssItems) {
    const list = Array.isArray(rssItems) ? rssItems : [rssItems];
    for (const raw of list.slice(0, 40)) {
      const item = raw as Record<string, unknown>;
      const title = stripHtml(extractTextVal(item.title)).trim();
      const url = extractTextVal(item.link).trim() || extractAtomLink(item.link);
      if (!title || !url) continue;
      const rawDesc =
        extractTextVal(item.description) || extractTextVal(item.encoded) || extractTextVal(item.summary);
      const summary = truncateText(stripHtml(rawDesc), 600);
      const rawDate = extractTextVal(item.pubDate) || extractTextVal(item.date);
      const ts = rawDate ? Date.parse(rawDate) : NaN;
      entries.push({
        feedName: feed.name,
        title,
        url,
        summary,
        publishedAt: Number.isNaN(ts) ? undefined : new Date(ts).toISOString(),
        tags: feed.tags,
      });
    }
    return entries;
  }

  // Atom
  const atomFeed = parsed.feed as Record<string, unknown> | undefined;
  const atomEntries = atomFeed?.entry;
  if (atomEntries) {
    const list = Array.isArray(atomEntries) ? atomEntries : [atomEntries];
    for (const raw of list.slice(0, 40)) {
      const item = raw as Record<string, unknown>;
      const title = stripHtml(extractTextVal(item.title)).trim();
      const url = extractAtomLink(item.link);
      if (!title || !url) continue;
      const rawSummary = extractTextVal(item.summary) || extractTextVal(item.content);
      const summary = truncateText(stripHtml(rawSummary), 600);
      const rawDate = extractTextVal(item.published) || extractTextVal(item.updated);
      const ts = rawDate ? Date.parse(rawDate) : NaN;
      entries.push({
        feedName: feed.name,
        title,
        url,
        summary,
        publishedAt: Number.isNaN(ts) ? undefined : new Date(ts).toISOString(),
        tags: feed.tags,
      });
    }
  }

  return entries;
}

async function loadAllFeeds(): Promise<BlogFeedConfig[]> {
  try {
    const raw = await readFile(userFeedsPath(), "utf8");
    const extra = JSON.parse(raw) as unknown[];
    if (Array.isArray(extra)) {
      const validExtra: BlogFeedConfig[] = [];
      for (const item of extra) {
        if (!item || typeof item !== "object") continue;
        const obj = item as Record<string, unknown>;
        if (typeof obj.name !== "string" || typeof obj.url !== "string") continue;
        const tags = Array.isArray(obj.tags)
          ? obj.tags.filter((t): t is string => typeof t === "string")
          : [];
        validExtra.push({ name: obj.name, url: obj.url, tags });
      }
      return [...DEFAULT_BLOG_FEEDS, ...validExtra];
    }
  } catch {
    // No custom user feeds file
  }
  return DEFAULT_BLOG_FEEDS;
}

const RETRY_TTL_MS = 5 * 60 * 1000; // 5 minutes when refresh had failures
let inMemoryEntries: { updatedAt: number; ttlMs: number; entries: CachedBlogEntry[] } | undefined;

export function resetBlogMemoryCache(): void {
  inMemoryEntries = undefined;
}

async function getBlogIndex(deadlineMs?: number): Promise<{
  entries: CachedBlogEntry[];
  backend: "disk cache" | "stale disk cache" | "fresh fetch";
  warning?: string;
}> {
  const now = Date.now();
  if (inMemoryEntries && now - inMemoryEntries.updatedAt < inMemoryEntries.ttlMs) {
    return { entries: inMemoryEntries.entries, backend: "disk cache" };
  }

  // Load prior disk cache (even if expired, so failed feeds or tight deadlines can use last good entries)
  const cachePath = cacheFilePath();
  let priorCache: DiskBlogCache | undefined;
  try {
    const raw = await readFile(cachePath, "utf8");
    const parsed = JSON.parse(raw) as DiskBlogCache;
    if (parsed.updatedAt && Array.isArray(parsed.entries)) {
      priorCache = parsed;
      if (parsed.entries.length > 0 && now - parsed.updatedAt < CACHE_TTL_MS) {
        inMemoryEntries = { updatedAt: parsed.updatedAt, ttlMs: CACHE_TTL_MS, entries: parsed.entries };
        return { entries: parsed.entries, backend: "disk cache" };
      }
      if (parsed.entries.length > 0 && deadlineMs !== undefined && deadlineMs <= 2_500) {
        // Under tight deadlines (e.g. pulse), serve stale disk cache immediately without
        // setting a 6h in-memory TTL so regular search/brief still refreshes feeds.
        return { entries: parsed.entries, backend: "stale disk cache" };
      }
    }
  } catch {
    // Cache miss or unreadable
  }

  // Refresh feeds in parallel, preserving prior entries per feed on failure
  const feeds = await loadAllFeeds();
  const feedTimeoutMs =
    deadlineMs !== undefined
      ? Math.max(400, Math.min(8_000, deadlineMs - 150))
      : 8_000;
  const settled = await Promise.allSettled(
    feeds.map(async (feed) => {
      const xml = await fetchText(feed.url, {
        headers: { accept: "application/rss+xml, application/atom+xml, application/xml, text/xml" },
        timeoutMs: feedTimeoutMs,
      });
      return { feed, entries: parseFeedXml(xml, feed) };
    }),
  );

  const entries: CachedBlogEntry[] = [];
  let succeededCount = 0;
  let failedCount = 0;

  for (let i = 0; i < feeds.length; i++) {
    const feed = feeds[i]!;
    const res = settled[i]!;
    if (res.status === "fulfilled" && res.value.entries.length > 0) {
      succeededCount += 1;
      entries.push(...res.value.entries);
    } else {
      failedCount += 1;
      // Preserve last known entries for this feed if available
      const fallback = (priorCache?.entries ?? []).filter((e) => e.feedName === feed.name);
      entries.push(...fallback);
    }
  }

  // Never poison disk cache with an empty snapshot during a total outage
  if (succeededCount === 0) {
    const fallbackEntries = priorCache?.entries ?? [];
    if (deadlineMs === undefined || deadlineMs > 2_500) {
      inMemoryEntries = { updatedAt: now, ttlMs: RETRY_TTL_MS, entries: fallbackEntries };
    }
    return {
      entries: fallbackEntries,
      backend: fallbackEntries.length > 0 ? "stale disk cache" : "fresh fetch",
      warning: `All ${feeds.length} blog feeds failed to refresh${fallbackEntries.length > 0 ? " (serving stale cache)" : ""}`,
    };
  }

  const ttlMs = failedCount > 0 ? RETRY_TTL_MS : CACHE_TTL_MS;
  const snapshot: DiskBlogCache = { updatedAt: now, entries };
  inMemoryEntries = { updatedAt: now, ttlMs, entries };
  await mkdir(dirname(cachePath), { recursive: true }).catch(() => undefined);
  await writeFile(cachePath, JSON.stringify(snapshot), "utf8").catch(() => undefined);

  return {
    entries,
    backend: "fresh fetch",
    warning: failedCount > 0 ? `${failedCount}/${feeds.length} blog feeds failed to refresh` : undefined,
  };
}

export class BlogsAdapter implements SourceAdapter {
  readonly id = "blogs" as const;
  readonly name = "Engineering & Research Blogs (RSS/Atom)";
  readonly description =
    "Curated practitioner writeups (Anthropic, OpenAI, DeepMind, HF Blog, Simon Willison, Lil'Log, Hamel Husain, Interconnects, Raschka, Eugene Yan, Cloudflare + custom feeds.json)";
  readonly domains = ["ai", "software", "science", "general"] as const satisfies Array<
    "ai" | "software" | "science" | "general"
  >;

  async getStatus(): Promise<AdapterStatus> {
    const feeds = await loadAllFeeds();
    return {
      id: this.id,
      name: this.name,
      available: true,
      configured: true,
      backend: `${feeds.length} curated RSS/Atom feeds (6h local disk cache)`,
      setupHint: `Add custom RSS/Substack feeds in ${userFeedsPath()} as [{"name":"...","url":"...","tags":["ai"]}].`,
      domains: [...this.domains],
    };
  }

  async search(query: SearchQuery): Promise<SourceSearchResult> {
    const started = Date.now();
    try {
      const { entries, backend, warning } = await getBlogIndex(query.deadlineMs);
      const concepts = expandQueryConcepts(query.query);
      const cutoff = recencyToCutoffDate(query.recency);

      const scored: Array<{ entry: CachedBlogEntry; score: number }> = [];
      for (const entry of entries) {
        if (cutoff && entry.publishedAt) {
          const ts = Date.parse(entry.publishedAt);
          if (!Number.isNaN(ts) && ts < cutoff.getTime()) continue;
        }
        if (concepts.length === 0) {
          scored.push({ entry, score: 0.5 });
          continue;
        }
        const titleToks = tokenizeStemmed(entry.title);
        const bodyToks = tokenizeStemmed(`${entry.summary} ${entry.feedName} ${entry.tags.join(" ")}`);

        let hits = 0;
        for (const group of concepts) {
          let titleHit = false;
          let bodyHit = false;
          for (const variant of group) {
            if (titleToks.has(variant)) {
              titleHit = true;
              break;
            }
            if (!bodyHit && bodyToks.has(variant)) bodyHit = true;
          }
          if (titleHit) hits += 1.0;
          else if (bodyHit) hits += 0.55;
        }
        const ratio = hits / concepts.length;
        if (ratio >= 0.35) {
          scored.push({ entry, score: ratio });
        }
      }

      if (query.sort === "recent") {
        scored.sort(
          (a, b) =>
            (Date.parse(b.entry.publishedAt ?? "") || 0) -
            (Date.parse(a.entry.publishedAt ?? "") || 0),
        );
      } else {
        scored.sort((a, b) => b.score - a.score);
      }

      const artifacts: ResearchArtifact[] = scored.slice(0, query.limit).map(({ entry }, idx) => {
        const classified = classifyUrl(entry.url);
        const extracted = extractLinksAndKeysFromText(entry.summary);
        const canonicalKeys = new Set<string>([
          ...classified.canonicalKeys,
          ...extracted.canonicalKeys,
        ]);
        const links: ArtifactLink[] = [
          { ...classified.link, label: entry.feedName },
          ...extracted.links,
        ];

        return {
          id: `blog:${classified.canonicalKeys[0] ?? entry.url}`,
          kind: "webpage",
          source: "blogs",
          title: `${entry.title} (${entry.feedName})`,
          url: entry.url,
          summary: entry.summary || `Post from ${entry.feedName}`,
          authors: [entry.feedName],
          publishedAt: entry.publishedAt,
          metrics: {},
          tags: ["blog", ...entry.tags].slice(0, 6),
          links: dedupeLinks(links),
          canonicalKeys: [...canonicalKeys],
          sourceRank: idx,
        };
      });

      return {
        source: this.id,
        artifacts,
        durationMs: Date.now() - started,
        backend,
        warning,
      };
    } catch (err) {
      return {
        source: this.id,
        artifacts: [],
        durationMs: Date.now() - started,
        warning: `Blogs RSS search failed: ${formatError(err)}`,
      };
    }
  }
}

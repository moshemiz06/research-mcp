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
  recencyToCutoffDate,
} from "../utils/identifiers.js";
import { relaxLexicalQuery, toLexicalQuery } from "../utils/query.js";

interface BskyPost {
  uri: string;
  cid: string;
  author?: {
    handle?: string;
    displayName?: string;
  };
  record?: {
    text?: string;
    createdAt?: string;
    facets?: Array<{
      features?: Array<{
        $type?: string;
        uri?: string;
      }>;
    }>;
  };
  embed?: {
    external?: {
      uri?: string;
      title?: string;
      description?: string;
    };
    media?: {
      external?: {
        uri?: string;
        title?: string;
      };
    };
  };
  likeCount?: number;
  repostCount?: number;
  replyCount?: number;
  quoteCount?: number;
  indexedAt?: string;
}

interface BskySearchResponse {
  posts?: BskyPost[];
}

function atUriToWebUrl(uri: string, handle?: string): string {
  // at://did:plc:xxx/app.bsky.feed.post/rkey
  const parts = uri.replace(/^at:\/\//, "").split("/");
  const actor = handle || parts[0] || "";
  const rkey = parts[2] || "";
  return actor && rkey ? `https://bsky.app/profile/${actor}/post/${rkey}` : uri;
}

export class BlueskyAdapter implements SourceAdapter {
  readonly id = "bluesky" as const;
  readonly name = "Bluesky";
  readonly description = "Public researcher, ML, science, and open-source developer posts and linked artifacts";
  readonly domains = ["ai", "science", "math", "software", "general"] as const satisfies Array<
    "ai" | "science" | "math" | "software" | "general"
  >;

  async getStatus(): Promise<AdapterStatus> {
    return {
      id: this.id,
      name: this.name,
      available: true,
      configured: true,
      backend: "ATProto public search API (api.bsky.app)",
      domains: [...this.domains],
    };
  }

  async search(query: SearchQuery): Promise<SourceSearchResult> {
    const started = Date.now();
    try {
      const deadlineMs = query.deadlineMs;
      const defaultTimeoutMs = 4_500;
      const remainingMs = () =>
        deadlineMs !== undefined ? Math.max(0, deadlineMs - (Date.now() - started)) : defaultTimeoutMs;
      const reqTimeout =
        deadlineMs !== undefined
          ? Math.max(400, Math.min(defaultTimeoutMs, deadlineMs - 100))
          : defaultTimeoutMs;

      const runBsky = async (qText: string, timeoutMs: number): Promise<BskyPost[]> => {
        const params = new URLSearchParams({
          q: qText,
          limit: String(Math.min(Math.max(query.limit, 1), 25)),
          sort: query.sort === "recent" ? "latest" : "top",
        });

        const cutoff = recencyToCutoffDate(query.recency);
        if (cutoff) {
          params.set("since", cutoff.toISOString());
        }

        const url = `https://api.bsky.app/xrpc/app.bsky.feed.searchPosts?${params.toString()}`;
        const data = await fetchJson<BskySearchResponse>(url, { timeoutMs });
        return data.posts ?? [];
      };

      const lexical = toLexicalQuery(query.query, 4) || query.query.trim();
      const relaxed = relaxLexicalQuery(query.query);
      const hasDistinctRelaxed = Boolean(relaxed && relaxed !== lexical);
      const tightDeadline = deadlineMs !== undefined && deadlineMs <= 2_500;

      let posts: BskyPost[];
      if (tightDeadline && hasDistinctRelaxed) {
        const [lexRes, relRes] = await Promise.allSettled([
          runBsky(lexical, reqTimeout),
          runBsky(relaxed!, reqTimeout),
        ]);
        if (lexRes.status === "rejected" && relRes.status === "rejected") {
          throw lexRes.reason;
        }
        const lexPosts = lexRes.status === "fulfilled" ? lexRes.value : [];
        const relPosts = relRes.status === "fulfilled" ? relRes.value : [];
        if (lexRes.status === "rejected") {
          posts = [...relPosts];
        } else if (lexPosts.length < 2) {
          posts = [...lexPosts];
          const seen = new Set(posts.map((p) => p.cid));
          for (const p of relPosts) {
            if (!seen.has(p.cid)) {
              seen.add(p.cid);
              posts.push(p);
            }
          }
        } else {
          posts = [...lexPosts];
        }
      } else {
        posts = await runBsky(lexical, reqTimeout);
        if (posts.length < 2 && hasDistinctRelaxed) {
          const rem = remainingMs();
          if (rem >= 700) {
            const relaxedTimeout =
              deadlineMs !== undefined
                ? Math.max(400, Math.min(defaultTimeoutMs, rem - 100))
                : defaultTimeoutMs;
            const extra = await runBsky(relaxed!, relaxedTimeout).catch(() => [] as BskyPost[]);
            const seen = new Set(posts.map((p) => p.cid));
            for (const p of extra) {
              if (!seen.has(p.cid)) {
                seen.add(p.cid);
                posts.push(p);
              }
            }
          }
        }
      }

      const artifacts: ResearchArtifact[] = posts
        .filter((p) => Boolean(p.record?.text?.trim()))
        .map((post, idx) => {
          const handle = post.author?.handle ?? "unknown";
          const displayName = post.author?.displayName?.trim();
          const authorLabel = displayName ? `${displayName} (@${handle})` : `@${handle}`;
          const postUrl = atUriToWebUrl(post.uri, handle);
          const text = post.record?.text?.trim() ?? "";

          const canonicalKeys = new Set<string>([`bsky:${post.uri}`]);
          const links: ArtifactLink[] = [
            { type: "discussion", url: postUrl, label: `Bluesky @${handle}` },
          ];

          // Extract links from ATProto facets (rich link annotations)
          for (const facet of post.record?.facets ?? []) {
            for (const feature of facet.features ?? []) {
              if (feature.uri && /^https?:\/\//i.test(feature.uri)) {
                const classified = classifyUrl(feature.uri);
                links.push(classified.link);
                for (const k of classified.canonicalKeys) canonicalKeys.add(k);
              }
            }
          }

          // Extract external link card embed
          const ext = post.embed?.external ?? post.embed?.media?.external;
          if (ext?.uri && /^https?:\/\//i.test(ext.uri)) {
            const classified = classifyUrl(ext.uri);
            links.push({
              ...classified.link,
              label: ext.title || classified.link.label,
            });
            for (const k of classified.canonicalKeys) canonicalKeys.add(k);
          }

          // Extract inline links from post text
          const extracted = extractLinksAndKeysFromText(text);
          links.push(...extracted.links);
          for (const k of extracted.canonicalKeys) canonicalKeys.add(k);

          const firstLine = text.split("\n")[0] ?? text;
          const title = ext?.title
            ? `${ext.title} — ${authorLabel}`
            : `${truncateText(firstLine, 95)} — @${handle}`;

          return {
            id: `bsky:${post.cid}`,
            kind: "post",
            source: "bluesky",
            title,
            url: postUrl,
            summary: truncateText(text, 550),
            authors: [authorLabel],
            publishedAt: post.record?.createdAt || post.indexedAt,
            metrics: {
              likes: post.likeCount ?? 0,
              reposts: (post.repostCount ?? 0) + (post.quoteCount ?? 0),
              comments: post.replyCount ?? 0,
            },
            tags: [],
            links: dedupeLinks(links),
            canonicalKeys: [...canonicalKeys],
            sourceRank: idx,
            meta: {
              handle,
              atUri: post.uri,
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
        warning: `Bluesky search failed: ${formatError(err)}`,
      };
    }
  }
}

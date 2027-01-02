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

interface OpenReviewField<T> {
  value?: T;
}

export interface OpenReviewNote {
  id: string;
  forum?: string;
  cdate?: number;
  mdate?: number;
  pdate?: number;
  invitations?: string[];
  content?: {
    title?: OpenReviewField<string>;
    abstract?: OpenReviewField<string>;
    TLDR?: OpenReviewField<string>;
    authors?: OpenReviewField<string[]>;
    keywords?: OpenReviewField<string[]>;
    venue?: OpenReviewField<string>;
    venueid?: OpenReviewField<string>;
    pdf?: OpenReviewField<string>;
    code?: OpenReviewField<string>;
    // Review / rebuttal fields
    summary?: OpenReviewField<string>;
    strengths?: OpenReviewField<string>;
    weaknesses?: OpenReviewField<string>;
    questions?: OpenReviewField<string>;
    rating?: OpenReviewField<string | number>;
    confidence?: OpenReviewField<string | number>;
    comment?: OpenReviewField<string>;
  };
}

interface OpenReviewSearchResponse {
  notes?: OpenReviewNote[];
}

export class OpenReviewAdapter implements SourceAdapter {
  readonly id = "openreview" as const;
  readonly name = "OpenReview";
  readonly description =
    "ICLR, NeurIPS, ICML, COLM, and conference submissions with peer reviews, scores, and author rebuttals";
  readonly domains = ["ai", "science", "math", "general"] as const satisfies Array<
    "ai" | "science" | "math" | "general"
  >;

  async getStatus(): Promise<AdapterStatus> {
    return {
      id: this.id,
      name: this.name,
      available: true,
      configured: true,
      backend: "OpenReview API v2 (public)",
      domains: [...this.domains],
    };
  }

  async search(query: SearchQuery): Promise<SourceSearchResult> {
    const started = Date.now();
    try {
      const term = toLexicalQuery(query.query, 6) || query.query.trim();
      const params = new URLSearchParams({
        term,
        limit: String(Math.min(Math.max(query.limit, 1), 15)),
      });
      if (query.sort === "recent") {
        params.set("sort", "cdate:desc");
      }

      const url = `https://api2.openreview.net/notes/search?${params.toString()}`;
      const data = await fetchJson<OpenReviewSearchResponse>(url, { timeoutMs: 12_000 });
      const cutoff = recencyToCutoffDate(query.recency);

      const artifacts: ResearchArtifact[] = [];
      // Deduplicate by forumId while preferring actual submission root notes (id === forum) over replies
      const bestByForum = new Map<string, { note: OpenReviewNote; rank: number; isRoot: boolean }>();
      for (const [idx, note] of (data.notes ?? []).entries()) {
        const title = note.content?.title?.value?.trim();
        if (!title) continue;
        const forumId = note.forum || note.id;
        const isRoot = note.id === forumId || Boolean(note.content?.abstract?.value);
        const existing = bestByForum.get(forumId);
        if (!existing || (!existing.isRoot && isRoot)) {
          bestByForum.set(forumId, { note, rank: existing?.rank ?? idx, isRoot });
        }
      }

      for (const [forumId, { note, rank: idx }] of bestByForum.entries()) {
        const title = note.content!.title!.value!.trim();

        const ts = note.pdate || note.cdate || note.mdate;
        if (cutoff && ts && ts < cutoff.getTime()) continue;

        const forumUrl = `https://openreview.net/forum?id=${forumId}`;
        const canonicalKeys = new Set<string>([`openreview:${forumId}`]);
        const links: ArtifactLink[] = [
          {
            type: "openreview",
            url: forumUrl,
            label: note.content?.venue?.value
              ? `OpenReview (${note.content.venue.value})`
              : "OpenReview",
            canonicalKey: `openreview:${forumId}`,
          },
        ];

        const pdfPath = note.content?.pdf?.value;
        if (pdfPath) {
          const pdfUrl = pdfPath.startsWith("http")
            ? pdfPath
            : `https://openreview.net${pdfPath.startsWith("/") ? "" : "/"}${pdfPath}`;
          links.push({ type: "pdf", url: pdfUrl });
        }

        const tldr = note.content?.TLDR?.value?.trim() || "";
        const abstract = note.content?.abstract?.value?.trim() || "";
        const codeField = note.content?.code?.value?.trim() || "";
        const extracted = extractLinksAndKeysFromText(`${tldr}\n${abstract}\n${codeField}`);
        links.push(...extracted.links);
        for (const k of extracted.canonicalKeys) canonicalKeys.add(k);

        const venue = note.content?.venue?.value?.trim();
        const summaryText = tldr
          ? `${tldr}${venue ? ` [${venue}]` : ""}`
          : abstract || (venue ? `OpenReview submission (${venue})` : "OpenReview submission");

        artifacts.push({
          id: `openreview:${forumId}`,
          kind: "paper",
          source: "openreview",
          title,
          url: forumUrl,
          summary: truncateText(summaryText, 600),
          authors: (Array.isArray(note.content?.authors?.value) ? note.content.authors.value : [])
            .filter((a): a is string => typeof a === "string" && a.trim().length > 0)
            .slice(0, 8),
          publishedAt: ts ? new Date(ts).toISOString() : undefined,
          metrics: {},
          tags: [
            ...(venue ? [venue] : []),
            ...(note.content?.keywords?.value ?? []).slice(0, 6),
          ],
          links: dedupeLinks(links),
          canonicalKeys: [...canonicalKeys],
          sourceRank: idx,
          meta: {
            forumId,
            venue,
          },
        });
      }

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
        warning: `OpenReview search failed: ${formatError(err)}`,
      };
    }
  }
}

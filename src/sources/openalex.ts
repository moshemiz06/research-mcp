import type {
  AdapterStatus,
  ArtifactLink,
  ResearchArtifact,
  SearchQuery,
  SourceAdapter,
  SourceSearchResult,
} from "../types.js";
import { sharedHostBackoff } from "../utils/cache.js";
import { HttpError, fetchJson, formatError, stripHtml, truncateText } from "../utils/http.js";
import {
  classifyUrl,
  dedupeLinks,
  extractLinksAndKeysFromText,
  normalizeArxivId,
  normalizeDoi,
  recencyToCutoffDate,
  toIsoDate,
} from "../utils/identifiers.js";

export interface OpenAlexWork {
  id: string;
  doi?: string | null;
  title?: string | null;
  display_name?: string | null;
  publication_year?: number | null;
  publication_date?: string | null;
  cited_by_count?: number;
  ids?: {
    openalex?: string;
    doi?: string;
    pmid?: string;
  };
  open_access?: {
    is_oa?: boolean;
    oa_url?: string | null;
  };
  primary_location?: {
    landing_page_url?: string | null;
    pdf_url?: string | null;
    source?: { display_name?: string | null } | null;
  } | null;
  authorships?: Array<{
    author?: { display_name?: string | null };
  }>;
  concepts?: Array<{ display_name?: string; score?: number }>;
  topics?: Array<{ display_name?: string }>;
  abstract_inverted_index?: Record<string, number[]> | null;
  referenced_works?: string[];
  cited_by_api_url?: string;
}

interface OpenAlexResponse {
  results?: OpenAlexWork[];
}

export function reconstructAbstract(invertedIndex: Record<string, number[]> | null | undefined): string {
  if (!invertedIndex) return "";
  const pairs: Array<[number, string]> = [];
  for (const [word, positions] of Object.entries(invertedIndex)) {
    for (const pos of positions) {
      pairs.push([pos, word]);
    }
  }
  pairs.sort((a, b) => a[0] - b[0]);
  return pairs.map(([, word]) => word).join(" ");
}

export function openAlexParams(): URLSearchParams {
  const params = new URLSearchParams();
  if (process.env.OPENALEX_API_KEY?.trim()) {
    params.set("api_key", process.env.OPENALEX_API_KEY.trim());
  }
  if (process.env.OPENALEX_MAILTO?.trim()) {
    params.set("mailto", process.env.OPENALEX_MAILTO.trim());
  }
  return params;
}

export function normalizeOpenAlexWork(work: OpenAlexWork, rank: number): ResearchArtifact {
  const shortId = work.id.replace(/^https?:\/\/openalex\.org\//i, "");
  const canonicalKeys = new Set<string>([`openalex:${shortId.toLowerCase()}`]);
  const links: ArtifactLink[] = [];

  const doi = work.doi ? normalizeDoi(work.doi) : undefined;
  if (doi) {
    canonicalKeys.add(`doi:${doi}`);
    links.push({ type: "doi", url: `https://doi.org/${doi}`, canonicalKey: `doi:${doi}` });
    const arxivFromDoi = normalizeArxivId(doi);
    if (arxivFromDoi) {
      canonicalKeys.add(`arxiv:${arxivFromDoi}`);
      links.push({
        type: "arxiv",
        url: `https://arxiv.org/abs/${arxivFromDoi}`,
        canonicalKey: `arxiv:${arxivFromDoi}`,
      });
    }
  }

  for (const rawUrl of [
    work.open_access?.oa_url,
    work.primary_location?.landing_page_url,
    work.primary_location?.pdf_url,
  ]) {
    if (rawUrl && /^https?:\/\//i.test(rawUrl)) {
      const classified = classifyUrl(rawUrl);
      links.push(classified.link);
      for (const k of classified.canonicalKeys) canonicalKeys.add(k);
    }
  }

  const abstract = reconstructAbstract(work.abstract_inverted_index);
  if (abstract) {
    const extracted = extractLinksAndKeysFromText(abstract);
    links.push(...extracted.links);
    for (const k of extracted.canonicalKeys) canonicalKeys.add(k);
  }

  const primaryUrl =
    work.open_access?.oa_url ||
    work.primary_location?.landing_page_url ||
    (doi ? `https://doi.org/${doi}` : work.id);

  const authors = (work.authorships ?? [])
    .map((a) => a.author?.display_name)
    .filter((n): n is string => Boolean(n))
    .slice(0, 8);

  const tags = [
    ...(work.topics ?? []).map((t) => t.display_name).filter((n): n is string => Boolean(n)),
    ...(work.concepts ?? []).map((c) => c.display_name).filter((n): n is string => Boolean(n)),
  ].slice(0, 6);

  const venue = work.primary_location?.source?.display_name ?? undefined;

  return {
    id: `openalex:${shortId}`,
    kind: "paper",
    source: "openalex",
    title: work.display_name || work.title || shortId,
    url: primaryUrl,
    summary: truncateText(
      abstract || [venue, work.publication_year ? `(${work.publication_year})` : null].filter(Boolean).join(" "),
      600,
    ),
    authors,
    publishedAt: work.publication_date ?? (work.publication_year ? `${work.publication_year}-01-01` : undefined),
    metrics: {
      citations: work.cited_by_count,
    },
    tags,
    links: dedupeLinks(links),
    canonicalKeys: [...canonicalKeys],
    sourceRank: rank,
    meta: {
      openAlexId: shortId,
      doi,
      venue,
      citedByCount: work.cited_by_count,
      referencedCount: work.referenced_works?.length ?? 0,
    },
  };
}

interface CrossrefItem {
  DOI?: string;
  title?: string[];
  abstract?: string;
  URL?: string;
  "container-title"?: string[];
  "is-referenced-by-count"?: number;
  author?: Array<{ given?: string; family?: string; name?: string }>;
  published?: { "date-parts"?: number[][] };
  issued?: { "date-parts"?: number[][] };
  subject?: string[];
}

interface CrossrefResponse {
  message?: {
    items?: CrossrefItem[];
  };
}

function formatCrossrefDate(parts?: number[][]): string | undefined {
  const row = parts?.[0];
  if (!row || !row[0]) return undefined;
  const y = String(row[0]).padStart(4, "0");
  const m = String(row[1] ?? 1).padStart(2, "0");
  const d = String(row[2] ?? 1).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export async function searchCrossrefFallback(query: SearchQuery): Promise<ResearchArtifact[]> {
  const params = new URLSearchParams();
  params.set("query", query.query.trim());
  params.set("rows", String(Math.min(Math.max(query.limit, 1), 15)));
  params.set(
    "select",
    "DOI,title,abstract,URL,container-title,is-referenced-by-count,author,published,issued,subject",
  );
  const cutoff = recencyToCutoffDate(query.recency);
  if (cutoff) {
    params.set("filter", `from-pub-date:${toIsoDate(cutoff)}`);
  }
  if (query.sort === "popular") {
    params.set("sort", "is-referenced-by-count");
    params.set("order", "desc");
  } else if (query.sort === "recent") {
    params.set("sort", "published");
    params.set("order", "desc");
  }
  const data = await fetchJson<CrossrefResponse>(
    `https://api.crossref.org/works?${params.toString()}`,
    { timeoutMs: 5_000 },
  );

  const artifacts: ResearchArtifact[] = [];
  for (const [idx, item] of (data.message?.items ?? []).entries()) {
    const title = item.title?.[0]?.trim();
    if (!title) continue;
    const doi = item.DOI ? normalizeDoi(item.DOI) : undefined;
    const url = doi ? `https://doi.org/${doi}` : (item.URL || "");
    if (!url) continue;

    const canonicalKeys = new Set<string>();
    const links: ArtifactLink[] = [];
    if (doi) {
      canonicalKeys.add(`doi:${doi}`);
      links.push({ type: "doi", url: `https://doi.org/${doi}`, canonicalKey: `doi:${doi}` });
      const arxivFromDoi = normalizeArxivId(doi);
      if (arxivFromDoi) {
        canonicalKeys.add(`arxiv:${arxivFromDoi}`);
        links.push({
          type: "arxiv",
          url: `https://arxiv.org/abs/${arxivFromDoi}`,
          canonicalKey: `arxiv:${arxivFromDoi}`,
        });
      }
    }
    const abstract = item.abstract ? stripHtml(item.abstract) : "";
    const venue = item["container-title"]?.[0];
    const publishedAt =
      formatCrossrefDate(item.published?.["date-parts"]) ??
      formatCrossrefDate(item.issued?.["date-parts"]);
    const authors = (item.author ?? [])
      .map((a) => a.name || [a.given, a.family].filter(Boolean).join(" ").trim())
      .filter(Boolean)
      .slice(0, 6);

    artifacts.push({
      id: doi ? `doi:${doi}` : `crossref:${idx}`,
      kind: "paper",
      source: "openalex",
      title,
      url,
      summary: truncateText(
        abstract || [venue, publishedAt?.slice(0, 4) ? `(${publishedAt.slice(0, 4)})` : null].filter(Boolean).join(" "),
        550,
      ),
      authors,
      publishedAt,
      metrics: {
        citations: item["is-referenced-by-count"],
      },
      tags: [...(venue ? [venue] : []), ...(item.subject ?? [])].slice(0, 5),
      links: dedupeLinks(links),
      canonicalKeys: [...canonicalKeys],
      sourceRank: idx,
      meta: { doi, venue, fallback: "crossref" },
    });
  }
  return artifacts;
}

export class OpenAlexAdapter implements SourceAdapter {
  readonly id = "openalex" as const;
  readonly name = "OpenAlex";
  readonly description = "Cross-disciplinary scholarly papers & citation graph (science, math, CS, medicine, econ)";
  readonly domains = ["ai", "science", "math", "general"] as const satisfies Array<
    "ai" | "science" | "math" | "general"
  >;

  async getStatus(): Promise<AdapterStatus> {
    const hasKey = Boolean(process.env.OPENALEX_API_KEY?.trim());
    return {
      id: this.id,
      name: this.name,
      available: true,
      configured: true,
      backend: hasKey ? "keyed (OPENALEX_API_KEY)" : "public API + Crossref fallback",
      setupHint: hasKey
        ? undefined
        : "Optional: set OPENALEX_API_KEY for a dedicated free $1/day rate budget (https://openalex.org/settings/api).",
      domains: [...this.domains],
    };
  }

  async search(query: SearchQuery): Promise<SourceSearchResult> {
    const started = Date.now();
    const backoff = await sharedHostBackoff.getActive("openalex");
    if (backoff) {
      try {
        const fallbackArtifacts = await searchCrossrefFallback(query);
        return {
          source: this.id,
          artifacts: fallbackArtifacts,
          durationMs: Date.now() - started,
          backend: "crossref-fallback",
          warning: `OpenAlex cooling down (${backoff.reason}); served via Crossref fallback`,
        };
      } catch (fbErr) {
        return {
          source: this.id,
          artifacts: [],
          durationMs: Date.now() - started,
          warning: `OpenAlex cooling down (${backoff.reason}); Crossref fallback failed: ${formatError(fbErr)}`,
        };
      }
    }

    try {
      const params = openAlexParams();
      params.set("search", query.query.trim());
      params.set("per-page", String(Math.min(Math.max(query.limit, 1), 20)));

      const cutoff = recencyToCutoffDate(query.recency);
      if (cutoff) {
        params.set("filter", `from_publication_date:${toIsoDate(cutoff)}`);
      }
      if (query.sort === "popular") {
        params.set("sort", "cited_by_count:desc");
      } else if (query.sort === "recent") {
        params.set("sort", "publication_date:desc");
      }

      const url = `https://api.openalex.org/works?${params.toString()}`;
      const data = await fetchJson<OpenAlexResponse>(url, { timeoutMs: 5_000 });
      const artifacts = (data.results ?? []).map((w, idx) => normalizeOpenAlexWork(w, idx));

      return {
        source: this.id,
        artifacts,
        durationMs: Date.now() - started,
      };
    } catch (err) {
      const reason = formatError(err);
      if (err instanceof HttpError && err.status === 429) {
        await sharedHostBackoff.trip("openalex", 90_000, "HTTP 429");
      }
      try {
        const fallbackArtifacts = await searchCrossrefFallback(query);
        return {
          source: this.id,
          artifacts: fallbackArtifacts,
          durationMs: Date.now() - started,
          backend: "crossref-fallback",
          warning: `OpenAlex failed (${reason}); served via Crossref fallback`,
        };
      } catch {
        return {
          source: this.id,
          artifacts: [],
          durationMs: Date.now() - started,
          warning: `OpenAlex search failed: ${reason}`,
        };
      }
    }
  }
}

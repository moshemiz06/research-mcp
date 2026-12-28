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
  normalizeArxivId,
  normalizeDoi,
  recencyToCutoffDate,
} from "../utils/identifiers.js";

interface S2Paper {
  paperId: string;
  title?: string;
  abstract?: string | null;
  year?: number | null;
  publicationDate?: string | null;
  citationCount?: number;
  influentialCitationCount?: number;
  url?: string;
  venue?: string;
  externalIds?: {
    ArXiv?: string;
    DOI?: string;
  };
  openAccessPdf?: { url?: string } | null;
  authors?: Array<{ name?: string }>;
  fieldsOfStudy?: string[] | null;
}

interface S2SearchResponse {
  data?: S2Paper[];
}

export function s2Headers(): Record<string, string> {
  const key = process.env.SEMANTIC_SCHOLAR_API_KEY?.trim();
  return key ? { "x-api-key": key } : {};
}

export function normalizeS2Paper(paper: S2Paper, rank: number): ResearchArtifact {
  const canonicalKeys = new Set<string>([`s2:${paper.paperId}`]);
  const links: ArtifactLink[] = [];

  if (paper.url) {
    links.push({ type: "other", url: paper.url, label: "Semantic Scholar" });
  }

  const arxivId = paper.externalIds?.ArXiv ? normalizeArxivId(paper.externalIds.ArXiv) : undefined;
  if (arxivId) {
    canonicalKeys.add(`arxiv:${arxivId}`);
    links.push({ type: "arxiv", url: `https://arxiv.org/abs/${arxivId}`, canonicalKey: `arxiv:${arxivId}` });
  }

  const doi = paper.externalIds?.DOI ? normalizeDoi(paper.externalIds.DOI) : undefined;
  if (doi) {
    canonicalKeys.add(`doi:${doi}`);
    links.push({ type: "doi", url: `https://doi.org/${doi}`, canonicalKey: `doi:${doi}` });
  }

  if (paper.openAccessPdf?.url) {
    links.push({ type: "pdf", url: paper.openAccessPdf.url });
  }

  if (paper.abstract) {
    const extracted = extractLinksAndKeysFromText(paper.abstract);
    links.push(...extracted.links);
    for (const k of extracted.canonicalKeys) canonicalKeys.add(k);
  }

  const primaryUrl =
    (arxivId ? `https://arxiv.org/abs/${arxivId}` : undefined) ||
    paper.openAccessPdf?.url ||
    paper.url ||
    `https://www.semanticscholar.org/paper/${paper.paperId}`;

  return {
    id: `s2:${paper.paperId}`,
    kind: "paper",
    source: "semanticscholar",
    title: paper.title || paper.paperId,
    url: primaryUrl,
    summary: truncateText(paper.abstract || paper.venue || "", 600),
    authors: (paper.authors ?? [])
      .map((a) => a.name)
      .filter((n): n is string => Boolean(n))
      .slice(0, 8),
    publishedAt: paper.publicationDate ?? (paper.year ? `${paper.year}-01-01` : undefined),
    metrics: {
      citations: paper.citationCount,
    },
    tags: (paper.fieldsOfStudy ?? []).slice(0, 6),
    links: dedupeLinks(links),
    canonicalKeys: [...canonicalKeys],
    sourceRank: rank,
    meta: {
      s2PaperId: paper.paperId,
      arxivId,
      doi,
      venue: paper.venue,
      influentialCitationCount: paper.influentialCitationCount,
    },
  };
}

export class SemanticScholarAdapter implements SourceAdapter {
  readonly id = "semanticscholar" as const;
  readonly name = "Semantic Scholar";
  readonly description = "Academic papers with citation and influential-citation counts";
  readonly domains = ["ai", "science", "math", "general"] as const satisfies Array<
    "ai" | "science" | "math" | "general"
  >;

  async getStatus(): Promise<AdapterStatus> {
    const hasKey = Boolean(process.env.SEMANTIC_SCHOLAR_API_KEY?.trim());
    return {
      id: this.id,
      name: this.name,
      available: true,
      configured: hasKey,
      backend: hasKey ? "keyed (SEMANTIC_SCHOLAR_API_KEY)" : "public API (shared rate limit; opt-in)",
      setupHint: hasKey
        ? undefined
        : "Optional: set SEMANTIC_SCHOLAR_API_KEY to enable Semantic Scholar automatically in default searches (otherwise OpenAlex + arXiv handle academic search without 429 limits).",
      domains: [...this.domains],
    };
  }

  async search(query: SearchQuery): Promise<SourceSearchResult> {
    const started = Date.now();
    try {
      const fields = [
        "paperId",
        "title",
        "abstract",
        "year",
        "publicationDate",
        "citationCount",
        "influentialCitationCount",
        "url",
        "venue",
        "externalIds",
        "openAccessPdf",
        "authors",
        "fieldsOfStudy",
      ].join(",");

      const params = new URLSearchParams({
        query: query.query.trim(),
        limit: String(Math.min(Math.max(query.limit, 1), 20)),
        fields,
      });

      const cutoff = recencyToCutoffDate(query.recency);
      if (cutoff) {
        params.set("year", `${cutoff.getUTCFullYear()}-`);
      }

      const url = `https://api.semanticscholar.org/graph/v1/paper/search?${params.toString()}`;
      const data = await fetchJson<S2SearchResponse>(url, {
        headers: s2Headers(),
        timeoutMs: 10_000,
      });

      const artifacts = (data.data ?? []).map((p, idx) => normalizeS2Paper(p, idx));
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
        warning: `Semantic Scholar search failed: ${formatError(err)}`,
      };
    }
  }
}

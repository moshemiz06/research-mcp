import { XMLParser } from "fast-xml-parser";
import type {
  AdapterStatus,
  ArtifactLink,
  ResearchArtifact,
  SearchQuery,
  SourceAdapter,
  SourceSearchResult,
} from "../types.js";
import { fetchText, formatError, truncateText } from "../utils/http.js";
import {
  dedupeLinks,
  extractLinksAndKeysFromText,
  normalizeArxivId,
  normalizeDoi,
  recencyToCutoffDate,
} from "../utils/identifiers.js";
import { relaxLexicalQuery, toLexicalQuery } from "../utils/query.js";

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  removeNSPrefix: true,
});

interface ArxivAtomEntry {
  id?: string;
  title?: string;
  summary?: string;
  published?: string;
  updated?: string;
  author?: Array<{ name?: string }> | { name?: string };
  category?: Array<{ "@_term"?: string }> | { "@_term"?: string };
  doi?: string;
  comment?: string;
}

export function parseArxivFeed(xml: string): ResearchArtifact[] {
  const parsed = xmlParser.parse(xml) as {
    feed?: { entry?: ArxivAtomEntry | ArxivAtomEntry[] };
  };
  const rawEntries = parsed.feed?.entry;
  if (!rawEntries) return [];
  const entries = Array.isArray(rawEntries) ? rawEntries : [rawEntries];

  const artifacts: ResearchArtifact[] = [];
  for (const [idx, entry] of entries.entries()) {
    const rawId = entry.id ?? "";
    const arxivId = normalizeArxivId(rawId);
    if (!arxivId) continue;

    const title = (entry.title ?? "").replace(/\s+/g, " ").trim();
    const summary = (entry.summary ?? "").replace(/\s+/g, " ").trim();
    const comment = typeof entry.comment === "string" ? entry.comment.trim() : "";

    const rawAuthors = entry.author
      ? Array.isArray(entry.author)
        ? entry.author
        : [entry.author]
      : [];
    const authors = rawAuthors
      .map((a) => a.name?.trim())
      .filter((n): n is string => Boolean(n))
      .slice(0, 10);

    const rawCats = entry.category
      ? Array.isArray(entry.category)
        ? entry.category
        : [entry.category]
      : [];
    const tags = rawCats
      .map((c) => c["@_term"])
      .filter((t): t is string => Boolean(t))
      .slice(0, 8);

    const canonicalKeys = new Set<string>([`arxiv:${arxivId}`]);
    const links: ArtifactLink[] = [
      { type: "arxiv", url: `https://arxiv.org/abs/${arxivId}`, canonicalKey: `arxiv:${arxivId}` },
      { type: "pdf", url: `https://arxiv.org/pdf/${arxivId}.pdf`, canonicalKey: `arxiv:${arxivId}` },
    ];

    if (entry.doi) {
      const doi = normalizeDoi(entry.doi);
      if (doi) {
        canonicalKeys.add(`doi:${doi}`);
        links.push({ type: "doi", url: `https://doi.org/${doi}`, canonicalKey: `doi:${doi}` });
      }
    }

    // Authors frequently put GitHub/project URLs in summary or comment!
    const extracted = extractLinksAndKeysFromText(`${summary}\n${comment}`);
    links.push(...extracted.links);
    for (const k of extracted.canonicalKeys) canonicalKeys.add(k);

    artifacts.push({
      id: `arxiv:${arxivId}`,
      kind: "paper",
      source: "arxiv",
      title,
      url: `https://arxiv.org/abs/${arxivId}`,
      summary: truncateText(summary, 650),
      authors,
      publishedAt: entry.published,
      updatedAt: entry.updated,
      metrics: {},
      tags,
      links: dedupeLinks(links),
      canonicalKeys: [...canonicalKeys],
      sourceRank: idx,
      meta: {
        arxivId,
        comment: comment || undefined,
      },
    });
  }
  return artifacts;
}

function buildArxivSearchQuery(queryText: string, query: SearchQuery): string {
  const cleaned = toLexicalQuery(queryText, 5).replace(/[()"]/g, " ");
  const terms = cleaned
    .split(/\s+/)
    .filter((t) => t.length > 0)
    .slice(0, 6);
  const expr = terms.length > 1 ? terms.map((t) => `all:${t}`).join(" AND ") : `all:${cleaned || queryText.trim()}`;

  const filters: string[] = [`(${expr})`];
  if (query.filters?.arxivCategory) {
    filters.push(`cat:${query.filters.arxivCategory}`);
  } else if (query.domain === "math") {
    filters.push("(cat:math.* OR cat:stat.*)");
  }
  return filters.join(" AND ");
}

export class ArxivAdapter implements SourceAdapter {
  readonly id = "arxiv" as const;
  readonly name = "arXiv";
  readonly description = "Preprints in AI, CS, math, physics, quantitative biology, statistics, and economics";
  readonly domains = ["ai", "science", "math", "general"] as const satisfies Array<
    "ai" | "science" | "math" | "general"
  >;

  async getStatus(): Promise<AdapterStatus> {
    return {
      id: this.id,
      name: this.name,
      available: true,
      configured: true,
      backend: "public Atom API",
      domains: [...this.domains],
    };
  }

  async search(query: SearchQuery): Promise<SourceSearchResult> {
    const started = Date.now();
    try {
      const fetchFeed = async (text: string): Promise<ResearchArtifact[]> => {
        const params = new URLSearchParams({
          search_query: buildArxivSearchQuery(text, query),
          start: "0",
          max_results: String(Math.min(Math.max(query.limit, 1), 20)),
          sortBy: query.sort === "recent" ? "submittedDate" : "relevance",
          sortOrder: "descending",
        });
        const url = `https://export.arxiv.org/api/query?${params.toString()}`;
        const xml = await fetchText(url, {
          headers: { accept: "application/atom+xml, application/xml" },
          timeoutMs: 15_000,
        });
        return parseArxivFeed(xml);
      };

      let artifacts = await fetchFeed(query.query);
      if (artifacts.length < 2) {
        const relaxed = relaxLexicalQuery(query.query);
        if (relaxed) {
          const extra = await fetchFeed(relaxed).catch(() => [] as ResearchArtifact[]);
          const seen = new Set(artifacts.map((a) => a.id));
          for (const paper of extra) {
            if (!seen.has(paper.id)) {
              seen.add(paper.id);
              artifacts.push(paper);
            }
          }
        }
      }

      const cutoff = recencyToCutoffDate(query.recency);
      if (cutoff) {
        artifacts = artifacts.filter((a) => {
          const ts = a.publishedAt ? Date.parse(a.publishedAt) : NaN;
          return Number.isNaN(ts) || ts >= cutoff.getTime();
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
        warning: `arXiv search failed: ${formatError(err)}`,
      };
    }
  }
}

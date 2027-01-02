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
import { distillLongQuery, relaxLexicalQuery, toLexicalQuery } from "../utils/query.js";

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
      summary: truncateText(summary, 1600),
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

function extractExplicitArxivIds(text: string): string[] {
  const matches = text.match(/\b\d{4}\.\d{4,5}(?:v\d+)?\b/g) ?? [];
  return [...new Set(matches.map((m) => m.replace(/v\d+$/i, "")))].slice(0, 5);
}

const ARXIV_GENERIC_MODIFIERS = new Set([
  "text",
  "data",
  "empirical",
  "evidence",
  "study",
  "studies",
  "paper",
  "papers",
  "scores",
  "score",
  "benchmark",
  "benchmarks",
  "evaluation",
  "retrieval",
  "rag",
  "method",
  "methods",
  "system",
  "systems",
  "model",
  "models",
  "performance",
  "results",
  "lossless",
  "near-lossless",
  "training-free",
  "open-weight",
  "open-weights",
  "frozen",
  "prevents",
  "preventing",
  "late",
  "approach",
  "approaches",
  "framework",
  "frameworks",
  "algorithm",
  "algorithms",
  "technique",
  "techniques",
  "novel",
  "improved",
  "efficient",
  "effective",
  "simple",
  "scalable",
  "fast",
  "large",
  "small",
  "current",
  "recent",
  "latest",
  "2025",
  "2026",
  "2027",
]);

const FRESHNESS_CUE_REGEX =
  /\b(?:fresh|recent|new|newest|latest|2025|2026|2027|still|today|safe|blindly|empirical|evidence|current|now|changed|state\s+of)\b/i;

function formatArxivDateBound(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}`;
}

export function buildArxivSearchQuery(
  queryText: string,
  query: SearchQuery,
  options: { maxTerms?: number; submittedSince?: Date; now?: Date } = {},
): string {
  const maxTerms = options.maxTerms ?? 4;
  const cleaned = toLexicalQuery(queryText, 12).replace(/[()"]/g, " ");
  const allTerms = cleaned
    .split(/\s+/)
    .filter((t) => t.length > 0 && !/^\d{4}\.\d{4,5}(?:v\d+)?$/i.test(t) && !/^arxiv$/i.test(t));

  let terms: string[];
  if (allTerms.length > maxTerms) {
    const specific = allTerms.filter((t) => !ARXIV_GENERIC_MODIFIERS.has(t.toLowerCase()));
    if (specific.length >= Math.min(2, maxTerms)) {
      terms = specific.slice(0, maxTerms);
    } else {
      const seen = new Set(specific.map((t) => t.toLowerCase()));
      terms = [
        ...specific,
        ...allTerms.filter((t) => !seen.has(t.toLowerCase())),
      ].slice(0, maxTerms);
    }
  } else {
    terms = allTerms.slice(0, maxTerms);
  }

  const expr =
    terms.length > 1
      ? terms.map((t) => `all:${t}`).join(" AND ")
      : `all:${terms[0] || cleaned || queryText.trim()}`;

  const filters: string[] = [`(${expr})`];
  if (query.filters?.arxivCategory) {
    filters.push(`cat:${query.filters.arxivCategory}`);
  } else if (query.domain === "math") {
    filters.push("(cat:math.* OR cat:stat.*)");
  }

  const since = options.submittedSince ?? recencyToCutoffDate(query.recency);
  if (since) {
    const end = new Date((options.now?.getTime() ?? Date.now()) + 24 * 60 * 60 * 1000);
    filters.push(`submittedDate:[${formatArxivDateBound(since)} TO ${formatArxivDateBound(end)}]`);
  }

  return filters.join(" AND ");
}

async function fetchArxivAbsFallback(arxivId: string): Promise<ResearchArtifact | undefined> {
  try {
    const html = await fetchText(`https://arxiv.org/abs/${encodeURIComponent(arxivId)}`, {
      headers: { accept: "text/html" },
      timeoutMs: 8_000,
    });
    const title = html
      .match(/<meta\s+name="citation_title"\s+content="([^"]+)"/i)?.[1]
      ?.replace(/\s+/g, " ")
      .trim();
    if (!title) return undefined;

    const absRaw = html.match(/<blockquote\s+class="abstract[^"]*"[^>]*>([\s\S]*?)<\/blockquote>/i)?.[1] ?? "";
    const summary = absRaw
      .replace(/<span[^>]*class="descriptor"[^>]*>[\s\S]*?<\/span>/gi, "")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim();

    const dateline = html.match(/<div\s+class="dateline"[^>]*>([\s\S]*?)<\/div>/i)?.[1] ?? "";
    const subMatch = dateline.match(/Submitted on\s+(\d{1,2}\s+[A-Za-z]{3,9}\s+\d{4})/i);
    const revMatch = dateline.match(/last revised\s+(\d{1,2}\s+[A-Za-z]{3,9}\s+\d{4})/i);
    const citationDate = html.match(/<meta\s+name="citation_date"\s+content="([^"]+)"/i)?.[1];
    const toIso = (raw?: string): string | undefined => {
      if (!raw) return undefined;
      const ts = Date.parse(raw);
      return Number.isNaN(ts) ? undefined : new Date(ts).toISOString();
    };
    const publishedAt = toIso(subMatch?.[1]) ?? toIso(citationDate);
    const updatedAt = toIso(revMatch?.[1]) ?? publishedAt;

    const authors = [...html.matchAll(/<meta\s+name="citation_author"\s+content="([^"]+)"/gi)]
      .map((m) => m[1]!.trim())
      .slice(0, 10);

    const canonicalKeys = new Set<string>([`arxiv:${arxivId}`]);
    const links: ArtifactLink[] = [
      { type: "arxiv", url: `https://arxiv.org/abs/${arxivId}`, canonicalKey: `arxiv:${arxivId}` },
      { type: "pdf", url: `https://arxiv.org/pdf/${arxivId}.pdf`, canonicalKey: `arxiv:${arxivId}` },
    ];
    const extracted = extractLinksAndKeysFromText(summary);
    links.push(...extracted.links);
    for (const k of extracted.canonicalKeys) canonicalKeys.add(k);

    return {
      id: `arxiv:${arxivId}`,
      kind: "paper",
      source: "arxiv",
      title,
      url: `https://arxiv.org/abs/${arxivId}`,
      summary: truncateText(
        [dateline.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim(), summary]
          .filter(Boolean)
          .join(" — "),
        1100,
      ),
      authors,
      publishedAt,
      updatedAt,
      metrics: {},
      tags: [],
      links: dedupeLinks(links),
      canonicalKeys: [...canonicalKeys],
      sourceRank: -1,
      meta: { arxivId },
    };
  } catch {
    return undefined;
  }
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
      const explicitIds = extractExplicitArxivIds(query.query);
      if (explicitIds.length > 0) {
        let directHits: ResearchArtifact[] = [];
        try {
          const url = `https://export.arxiv.org/api/query?id_list=${encodeURIComponent(explicitIds.join(","))}`;
          const xml = await fetchText(url, {
            headers: { accept: "application/atom+xml, application/xml" },
            timeoutMs: 8_000,
          });
          directHits = parseArxivFeed(xml).map((a) => ({ ...a, sourceRank: -1 }));
        } catch {
          // Fall back cleanly to arxiv.org/abs/<id> HTML metadata when export API rate-limits (429)
          const fallback = await Promise.all(explicitIds.map((id) => fetchArxivAbsFallback(id)));
          directHits = fallback.filter((a): a is ResearchArtifact => Boolean(a));
        }
        return {
          source: this.id,
          artifacts: directHits,
          durationMs: Date.now() - started,
        };
      }

      const fetchFeed = async (
        text: string,
        opts: {
          sortBy?: "relevance" | "submittedDate";
          maxResults?: number;
          maxTerms?: number;
          submittedSince?: Date;
        } = {},
      ): Promise<ResearchArtifact[]> => {
        const sortBy = opts.sortBy ?? (query.sort === "recent" ? "submittedDate" : "relevance");
        const maxResults = opts.maxResults ?? Math.min(Math.max(query.limit, 1), 20);
        const params = new URLSearchParams({
          search_query: buildArxivSearchQuery(text, query, {
            maxTerms: opts.maxTerms,
            submittedSince: opts.submittedSince,
          }),
          start: "0",
          max_results: String(maxResults),
          sortBy,
          sortOrder: "descending",
        });
        const url = `https://export.arxiv.org/api/query?${params.toString()}`;
        const xml = await fetchText(url, {
          headers: { accept: "application/atom+xml, application/xml" },
          timeoutMs: 12_000,
        });
        return parseArxivFeed(xml);
      };

      let artifacts: ResearchArtifact[];
      if (query.preferFresh && query.recency === "any") {
        const hasFreshCue = query.sort === "recent" || FRESHNESS_CUE_REGEX.test(query.query);
        if (hasFreshCue) {
          // Single newest-first call over core technical terms so brand-new unnamed empirical papers surface immediately
          artifacts = await fetchFeed(query.query, {
            sortBy: "submittedDate",
            maxTerms: 3,
          });
        } else {
          // Single relevance-ranked call scoped to the last 12 months; falls back to all-time only if <2 hits
          const twelveMonthsAgo = new Date(Date.now() - 365 * 24 * 60 * 60 * 1000);
          artifacts = await fetchFeed(query.query, {
            sortBy: "relevance",
            maxTerms: 4,
            submittedSince: twelveMonthsAgo,
          });
        }
        if (artifacts.length < 2) {
          const allTime = await fetchFeed(query.query, {
            sortBy: "relevance",
            maxTerms: 3,
          }).catch(() => [] as ResearchArtifact[]);
          const seen = new Set(artifacts.map((a) => a.id));
          for (const paper of allTime) {
            if (!seen.has(paper.id)) {
              seen.add(paper.id);
              artifacts.push(paper);
            }
          }
        }
      } else {
        artifacts = await fetchFeed(query.query);
        if (artifacts.length < 2) {
          const distilled = distillLongQuery(query.query);
          const fallbackQuery = distilled[1] ?? distilled[0] ?? relaxLexicalQuery(query.query);
          if (fallbackQuery) {
            const extra = await fetchFeed(fallbackQuery, { maxTerms: 3 }).catch(
              () => [] as ResearchArtifact[],
            );
            const seen = new Set(artifacts.map((a) => a.id));
            for (const paper of extra) {
              if (!seen.has(paper.id)) {
                seen.add(paper.id);
                artifacts.push(paper);
              }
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

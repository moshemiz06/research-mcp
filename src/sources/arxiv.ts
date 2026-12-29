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
      summary: truncateText(summary, 1100),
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

function buildArxivSearchQuery(queryText: string, query: SearchQuery): string {
  const cleaned = toLexicalQuery(queryText, 4).replace(/[()"]/g, " ");
  const terms = cleaned
    .split(/\s+/)
    .filter((t) => t.length > 0 && !/^\d{4}\.\d{4,5}(?:v\d+)?$/i.test(t) && !/^arxiv$/i.test(t))
    .slice(0, 4);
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
        sortBy: "relevance" | "submittedDate" = query.sort === "recent" ? "submittedDate" : "relevance",
        maxResults = Math.min(Math.max(query.limit, 1), 20),
      ): Promise<ResearchArtifact[]> => {
        const params = new URLSearchParams({
          search_query: buildArxivSearchQuery(text, query),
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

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

interface ExaSearchResponse {
  results?: Array<{
    id?: string;
    url: string;
    title?: string;
    author?: string;
    publishedDate?: string;
    text?: string;
    highlights?: string[];
  }>;
}

export class ExaAdapter implements SourceAdapter {
  readonly id = "exa" as const;
  readonly name = "Exa Semantic Web";
  readonly description = "Semantic search across technical blogs, Substacks, lab posts, docs, and project pages";
  readonly domains = ["ai", "science", "math", "software", "general"] as const satisfies Array<
    "ai" | "science" | "math" | "software" | "general"
  >;

  async getStatus(): Promise<AdapterStatus> {
    const hasKey = Boolean(process.env.EXA_API_KEY?.trim());
    return {
      id: this.id,
      name: this.name,
      available: hasKey,
      configured: hasKey,
      backend: hasKey ? "Exa Search API (EXA_API_KEY)" : undefined,
      reason: hasKey ? undefined : "EXA_API_KEY not set",
      setupHint: hasKey
        ? undefined
        : "Optional: set EXA_API_KEY to include semantic search over blogs, Substacks, and research websites.",
      domains: [...this.domains],
    };
  }

  async search(query: SearchQuery): Promise<SourceSearchResult> {
    const started = Date.now();
    const apiKey = process.env.EXA_API_KEY?.trim();
    if (!apiKey) {
      return {
        source: this.id,
        artifacts: [],
        durationMs: Date.now() - started,
        warning: "Exa is not configured (set EXA_API_KEY).",
      };
    }

    try {
      const body: Record<string, unknown> = {
        query: query.query.trim(),
        numResults: Math.min(Math.max(query.limit, 1), 15),
        type: "auto",
        contents: {
          highlights: { numSentences: 3 },
        },
      };
      const cutoff = recencyToCutoffDate(query.recency);
      if (cutoff) {
        body.startPublishedDate = cutoff.toISOString();
      }

      const data = await fetchJson<ExaSearchResponse>("https://api.exa.ai/search", {
        method: "POST",
        headers: {
          "x-api-key": apiKey,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
        timeoutMs: 12_000,
      });

      const artifacts: ResearchArtifact[] = (data.results ?? []).map((item, idx) => {
        const classified = classifyUrl(item.url);
        const canonicalKeys = new Set<string>(classified.canonicalKeys);
        const links: ArtifactLink[] = [classified.link];

        const summary = item.highlights?.join(" ") || item.text || "";
        const extracted = extractLinksAndKeysFromText(summary);
        links.push(...extracted.links);
        for (const k of extracted.canonicalKeys) canonicalKeys.add(k);

        return {
          id: `exa:${item.id || item.url}`,
          kind: "webpage",
          source: "exa",
          title: item.title || item.url,
          url: item.url,
          summary: truncateText(summary, 550),
          authors: item.author ? [item.author] : [],
          publishedAt: item.publishedDate,
          metrics: {},
          tags: ["web"],
          links: dedupeLinks(links),
          canonicalKeys: [...canonicalKeys],
          sourceRank: idx,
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
        warning: `Exa search failed: ${formatError(err)}`,
      };
    }
  }
}

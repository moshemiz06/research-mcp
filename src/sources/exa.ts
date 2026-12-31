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
      const cutoff = recencyToCutoffDate(query.recency);
      const runExaCall = async (includeDomains?: string[], numResults = 10) => {
        const body: Record<string, unknown> = {
          query: query.query.trim(),
          numResults: Math.min(Math.max(numResults, 1), 15),
          type: "auto",
          contents: {
            highlights: { numSentences: 3 },
          },
        };
        if (cutoff) {
          body.startPublishedDate = cutoff.toISOString();
        }
        if (includeDomains && includeDomains.length > 0) {
          body.includeDomains = includeDomains;
        }

        const data = await fetchJson<ExaSearchResponse>("https://api.exa.ai/search", {
          method: "POST",
          headers: {
            "x-api-key": apiKey,
            "content-type": "application/json",
          },
          body: JSON.stringify(body),
          timeoutMs: query.deadlineMs ? Math.min(12_000, query.deadlineMs) : 12_000,
        });
        return data.results ?? [];
      };

      const explicitDomains = query.filters?.includeDomains;
      const runSiteBridge =
        !explicitDomains &&
        (query.deadlineMs === undefined || query.deadlineMs >= 4_500);

      // When EXA_API_KEY is configured, pair general semantic web search with a targeted
      // primary-platform semantic bridge over GitHub, Hugging Face, and HN so keyword-only
      // platforms also gain semantic recall.
      const [webResults, platformResults] = runSiteBridge
        ? await Promise.all([
            runExaCall(undefined, Math.min(query.limit, 10)),
            runExaCall(["github.com", "huggingface.co", "news.ycombinator.com"], 6).catch(
              () => [] as NonNullable<ExaSearchResponse["results"]>,
            ),
          ])
        : [await runExaCall(explicitDomains, query.limit), [] as NonNullable<ExaSearchResponse["results"]>];

      const seenUrls = new Set<string>();
      const mergedItems: NonNullable<ExaSearchResponse["results"]> = [];
      for (const item of [...webResults, ...platformResults]) {
        if (!item.url || seenUrls.has(item.url)) continue;
        seenUrls.add(item.url);
        mergedItems.push(item);
      }

      const artifacts: ResearchArtifact[] = mergedItems.map((item, idx) => {
        const classified = classifyUrl(item.url);
        const canonicalKeys = new Set<string>(classified.canonicalKeys);
        const links: ArtifactLink[] = [classified.link];

        const summary = item.highlights?.join(" ") || item.text || "";
        const extracted = extractLinksAndKeysFromText(summary);
        links.push(...extracted.links);
        for (const k of extracted.canonicalKeys) canonicalKeys.add(k);

        const inferredKind =
          classified.link.type === "github"
            ? "repo"
            : classified.link.type === "arxiv"
              ? "paper"
              : classified.link.type === "discussion"
                ? "discussion"
                : "webpage";

        return {
          id: `exa:${item.id || item.url}`,
          kind: inferredKind,
          source: "exa",
          title: item.title || item.url,
          url: item.url,
          summary: truncateText(summary, 550),
          authors: item.author ? [item.author] : [],
          publishedAt: item.publishedDate,
          metrics: {},
          tags: ["web", "semantic"],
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

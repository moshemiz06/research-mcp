import type {
  AdapterStatus,
  ArtifactLink,
  ResearchArtifact,
  SearchQuery,
  SourceAdapter,
  SourceSearchResult,
} from "../types.js";
import { sharedHostBackoff } from "../utils/cache.js";
import { fetchJson, formatError, stripHtml, truncateText } from "../utils/http.js";
import {
  dedupeLinks,
  extractLinksAndKeysFromText,
  normalizeDoi,
  recencyToCutoffDate,
} from "../utils/identifiers.js";
import { toLexicalQuery } from "../utils/query.js";

interface KaggleDatasetItem {
  ref?: string;
  title?: string;
  titleNullable?: string;
  subtitle?: string;
  subtitleNullable?: string;
  url?: string;
  urlNullable?: string;
  creatorName?: string;
  creatorNameNullable?: string;
  licenseName?: string;
  licenseNameNullable?: string;
  downloadCount?: number;
  voteCount?: number;
  lastUpdated?: string;
  tags?: Array<{ name?: string; nameNullable?: string }>;
}

interface ZenodoSearchResponse {
  hits?: {
    hits?: Array<{
      id: number;
      doi?: string;
      doi_url?: string;
      created?: string;
      modified?: string;
      links?: { self_html?: string; html?: string };
      metadata?: {
        title?: string;
        description?: string;
        publication_date?: string;
        resource_type?: { type?: string; title?: string };
        creators?: Array<{ name?: string }>;
        keywords?: string[];
        related_identifiers?: Array<{ identifier?: string; relation?: string }>;
      };
      stats?: {
        downloads?: number;
        views?: number;
      };
    }>;
  };
}

export class DatasetsAdapter implements SourceAdapter {
  readonly id = "datasets" as const;
  readonly name = "Datasets (Kaggle & Zenodo)";
  readonly description = "Public ML benchmarks, Kaggle datasets, and Zenodo open scientific datasets & artifacts";
  readonly domains = ["ai", "science", "math", "general"] as const satisfies Array<
    "ai" | "science" | "math" | "general"
  >;

  async getStatus(): Promise<AdapterStatus> {
    return {
      id: this.id,
      name: this.name,
      available: true,
      configured: true,
      backend: "Kaggle public datasets API + Zenodo REST API",
      domains: [...this.domains],
    };
  }

  async search(query: SearchQuery): Promise<SourceSearchResult> {
    const started = Date.now();
    const q = encodeURIComponent(toLexicalQuery(query.query, 4) || query.query.trim());
    const perSource = Math.max(3, Math.min(Math.ceil(query.limit / 2), 8));
    const cutoff = recencyToCutoffDate(query.recency);
    const warnings: string[] = [];

    const kaggleSort =
      query.sort === "popular" ? "votes" : query.sort === "recent" ? "updated" : "hottest";
    const zenodoSort = query.sort === "recent" ? "mostrecent" : "bestmatch";

    const zenodoBackoff = await sharedHostBackoff.getActive("zenodo");
    const [kaggleRes, zenodoRes] = await Promise.allSettled([
      fetchJson<KaggleDatasetItem[]>(
        `https://www.kaggle.com/api/v1/datasets/list?search=${q}&sortBy=${kaggleSort}&page=1`,
        { timeoutMs: 6_000 },
      ),
      zenodoBackoff
        ? Promise.reject(new Error(`cooling down (${zenodoBackoff.reason})`))
        : fetchJson<ZenodoSearchResponse>(
            `https://zenodo.org/api/records?q=${q}&sort=${zenodoSort}&size=${perSource}`,
            { timeoutMs: 4_500 },
          ),
    ]);

    const artifacts: ResearchArtifact[] = [];

    if (kaggleRes.status === "fulfilled") {
      for (const [idx, item] of (kaggleRes.value ?? []).slice(0, perSource).entries()) {
        const title = item.title || item.titleNullable;
        const url = item.url || item.urlNullable;
        if (!title || !url) continue;

        const ref = item.ref || url.replace(/^https?:\/\/(?:www\.)?kaggle\.com\/datasets\//i, "");
        const slug = ref.toLowerCase();
        const subtitle = item.subtitle || item.subtitleNullable || "";
        const creator = item.creatorName || item.creatorNameNullable;
        const license = item.licenseName || item.licenseNameNullable;

        artifacts.push({
          id: `kaggle:${slug}`,
          kind: "dataset",
          source: "datasets",
          title: `Kaggle: ${title}`,
          url,
          summary: truncateText(
            [subtitle, license ? `License: ${license}` : null].filter(Boolean).join(" · ") ||
              "Kaggle dataset",
            450,
          ),
          authors: creator ? [creator] : [],
          updatedAt: item.lastUpdated,
          metrics: {
            downloads: item.downloadCount,
            upvotes: item.voteCount,
          },
          tags: [
            "kaggle",
            ...(item.tags ?? [])
              .map((t) => t.name || t.nameNullable)
              .filter((n): n is string => Boolean(n))
              .slice(0, 5),
          ],
          links: [{ type: "other", url, label: "Kaggle Dataset" }],
          canonicalKeys: [`kaggle:${slug}`],
          sourceRank: idx,
        });
      }
    } else {
      warnings.push(`Kaggle: ${formatError(kaggleRes.reason)}`);
    }

    if (zenodoRes.status === "fulfilled") {
      for (const [idx, rec] of (zenodoRes.value.hits?.hits ?? []).entries()) {
        const meta = rec.metadata;
        const title = meta?.title?.trim();
        if (!title) continue;

        const htmlUrl = rec.links?.self_html || rec.links?.html || `https://zenodo.org/records/${rec.id}`;
        const canonicalKeys = new Set<string>([`zenodo:${rec.id}`]);
        const links: ArtifactLink[] = [{ type: "other", url: htmlUrl, label: "Zenodo" }];

        const doi = rec.doi ? normalizeDoi(rec.doi) : undefined;
        if (doi) {
          canonicalKeys.add(`doi:${doi}`);
          links.push({ type: "doi", url: `https://doi.org/${doi}`, canonicalKey: `doi:${doi}` });
        }

        const desc = meta?.description ? stripHtml(meta.description) : "";
        const extracted = extractLinksAndKeysFromText(desc);
        links.push(...extracted.links);
        for (const k of extracted.canonicalKeys) canonicalKeys.add(k);

        for (const rel of meta?.related_identifiers ?? []) {
          if (rel.identifier && /^https?:\/\//i.test(rel.identifier)) {
            const relExt = extractLinksAndKeysFromText(rel.identifier);
            links.push(...relExt.links);
            for (const k of relExt.canonicalKeys) canonicalKeys.add(k);
          }
        }

        const resType = meta?.resource_type?.type?.toLowerCase();
        const kind: ResearchArtifact["kind"] =
          resType === "software"
            ? "repo"
            : resType === "publication" ||
                resType === "preprint" ||
                resType === "poster" ||
                resType === "presentation"
              ? "paper"
              : "dataset";
        artifacts.push({
          id: `zenodo:${rec.id}`,
          kind,
          source: "datasets",
          title: `Zenodo: ${title}`,
          url: htmlUrl,
          summary: truncateText(
            desc || meta?.resource_type?.title || "Zenodo open scientific record",
            500,
          ),
          authors: (meta?.creators ?? [])
            .map((c) => c.name)
            .filter((n): n is string => Boolean(n))
            .slice(0, 6),
          publishedAt: meta?.publication_date || rec.created,
          updatedAt: rec.modified,
          metrics: {
            downloads: rec.stats?.downloads,
          },
          tags: [
            "zenodo",
            ...(meta?.resource_type?.type ? [meta.resource_type.type] : []),
            ...(meta?.keywords ?? []).slice(0, 5),
          ],
          links: dedupeLinks(links),
          canonicalKeys: [...canonicalKeys],
          sourceRank: idx + 1,
        });
      }
    } else {
      const reason = formatError(zenodoRes.reason);
      if (!zenodoBackoff && /timed out/i.test(reason)) {
        await sharedHostBackoff.trip("zenodo", 60_000, "timeout");
      }
      warnings.push(`Zenodo: ${reason}`);
    }

    const filtered = cutoff
      ? artifacts.filter((a) => {
          const ts = Date.parse(a.updatedAt || a.publishedAt || "");
          return Number.isNaN(ts) || ts >= cutoff.getTime();
        })
      : artifacts;

    return {
      source: this.id,
      artifacts: filtered,
      durationMs: Date.now() - started,
      warning: warnings.length > 0 ? `Datasets partial warning (${warnings.join("; ")})` : undefined,
    };
  }
}

import type {
  AdapterStatus,
  ArtifactLink,
  ResearchArtifact,
  SearchQuery,
  SourceAdapter,
  SourceSearchResult,
} from "../types.js";
import { fetchJson, formatError, stripHtml, truncateText } from "../utils/http.js";
import {
  dedupeLinks,
  extractLinksAndKeysFromText,
  normalizeDoi,
  recencyToCutoffDate,
  toIsoDate,
} from "../utils/identifiers.js";

interface EuropePmcResult {
  id: string;
  source?: string;
  pmid?: string;
  pmcid?: string;
  doi?: string;
  title?: string;
  authorString?: string;
  journalTitle?: string;
  bookOrReportDetails?: { publisher?: string };
  pubYear?: string;
  firstPublicationDate?: string;
  citedByCount?: number;
  abstractText?: string;
  isOpenAccess?: string;
  fullTextUrlList?: {
    fullTextUrl?: Array<{ url?: string; documentStyle?: string }>;
  };
}

interface EuropePmcResponse {
  resultList?: {
    result?: EuropePmcResult[];
  };
}

export class EuropePmcAdapter implements SourceAdapter {
  readonly id = "europepmc" as const;
  readonly name = "Europe PMC (PubMed, bioRxiv & medRxiv)";
  readonly description = "Biomedical, biology, neuroscience, and clinical papers including PubMed, bioRxiv, and medRxiv preprints";
  readonly domains = ["science"] as const satisfies Array<"science">;

  async getStatus(): Promise<AdapterStatus> {
    return {
      id: this.id,
      name: this.name,
      available: true,
      configured: true,
      backend: "Europe PMC REST API (public)",
      domains: [...this.domains],
    };
  }

  async search(query: SearchQuery): Promise<SourceSearchResult> {
    const started = Date.now();
    try {
      const qParts = [query.query.trim()];
      const cutoff = recencyToCutoffDate(query.recency);
      if (cutoff) {
        qParts.push(`FIRST_PDATE:[${toIsoDate(cutoff)} TO 2099-12-31]`);
      }

      const params = new URLSearchParams({
        query: qParts.join(" AND "),
        format: "json",
        resultType: "core",
        pageSize: String(Math.min(Math.max(query.limit, 1), 15)),
      });
      if (query.sort === "popular") {
        params.set("sort", "CITED desc");
      } else if (query.sort === "recent") {
        params.set("sort", "P_PDATE_D desc");
      }

      const url = `https://www.ebi.ac.uk/europepmc/webservices/rest/search?${params.toString()}`;
      const data = await fetchJson<EuropePmcResponse>(url, { timeoutMs: 12_000 });

      const artifacts: ResearchArtifact[] = (data.resultList?.result ?? [])
        .filter((r) => Boolean(r.title))
        .map((item, idx) => {
          const canonicalKeys = new Set<string>([`epmc:${item.source ?? "MED"}:${item.id}`]);
          const links: ArtifactLink[] = [];

          const doi = item.doi ? normalizeDoi(item.doi) : undefined;
          if (doi) {
            canonicalKeys.add(`doi:${doi}`);
            links.push({ type: "doi", url: `https://doi.org/${doi}`, canonicalKey: `doi:${doi}` });
          }

          const epmcUrl = `https://europepmc.org/article/${item.source ?? "MED"}/${item.id}`;
          links.push({ type: "other", url: epmcUrl, label: "Europe PMC" });

          const oaPdf = item.fullTextUrlList?.fullTextUrl?.find(
            (u) => u.url && (u.documentStyle === "pdf" || u.documentStyle === "html"),
          );
          if (oaPdf?.url) {
            links.push({ type: oaPdf.documentStyle === "pdf" ? "pdf" : "other", url: oaPdf.url });
          }

          const abstract = item.abstractText ? stripHtml(item.abstractText) : "";
          if (abstract) {
            const extracted = extractLinksAndKeysFromText(abstract);
            links.push(...extracted.links);
            for (const k of extracted.canonicalKeys) canonicalKeys.add(k);
          }

          const venue = item.journalTitle || item.bookOrReportDetails?.publisher || item.source;
          const authors = item.authorString
            ? item.authorString
                .split(/,\s*/)
                .map((a) => a.trim())
                .filter(Boolean)
                .slice(0, 8)
            : [];

          return {
            id: `epmc:${item.id}`,
            kind: "paper",
            source: "europepmc",
            title: stripHtml(item.title!),
            url: doi ? `https://doi.org/${doi}` : epmcUrl,
            summary: truncateText(
              abstract || [venue, item.pubYear ? `(${item.pubYear})` : null].filter(Boolean).join(" "),
              600,
            ),
            authors,
            publishedAt: item.firstPublicationDate || (item.pubYear ? `${item.pubYear}-01-01` : undefined),
            metrics: {
              citations: item.citedByCount,
            },
            tags: [venue, item.isOpenAccess === "Y" ? "open-access" : null].filter(
              (t): t is string => Boolean(t),
            ),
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
        warning: `Europe PMC search failed: ${formatError(err)}`,
      };
    }
  }
}

import { createHash } from "node:crypto";
import type {
  AdapterStatus,
  ArtifactLink,
  ClusteredResult,
  DomainCategory,
  InspectionResult,
  KeyPersonSummary,
  QueryIntent,
  RecencyWindow,
  ResearchArtifact,
  SearchQuery,
  SortMode,
  SourceId,
  SourceSearchResult,
} from "../types.js";
import { DiskTtlCache, TtlCache } from "../utils/cache.js";
import { getSaphoEnv } from "../utils/env.js";
import { fetchJson, formatError } from "../utils/http.js";
import {
  normalizeArxivId,
  normalizeDoi,
  normalizeGithubRepo,
  recencyToCutoffDate,
} from "../utils/identifiers.js";
import {
  distillLongQuery,
  extractComparisonEntities,
  extractExpansionTerms,
  normalizeAltQueries,
  relaxLexicalQuery,
} from "../utils/query.js";
import { fetchHnFrontPage } from "../sources/hackernews.js";
import { fetchHfDailyPapers } from "../sources/huggingface.js";
import {
  normalizeOpenAlexWork,
  openAlexParams,
  type OpenAlexWork,
} from "../sources/openalex.js";
import { inferDomain, SourceRegistry } from "../sources/registry.js";
import { inspectArtifact } from "./inspectors.js";
import { clusterAndRankArtifacts, extractKeyPeople } from "./linker.js";
import { isLocalRerankEnabled, rerankClusters } from "./rerank.js";

export interface ResearchSearchOutput {
  query: string;
  altQueries?: string[];
  autoDistilledQueries?: string[];
  resolvedDomain: Exclude<DomainCategory, "auto">;
  resolvedIntent?: Exclude<QueryIntent, "auto">;
  sourcesQueried: SourceId[];
  skippedUnconfigured: SourceId[];
  sourceStats: Array<{
    source: SourceId;
    count: number;
    durationMs: number;
    backend?: string;
    warning?: string;
  }>;
  totalArtifacts: number;
  clusters: ClusteredResult[];
  keyPeople?: KeyPersonSummary[];
  rerankedBy?: string;
  cacheHit?: boolean;
}

export interface ResearchPulseOutput {
  query: string;
  autoDistilledQuery?: string;
  resolvedDomain: Exclude<DomainCategory, "auto">;
  sourcesQueried: SourceId[];
  durationMs: number;
  clusters: ClusteredResult[];
  warnings: string[];
  sourceStats?: ResearchSearchOutput["sourceStats"];
  cacheHit?: boolean;
}

export interface BriefTrailDiscoveries {
  linkedArtifacts: ArtifactLink[];
  recentCitingPapers: ResearchArtifact[];
}

export interface ResearchBriefOutput {
  query: string;
  altQueries?: string[];
  autoDistilledQueries?: string[];
  discoveredTerms?: string[];
  resolvedDomain: Exclude<DomainCategory, "auto">;
  resolvedIntent?: Exclude<QueryIntent, "auto">;
  sourcesQueried: SourceId[];
  totalArtifacts: number;
  maxChars: number;
  deepDives: Array<{
    cluster: ClusteredResult;
    inspection?: InspectionResult;
    inspectError?: string;
  }>;
  additionalResults: ClusteredResult[];
  keyPeople?: KeyPersonSummary[];
  trailDiscoveries?: BriefTrailDiscoveries;
  rerankedBy?: string;
  warnings: string[];
  sourceStats?: ResearchSearchOutput["sourceStats"];
  cacheHit?: boolean;
}

export interface TrendingOutput {
  topic?: string;
  clusters: ClusteredResult[];
  warnings: string[];
}

export interface RelatedOutput {
  target: string;
  resolvedTitle: string;
  resolvedUrl: string;
  citingPapers: ResearchArtifact[];
  referencedPapers: ResearchArtifact[];
  discussions: ResearchArtifact[];
  similarRepos: ResearchArtifact[];
  linkedArtifacts: InspectionResult["links"];
  warnings: string[];
}

const MULTI_SOURCE_ADAPTER_TIMEOUT_MS = 5_500;
const EXPLICIT_SOURCE_ADAPTER_TIMEOUT_MS = 12_000;

function runAdapterWithDeadline(
  adapter: { id: SourceId; name: string; search: (q: SearchQuery) => Promise<SourceSearchResult> },
  searchQuery: SearchQuery,
  deadlineMs: number,
): Promise<SourceSearchResult> {
  if (adapter.id === "x") {
    return adapter.search(searchQuery);
  }
  const started = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  return new Promise<SourceSearchResult>((resolve, reject) => {
    timer = setTimeout(() => {
      resolve({
        source: adapter.id,
        artifacts: [],
        durationMs: Date.now() - started,
        warning: `${adapter.name} timed out after ${(deadlineMs / 1000).toFixed(1)}s`,
      });
    }, deadlineMs);
    timer.unref?.();
    adapter
      .search(searchQuery)
      .then((res) => {
        if (timer) clearTimeout(timer);
        resolve(res);
      })
      .catch((err) => {
        if (timer) clearTimeout(timer);
        reject(err);
      });
  });
}

function authCacheScope(): string {
  const sig = [
    process.env.GITHUB_TOKEN || process.env.GH_TOKEN || "",
    process.env.HF_TOKEN || "",
    process.env.XAI_API_KEY || "",
    process.env.X_BEARER_TOKEN || "",
    process.env.EXA_API_KEY || "",
    process.env.REDDIT_CLIENT_ID || "",
    process.env.OPENALEX_API_KEY || "",
    getSaphoEnv("X_PROVIDER") || "",
    getSaphoEnv("ENABLE_ARDIA") || "",
    getSaphoEnv("DISABLE_TWO_PASS") || "",
    getSaphoEnv("DISABLE_TRAIL_HOP") || "",
    getSaphoEnv("DISABLE_FRESH_SLOTS") || "",
  ].join("|");
  return sig.replace(/\|/g, "") === ""
    ? "default"
    : createHash("sha256").update(sig).digest("hex").slice(0, 12);
}

export class ResearchEngine {
  private readonly registry: SourceRegistry;
  private readonly searchCache = new TtlCache<ResearchSearchOutput>({
    maxEntries: 120,
    defaultTtlMs: 5 * 60_000,
  });
  private readonly inspectCache = new TtlCache<InspectionResult>({
    maxEntries: 150,
    defaultTtlMs: 10 * 60_000,
  });
  private readonly diskSearchCache: DiskTtlCache<ResearchSearchOutput>;
  private readonly diskInspectCache: DiskTtlCache<InspectionResult>;

  constructor(registry?: SourceRegistry) {
    const useDiskCache = registry === undefined;
    this.registry = registry ?? new SourceRegistry();
    this.diskSearchCache = new DiskTtlCache<ResearchSearchOutput>({
      namespace: "search",
      defaultTtlMs: 3 * 60_000,
      enabled: useDiskCache ? undefined : false,
    });
    this.diskInspectCache = new DiskTtlCache<InspectionResult>({
      namespace: "inspect",
      defaultTtlMs: 15 * 60_000,
      enabled: useDiskCache ? undefined : false,
    });
  }

  async listSources(): Promise<AdapterStatus[]> {
    return this.registry.getAllStatuses();
  }

  async clearCache(): Promise<void> {
    this.searchCache.clear();
    this.inspectCache.clear();
    await Promise.all([this.diskSearchCache.clear(), this.diskInspectCache.clear()]);
  }

  async search(params: {
    query: string;
    rankQuery?: string;
    altQueries?: string[];
    domain?: DomainCategory;
    intent?: QueryIntent;
    sources?: SourceId[];
    includeX?: boolean;
    noCache?: boolean;
    preferFresh?: boolean;
    adapterDeadlineMs?: number;
    recency?: RecencyWindow;
    sort?: SortMode;
    limit?: number;
    rerank?: boolean;
    filters?: SearchQuery["filters"];
  }): Promise<ResearchSearchOutput> {
    const domain = params.domain ?? "auto";
    const intent = params.intent ?? "auto";
    const recency = params.recency ?? "any";
    const sort = params.sort ?? "relevance";
    const limit = Math.min(Math.max(params.limit ?? 15, 1), 30);
    const noCache = Boolean(params.noCache);
    const rerank = isLocalRerankEnabled(params.rerank);
    const explicitAltQueries = normalizeAltQueries(params.query, params.altQueries);
    const effectiveDeadline =
      params.adapterDeadlineMs ??
      (params.sources && params.sources.length > 0
        ? EXPLICIT_SOURCE_ADAPTER_TIMEOUT_MS
        : MULTI_SOURCE_ADAPTER_TIMEOUT_MS);
    const autoDistilledQueries =
      effectiveDeadline >= 2_500 && explicitAltQueries.length < 2
        ? distillLongQuery(params.query, { maxVariants: 2 - explicitAltQueries.length }).filter(
            (q) => !explicitAltQueries.some((a) => a.toLowerCase() === q.toLowerCase()),
          )
        : [];
    const altQueries = [...explicitAltQueries, ...autoDistilledQueries];
    const rankingQuery = (params.rankQuery ?? params.query).trim();

    const cacheKey = JSON.stringify({
      scope: authCacheScope(),
      q: params.query.trim().toLowerCase(),
      rq: rankingQuery.toLowerCase(),
      alts: altQueries.map((a) => a.toLowerCase()),
      domain,
      intent,
      sources: params.sources ? [...params.sources].sort() : null,
      includeX: Boolean(params.includeX),
      preferFresh: Boolean(params.preferFresh),
      recency,
      sort,
      limit,
      rerank,
      rerankModel: rerank ? getSaphoEnv("RERANK_MODEL") ?? "default" : null,
      filters: params.filters ?? null,
      freshSlots: getSaphoEnv("DISABLE_FRESH_SLOTS") !== "1",
    });

    const loadSearch = async (): Promise<ResearchSearchOutput> => {
      if (!noCache) {
        const diskHit = await this.diskSearchCache.get(cacheKey);
        if (diskHit) return { ...diskHit, cacheHit: true };
      }

      const { resolvedDomain, resolvedIntent, selected, skippedUnconfigured } =
        await this.registry.selectAdapters({
          query: [params.query, ...altQueries].join(" "),
          domain,
          intent,
          explicitSources: params.sources,
          includeX: params.includeX,
        });

      const adapterDeadlineMs =
        params.adapterDeadlineMs ??
        (params.sources && params.sources.length > 0
          ? EXPLICIT_SOURCE_ADAPTER_TIMEOUT_MS
          : MULTI_SOURCE_ADAPTER_TIMEOUT_MS);

      const perSourceLimit = Math.min(Math.max(Math.ceil(limit * 0.7), 6), 15);
      const searchQuery: SearchQuery = {
        query: params.query.trim(),
        altQueries: altQueries.length > 0 ? altQueries : undefined,
        domain: resolvedDomain,
        intent: resolvedIntent,
        recency,
        sort,
        limit: perSourceLimit,
        preferFresh: params.preferFresh,
        deadlineMs: adapterDeadlineMs,
        filters: params.filters,
      };

      const cutoff = recencyToCutoffDate(recency);
      const filterByRecency = (items: ResearchArtifact[]) =>
        cutoff
          ? items.filter((a) => {
              const rawDate = a.updatedAt || a.publishedAt;
              if (!rawDate) return true;
              const ts = Date.parse(rawDate);
              return Number.isNaN(ts) || ts >= cutoff.getTime();
            })
          : items;

      // Primary query across all selected adapters, plus parallel alternate-phrasing
      // fan-out (skipping X for alts so we never open extra browser tabs / double paid Grok calls).
      const altLimit = Math.max(4, Math.min(Math.ceil(perSourceLimit * 0.6), 8));
      const [primarySettled, ...altSettledGroups] = await Promise.all([
        Promise.allSettled(
          selected.map((adapter) => runAdapterWithDeadline(adapter, searchQuery, adapterDeadlineMs)),
        ),
        ...altQueries.map((altQ) => {
          const altAdapters = selected.filter((a) => a.id !== "x");
          const altSearchQuery: SearchQuery = {
            ...searchQuery,
            query: altQ,
            limit: altLimit,
          };
          return Promise.allSettled(
            altAdapters.map((adapter) =>
              runAdapterWithDeadline(adapter, altSearchQuery, adapterDeadlineMs).then((res) => ({
                adapterId: adapter.id,
                res,
              })),
            ),
          );
        }),
      ]);

      const allArtifacts: ResearchArtifact[] = [];
      const sourceStats: ResearchSearchOutput["sourceStats"] = [];
      const statBySource = new Map<SourceId, ResearchSearchOutput["sourceStats"][number]>();

      for (let i = 0; i < selected.length; i++) {
        const adapter = selected[i]!;
        const outcome = primarySettled[i]!;
        if (outcome.status === "rejected") {
          const stat = {
            source: adapter.id,
            count: 0,
            durationMs: 0,
            warning: `${adapter.name} crashed unexpectedly: ${formatError(outcome.reason)}`,
          };
          sourceStats.push(stat);
          statBySource.set(adapter.id, stat);
          continue;
        }
        const res = outcome.value;
        const recencyFiltered = filterByRecency(res.artifacts);

        allArtifacts.push(...recencyFiltered);
        const stat = {
          source: res.source,
          count: recencyFiltered.length,
          durationMs: res.durationMs,
          backend: res.backend,
          warning: res.warning,
        };
        sourceStats.push(stat);
        statBySource.set(adapter.id, stat);
      }

      for (const altGroup of altSettledGroups) {
        for (const outcome of altGroup) {
          if (outcome.status !== "fulfilled") continue;
          const { adapterId, res } = outcome.value;
          const recencyFiltered = filterByRecency(res.artifacts);
          allArtifacts.push(...recencyFiltered);
          const existing = statBySource.get(adapterId);
          if (existing) {
            existing.count += recencyFiltered.length;
            existing.durationMs = Math.max(existing.durationMs, res.durationMs);
          }
        }
      }

      let clusters = clusterAndRankArtifacts(allArtifacts, {
        query: rankingQuery,
        altQueries,
        sort,
        limit: rerank ? Math.min(25, Math.max(limit + 8, limit)) : limit,
        preferFresh: params.preferFresh,
        disableRelevanceFloor: rerank,
      });

      let rerankedBy: string | undefined;
      let rerankFallback = false;
      if (rerank && clusters.length > 1) {
        const rr = await rerankClusters(rankingQuery, clusters);
        clusters = rr.clusters.slice(0, limit);
        if (rr.applied && rr.modelId) {
          rerankedBy = rr.modelId;
        } else {
          rerankFallback = true;
          if (rr.warning) {
            sourceStats.push({
              source: "huggingface",
              count: 0,
              durationMs: rr.durationMs,
              warning: rr.warning,
            });
          }
        }
      }

      const keyPeople = extractKeyPeople(clusters);

      const out: ResearchSearchOutput = {
        query: rankingQuery,
        ...(explicitAltQueries.length > 0 ? { altQueries: explicitAltQueries } : {}),
        ...(autoDistilledQueries.length > 0 ? { autoDistilledQueries } : {}),
        resolvedDomain,
        resolvedIntent,
        sourcesQueried: selected.map((a) => a.id),
        skippedUnconfigured,
        sourceStats,
        totalArtifacts: allArtifacts.length,
        clusters,
        ...(keyPeople.length > 0 ? { keyPeople } : {}),
        ...(rerankedBy ? { rerankedBy } : {}),
      };
      // Persist to disk cache unless a large fraction of sources failed (e.g. offline/outage)
      const failedAdapters = sourceStats.filter((s) => s.warning && s.count === 0).length;
      const mostlyFailed =
        sourceStats.length > 0 && failedAdapters / sourceStats.length > 0.4;
      if (allArtifacts.length > 0 && !mostlyFailed && !rerankFallback) {
        await this.diskSearchCache.set(cacheKey, out);
      }
      return out;
    };

    let memCacheHit = false;
    const baseResult = noCache
      ? await loadSearch()
      : await (async () => {
          const hit = this.searchCache.get(cacheKey);
          if (hit) {
            memCacheHit = true;
            return { ...hit, cacheHit: true };
          }
          return this.searchCache.getOrSet(cacheKey, loadSearch);
        })();
    if (memCacheHit && !baseResult.cacheHit) {
      baseResult.cacheHit = true;
    }

    return baseResult;
  }

  async trending(params: {
    topic?: string;
    domain?: DomainCategory;
    limit?: number;
  } = {}): Promise<TrendingOutput> {
    const limit = Math.min(Math.max(params.limit ?? 15, 1), 30);
    const topic = params.topic?.trim() || undefined;
    const warnings: string[] = [];
    const artifacts: ResearchArtifact[] = [];

    const ghAdapter = this.registry.get("github");
    const hnAdapter = this.registry.get("hackernews");
    const bskyAdapter = this.registry.get("bluesky");

    const tasks: Array<Promise<void>> = [
      // 1. Hugging Face Daily Papers (what AI researchers are upvoting right now)
      fetchHfDailyPapers(25)
        .then((papers) => {
          if (!topic) {
            artifacts.push(...papers);
          } else {
            const needles = topic.toLowerCase().split(/\s+/).filter(Boolean);
            const matched = papers.filter((p) => {
              const hay = `${p.title} ${p.summary} ${p.tags.join(" ")}`.toLowerCase();
              return needles.some((n) => hay.includes(n));
            });
            artifacts.push(...matched);
          }
        })
        .catch((err) => {
          warnings.push(`HF Daily Papers: ${formatError(err)}`);
        }),

      // 2. Fresh GitHub momentum (pushed in the last week/month, sorted by stars)
      ghAdapter
        ? ghAdapter
            .search({
              query: topic ? topic : "stars:>250",
              domain: params.domain ?? "auto",
              recency: topic ? "month" : "week",
              sort: "popular",
              limit: 12,
            })
            .then((res: SourceSearchResult) => {
              artifacts.push(...res.artifacts);
              if (res.warning) warnings.push(res.warning);
            })
        : Promise.resolve(),

      // 3. Hacker News front page or recent topic discussions
      (topic && hnAdapter
        ? hnAdapter
            .search({
              query: topic,
              domain: params.domain ?? "auto",
              recency: "month",
              sort: "popular",
              limit: 10,
            })
            .then((res) => {
              artifacts.push(...res.artifacts);
              if (res.warning) warnings.push(res.warning);
            })
        : fetchHnFrontPage(18)
            .then((items) => {
              artifacts.push(...items);
            })
            .catch((err) => {
              warnings.push(`HN front page: ${formatError(err)}`);
            })),
    ];

    if (topic && bskyAdapter) {
      tasks.push(
        bskyAdapter
          .search({
            query: topic,
            domain: params.domain ?? "auto",
            recency: "week",
            sort: "popular",
            limit: 8,
          })
          .then((res) => {
            artifacts.push(...res.artifacts);
            if (res.warning) warnings.push(res.warning);
          }),
      );
    }

    await Promise.all(tasks);

    const clusters = clusterAndRankArtifacts(artifacts, {
      query: topic ?? "",
      sort: "popular",
      limit,
    });

    return { topic, clusters, warnings };
  }

  async inspect(
    target: string,
    options: {
      maxChars?: number;
      includeFullText?: boolean;
      path?: string;
      clean?: boolean;
      grep?: string;
      noCache?: boolean;
    } = {},
  ): Promise<InspectionResult> {
    const cacheKey = `${authCacheScope()}::${target.trim()}::${options.path ?? ""}::${options.maxChars ?? 8000}::${options.includeFullText ?? false}::${options.clean ?? true}::${options.grep ?? ""}`;
    const load = async (): Promise<InspectionResult> => {
      if (!options.noCache) {
        const diskHit = await this.diskInspectCache.get(cacheKey);
        if (diskHit) return diskHit;
      }
      const result = await inspectArtifact(target, options);
      await this.diskInspectCache.set(cacheKey, result);
      return result;
    };
    if (options.noCache) {
      const fresh = await load();
      this.inspectCache.set(cacheKey, fresh);
      return fresh;
    }
    return this.inspectCache.getOrSet(cacheKey, load);
  }

  async inspectBatch(
    targets: string[],
    options: {
      maxChars?: number;
      includeFullText?: boolean;
      path?: string;
      clean?: boolean;
      grep?: string;
      noCache?: boolean;
    } = {},
  ): Promise<Array<{ target: string; inspection?: InspectionResult; error?: string }>> {
    const cleaned = targets.map((t) => t.trim()).filter(Boolean);
    if (cleaned.length > 5) {
      throw new Error(
        `Batch inspect supports up to 5 targets per call (got ${cleaned.length}). Split into smaller batches.`,
      );
    }
    const totalBudget = options.maxChars ?? Math.min(18_000, cleaned.length * 4500);
    const perTargetChars = Math.max(1200, Math.floor(totalBudget / Math.max(cleaned.length, 1)));
    return Promise.all(
      cleaned.map(async (target) => {
        try {
          const inspection = await this.inspect(target, { ...options, maxChars: perTargetChars });
          return { target, inspection };
        } catch (err) {
          return { target, error: formatError(err) };
        }
      }),
    );
  }

  /**
   * System 1 (Fast Mode): sub-2s compact reality-check snapshot across fast primary
   * sources (no deep inspection, tight per-adapter deadline). Built for everyday
   * quick verification of claims, releases, consensus, and trends.
   */
  async pulse(params: {
    query: string;
    domain?: DomainCategory;
    recency?: RecencyWindow;
    limit?: number;
    noCache?: boolean;
  }): Promise<ResearchPulseOutput> {
    const started = Date.now();
    const domain = params.domain ?? "auto";
    const recency = params.recency ?? "any";
    const limit = Math.min(Math.max(params.limit ?? 8, 3), 12);

    const fastSourcesByDomain: Record<Exclude<DomainCategory, "auto">, SourceId[]> = {
      ai: ["github", "huggingface", "arxiv", "packages", "blogs", "docs", "benchmarks", "youtube", "hackernews", "bluesky"],
      software: ["github", "packages", "docs", "blogs", "youtube", "hackernews", "lobsters", "bluesky", "arxiv"],
      science: ["arxiv", "europepmc", "github", "huggingface", "blogs"],
      math: ["arxiv", "stackexchange", "github"],
      general: ["github", "huggingface", "arxiv", "packages", "blogs", "docs", "youtube", "hackernews", "lobsters", "bluesky"],
    };

    const resolvedDomain = domain === "auto" ? inferDomain(params.query) : domain;
    const fastSources = fastSourcesByDomain[resolvedDomain] ?? fastSourcesByDomain.general;
    const pulseDistilled = distillLongQuery(params.query, { maxVariants: 1 })[0];

    const searchOut = await this.search({
      query: pulseDistilled ?? params.query,
      rankQuery: params.query,
      domain: resolvedDomain,
      sources: fastSources,
      includeX: false,
      noCache: params.noCache,
      preferFresh: true,
      adapterDeadlineMs: 1_550,
      recency,
      sort: "relevance",
      limit,
    });

    return {
      query: searchOut.query,
      ...(pulseDistilled ? { autoDistilledQuery: pulseDistilled } : {}),
      resolvedDomain: searchOut.resolvedDomain,
      sourcesQueried: searchOut.sourcesQueried,
      durationMs: Date.now() - started,
      clusters: searchOut.clusters.slice(0, limit),
      warnings: searchOut.sourceStats
        .filter((s) => s.warning)
        .map((s) => `${s.source}: ${s.warning}`),
      sourceStats: searchOut.sourceStats,
      cacheHit: searchOut.cacheHit,
    };
  }

  /**
   * System 2 (Slow Mode — Full Landscape + Deep Dives): searches widely across sources,
   * returns a categorized landscape map (~18-22 items across papers, code, datasets,
   * blogs, talks, and discussions), auto-inspects the top 3-4 flagship artifacts in
   * parallel with boilerplate stripping, and enforces a total character budget.
   */
  async brief(params: {
    query: string;
    altQueries?: string[];
    domain?: DomainCategory;
    intent?: QueryIntent;
    sources?: SourceId[];
    includeX?: boolean;
    noCache?: boolean;
    adapterDeadlineMs?: number;
    recency?: RecencyWindow;
    sort?: SortMode;
    limit?: number;
    inspectTop?: number;
    maxChars?: number;
    rerank?: boolean;
    enableTwoPass?: boolean;
    enableTrailHop?: boolean;
    filters?: SearchQuery["filters"];
  }): Promise<ResearchBriefOutput> {
    const limit = Math.min(Math.max(params.limit ?? 20, 3), 30);
    const inspectTop = Math.min(Math.max(params.inspectTop ?? 3, 1), 5);
    const totalBudget = Math.min(Math.max(params.maxChars ?? 14_000, 1500), 30_000);
    // Reserve budget for header + categorized landscape map + deep dives
    const perInspectBudget = Math.max(400, Math.floor((totalBudget * 0.56) / inspectTop));
    const altQueries = normalizeAltQueries(params.query, params.altQueries);

    let searchOut = await this.search({
      query: params.query,
      altQueries,
      domain: params.domain,
      intent: params.intent,
      sources: params.sources,
      includeX: params.includeX,
      noCache: params.noCache,
      recency: params.recency,
      sort: params.sort,
      limit,
      rerank: params.rerank,
      filters: params.filters,
    });

    // Broaden verbose/over-constrained landscape queries when too few clusters return
    if (searchOut.clusters.length < Math.min(10, limit)) {
      const relaxed = relaxLexicalQuery(params.query);
      if (relaxed) {
        const broad = await this.search({
          query: relaxed,
          domain: params.domain ?? searchOut.resolvedDomain,
          intent: params.intent,
          sources: params.sources,
          includeX: false,
          noCache: params.noCache,
          adapterDeadlineMs: 3_500,
          recency: params.recency,
          sort: params.sort,
          limit,
          filters: params.filters,
        }).catch(() => undefined);

        if (broad && broad.clusters.length > 0) {
          const seenClusterIds = new Set(searchOut.clusters.map((c) => c.primary.id));
          const merged = [...searchOut.clusters];
          for (const c of broad.clusters) {
            if (!seenClusterIds.has(c.primary.id)) {
              seenClusterIds.add(c.primary.id);
              merged.push(c);
            }
          }
          searchOut = {
            ...searchOut,
            totalArtifacts: searchOut.totalArtifacts + broad.totalArtifacts,
            clusters: merged.slice(0, limit),
          };
        }
      }
    }

    // Two-pass pseudo-relevance feedback ("learn the real buzzwords"):
    // Inspect Round 1 top hits for recurring field jargon/OpenAlex topics not in the
    // original query, then fire a tight Pass 2 against keyword-only platforms so GitHub,
    // Hugging Face, HN, and Bluesky benefit from the newly discovered terminology.
    const twoPassEnabled =
      params.enableTwoPass !== false &&
      getSaphoEnv("DISABLE_TWO_PASS") !== "1" &&
      !params.sources;
    let discoveredTerms: string[] = [];

    if (twoPassEnabled && searchOut.clusters.length >= 2) {
      discoveredTerms = extractExpansionTerms(
        params.query,
        searchOut.clusters.map((c) => ({
          title: c.primary.title,
          tags: [...new Set([c.primary, ...c.corroborations].flatMap((m) => m.tags))],
          source: c.primary.source,
          relevance: c.relevance,
        })),
        { altQueries, maxTerms: 2 },
      );

      if (discoveredTerms.length > 0) {
        const keywordOnlySources: SourceId[] = (
          ["github", "huggingface", "hackernews", "bluesky"] as SourceId[]
        ).filter((id) => searchOut.sourcesQueried.includes(id));

        if (keywordOnlySources.length > 0) {
          const pass2 = await this.search({
            query: discoveredTerms[0]!,
            altQueries: discoveredTerms.slice(1),
            domain: searchOut.resolvedDomain,
            sources: keywordOnlySources,
            includeX: false,
            noCache: params.noCache,
            adapterDeadlineMs: 2_500,
            recency: params.recency,
            sort: params.sort,
            limit: Math.min(10, limit),
            filters: params.filters,
          }).catch(() => undefined);

          if (pass2 && pass2.clusters.length > 0) {
            const seenClusterIds = new Set(searchOut.clusters.map((c) => c.primary.id));
            const seenKeys = new Set(searchOut.clusters.flatMap((c) => c.canonicalKeys));
            const added: ClusteredResult[] = [];
            for (const c of pass2.clusters) {
              if (seenClusterIds.has(c.primary.id)) continue;
              if (c.canonicalKeys.some((k) => seenKeys.has(k))) continue;
              seenClusterIds.add(c.primary.id);
              for (const k of c.canonicalKeys) seenKeys.add(k);
              added.push(c);
              if (added.length >= 4) break;
            }
            if (added.length > 0) {
              // Ensure Pass-2 discoveries survive even when Round 1 already filled `limit`:
              // keep the top Round-1 anchors and any reserved fresh gems, replacing only the
              // lowest-ranked non-fresh tail slots with Pass-2 discoveries.
              const base = [...searchOut.clusters];
              const maxKeep = Math.max(inspectTop, limit - added.length);
              const trimmedBase: ClusteredResult[] = [];
              const deferredTail: ClusteredResult[] = [];
              for (let idx = 0; idx < base.length; idx++) {
                const item = base[idx]!;
                if (idx < inspectTop || item.isFreshGem || trimmedBase.length < maxKeep) {
                  trimmedBase.push(item);
                } else {
                  deferredTail.push(item);
                }
              }
              const mergedClusters = [...trimmedBase, ...added, ...deferredTail].slice(0, limit);
              searchOut = {
                ...searchOut,
                totalArtifacts: searchOut.totalArtifacts + pass2.totalArtifacts,
                clusters: mergedClusters,
              };
            }
          }
        }
      }
    }

    const warnings = searchOut.sourceStats
      .filter((s) => s.warning)
      .map((s) => `${s.source}: ${s.warning}`);

    // Auto-inspection selection:
    // 1. If the query explicitly compares >=2 named entities (e.g. "libSQL DuckDB sqlite-vec"),
    //    pick up to one top primary artifact per distinct entity first so we don't spend
    //    2 deep-dive slots on the same project while skipping another.
    // 2. Don't spend a deep-dive slot on a bare social `post` when a relevant primary artifact
    //    is available below it.
    // 3. Keep kind diversity (mix papers + repos/models/datasets when all slots share 1 kind).
    const entities = extractComparisonEntities(params.query);
    let inspectCandidates: ClusteredResult[] = [];
    let additionalResults: ClusteredResult[] = [];

    const isDeepDivePreferred = (c: ClusteredResult): boolean =>
      c.primary.kind !== "post" && c.primary.kind !== "video" && c.primary.kind !== "discussion";

    if (entities.length >= 2 && searchOut.clusters.length > 0) {
      const remaining = [...searchOut.clusters];
      for (const ent of entities) {
        if (inspectCandidates.length >= inspectTop) break;
        const needle = ent.raw.toLowerCase();
        const idx = remaining.findIndex((c) => {
          if (c.primary.kind === "post" && c.primary.source !== "x") return false;
          const hay = `${c.primary.id} ${c.primary.title} ${c.primary.url}`.toLowerCase();
          return hay.includes(needle);
        });
        if (idx !== -1) {
          inspectCandidates.push(remaining.splice(idx, 1)[0]!);
        }
      }
      while (inspectCandidates.length < inspectTop && remaining.length > 0) {
        const prefIdx = remaining.findIndex(isDeepDivePreferred);
        inspectCandidates.push(remaining.splice(prefIdx !== -1 ? prefIdx : 0, 1)[0]!);
      }
      additionalResults = remaining;
    } else {
      const remaining = [...searchOut.clusters];
      while (inspectCandidates.length < inspectTop && remaining.length > 0) {
        const prefIdx = remaining.findIndex(isDeepDivePreferred);
        inspectCandidates.push(remaining.splice(prefIdx !== -1 ? prefIdx : 0, 1)[0]!);
      }
      additionalResults = remaining;
    }
    for (let i = 0; i < inspectCandidates.length; i++) {
      const cand = inspectCandidates[i]!;
      if (cand.primary.kind !== "post" || cand.primary.source === "x") continue;
      const replacementIdx = additionalResults.findIndex(
        (c) =>
          c.primary.kind !== "post" && (c.relevance >= 0.35 || c.sources.length >= 2),
      );
      if (replacementIdx !== -1) {
        const [promoted] = additionalResults.splice(replacementIdx, 1);
        inspectCandidates[i] = promoted!;
        additionalResults.unshift(cand);
      }
    }
    if (inspectTop >= 2 && inspectCandidates.length === inspectTop && additionalResults.length > 0) {
      const uniqueKinds = new Set(inspectCandidates.map((c) => c.primary.kind));
      if (uniqueKinds.size === 1) {
        const onlyKind = inspectCandidates[0]!.primary.kind;
        const preferredOtherKinds = new Set<ResearchArtifact["kind"]>(
          onlyKind === "paper"
            ? ["repo", "model", "dataset", "package"]
            : ["paper", "repo", "model", "dataset"],
        );
        const swapIdx = additionalResults.findIndex(
          (c) =>
            c.primary.kind !== onlyKind &&
            preferredOtherKinds.has(c.primary.kind) &&
            (c.relevance >= 0.45 || c.sources.length >= 2),
        );
        if (swapIdx !== -1) {
          const [promoted] = additionalResults.splice(swapIdx, 1);
          const displaced = inspectCandidates.pop()!;
          inspectCandidates.push(promoted!);
          additionalResults.unshift(displaced);
        }
      }
    }

    const deepDives = await Promise.all(
      inspectCandidates.map(async (cluster) => {
        // Choose the most inspectable target in the cluster (prefer paper/repo/hf/hn/lesswrong)
        const target =
          cluster.primary.id.startsWith("github:") ||
          cluster.primary.id.startsWith("ghissue:") ||
          cluster.primary.id.startsWith("arxiv:") ||
          cluster.primary.id.startsWith("hf:") ||
          cluster.primary.id.startsWith("hn:") ||
          cluster.primary.id.startsWith("lesswrong:") ||
          cluster.primary.id.startsWith("openreview:") ||
          cluster.primary.id.startsWith("crates:") ||
          cluster.primary.id.startsWith("npm:") ||
          cluster.primary.id.startsWith("pypi:") ||
          cluster.primary.id.startsWith("zenodo:") ||
          cluster.primary.id.startsWith("kaggle:") ||
          cluster.primary.id.startsWith("youtube:") ||
          cluster.primary.id.startsWith("reddit:")
            ? cluster.primary.id
            : cluster.primary.url;
        try {
          const inspection = await this.inspect(target, {
            maxChars: perInspectBudget,
            clean: true,
            noCache: params.noCache,
          });
          return { cluster, inspection };
        } catch (err) {
          return {
            cluster,
            inspectError: err instanceof Error ? err.message : String(err),
          };
        }
      }),
    );

    // 1-step trail following (linked repos/HF assets + newest citing papers for the #1 paper)
    const trailHopEnabled =
      params.enableTrailHop !== false && getSaphoEnv("DISABLE_TRAIL_HOP") !== "1";
    let trailDiscoveries: BriefTrailDiscoveries | undefined;

    if (trailHopEnabled && deepDives.length > 0) {
      const existingKeys = new Set<string>(
        [...inspectCandidates, ...additionalResults].flatMap((c) => c.canonicalKeys),
      );
      const existingUrls = new Set<string>(
        [...inspectCandidates, ...additionalResults].map((c) => c.primary.url.toLowerCase()),
      );

      // 1. Collect novel GitHub repos & HF models/datasets discovered inside top inspections
      const linkedArtifacts: ArtifactLink[] = [];
      const seenTrailUrls = new Set<string>();
      for (const dive of deepDives) {
        for (const link of dive.inspection?.links ?? []) {
          if (link.type !== "github" && link.type !== "huggingface") continue;
          const lowerUrl = link.url.toLowerCase();
          if (existingUrls.has(lowerUrl) || seenTrailUrls.has(lowerUrl)) continue;
          if (link.canonicalKey && existingKeys.has(link.canonicalKey)) continue;
          seenTrailUrls.add(lowerUrl);
          linkedArtifacts.push({
            ...link,
            label: link.label || (link.type === "github" ? "Linked GitHub repo" : "Linked HF asset"),
          });
          if (linkedArtifacts.length >= 4) break;
        }
        if (linkedArtifacts.length >= 4) break;
      }

      // 2. Forward citation hop: fetch up to 3 newest citing papers for the #1 paper via OpenAlex
      let recentCitingPapers: ResearchArtifact[] = [];
      const topPaperDive = deepDives.find((d) => d.cluster.primary.kind === "paper");
      if (topPaperDive) {
        const paperKeys = [
          ...topPaperDive.cluster.canonicalKeys,
          ...(topPaperDive.inspection?.canonicalKeys ?? []),
        ];
        const arxivKey = paperKeys.find((k) => k.startsWith("arxiv:"));
        const doiKey = paperKeys.find((k) => k.startsWith("doi:"));
        const lookupDoi = doiKey
          ? doiKey.slice(4)
          : arxivKey
            ? `10.48550/arxiv.${arxivKey.slice(6)}`
            : undefined;

        if (lookupDoi) {
          try {
            const p = openAlexParams();
            const work = await fetchJson<OpenAlexWork>(
              `https://api.openalex.org/works/https://doi.org/${encodeURIComponent(lookupDoi)}?${p.toString()}`,
              { timeoutMs: 2_000 },
            );
            const openAlexShortId = work.id?.replace(/^https?:\/\/openalex\.org\//i, "");
            if (openAlexShortId) {
              const citeParams = openAlexParams();
              citeParams.set("filter", `cites:${openAlexShortId}`);
              citeParams.set("sort", "publication_date:desc");
              citeParams.set("per-page", "4");
              const citingData = await fetchJson<{ results?: OpenAlexWork[] }>(
                `https://api.openalex.org/works?${citeParams.toString()}`,
                { timeoutMs: 2_200 },
              );
              recentCitingPapers = (citingData.results ?? [])
                .map((w, i) => normalizeOpenAlexWork(w, i))
                .filter(
                  (art) =>
                    !existingUrls.has(art.url.toLowerCase()) &&
                    !art.canonicalKeys.some((k) => existingKeys.has(k)),
                )
                .slice(0, 3);
            }
          } catch {
            // Trail hop is strictly best-effort and must never fail brief()
          }
        }
      }

      if (linkedArtifacts.length > 0 || recentCitingPapers.length > 0) {
        trailDiscoveries = { linkedArtifacts, recentCitingPapers };
      }
    }

    const keyPeople = extractKeyPeople([...inspectCandidates, ...additionalResults]);

    return {
      query: searchOut.query,
      ...(altQueries.length > 0 ? { altQueries } : {}),
      ...(searchOut.autoDistilledQueries?.length
        ? { autoDistilledQueries: searchOut.autoDistilledQueries }
        : {}),
      ...(discoveredTerms.length > 0 ? { discoveredTerms } : {}),
      resolvedDomain: searchOut.resolvedDomain,
      resolvedIntent: searchOut.resolvedIntent,
      sourcesQueried: searchOut.sourcesQueried,
      totalArtifacts: searchOut.totalArtifacts,
      maxChars: totalBudget,
      deepDives,
      additionalResults,
      ...(keyPeople.length > 0 ? { keyPeople } : {}),
      ...(trailDiscoveries ? { trailDiscoveries } : {}),
      ...(searchOut.rerankedBy ? { rerankedBy: searchOut.rerankedBy } : {}),
      warnings,
      sourceStats: searchOut.sourceStats,
      cacheHit: searchOut.cacheHit,
    };
  }

  async findRelated(target: string, limit = 8): Promise<RelatedOutput> {
    const trimmed = target.trim();
    const warnings: string[] = [];
    const citingPapers: ResearchArtifact[] = [];
    const referencedPapers: ResearchArtifact[] = [];
    const discussions: ResearchArtifact[] = [];
    const similarRepos: ResearchArtifact[] = [];

    const maxPerBucket = Math.min(Math.max(limit, 3), 15);

    const arxivId =
      /^(?:arxiv:|https?:\/\/(?:www\.)?(?:export\.)?arxiv\.org\/|https?:\/\/(?:www\.)?huggingface\.co\/papers\/)/i.test(
        trimmed,
      ) || /^\d{4}\.\d{4,5}(?:v\d+)?$/.test(trimmed)
        ? normalizeArxivId(trimmed)
        : undefined;
    const doi =
      /^(?:doi:|https?:\/\/(?:dx\.)?doi\.org\/|10\.\d{4,9}\/)/i.test(trimmed)
        ? normalizeDoi(trimmed)
        : undefined;
    const ghSlug =
      /^(?:github:|https?:\/\/(?:www\.)?github\.com\/)/i.test(trimmed) ||
      /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(trimmed)
        ? normalizeGithubRepo(trimmed)
        : undefined;

    // Inspect target first to get title, links, and metadata
    let inspected: InspectionResult | undefined;
    if (arxivId || ghSlug || /^https?:\/\//i.test(trimmed)) {
      try {
        inspected = await this.inspect(trimmed, { maxChars: 2500 });
      } catch (err) {
        warnings.push(`Inspect warning: ${formatError(err)}`);
      }
    }

    const hnAdapter = this.registry.get("hackernews");
    const bskyAdapter = this.registry.get("bluesky");
    const ghAdapter = this.registry.get("github");

    // 1. Academic citation graph via OpenAlex (if paper/DOI or if repo links an arXiv paper)
    const paperArxivId =
      arxivId ??
      inspected?.canonicalKeys
        .find((k) => k.startsWith("arxiv:"))
        ?.slice("arxiv:".length);
    const paperDoi = doi ?? (paperArxivId ? `10.48550/arxiv.${paperArxivId}` : undefined);

    // Run OpenAlex citation graph, social discussions (HN + Bluesky), and similar GitHub repos in parallel
    const discussionQuery = ghSlug
      ? ghSlug
      : paperArxivId
        ? paperArxivId
        : inspected?.title || trimmed;

    await Promise.all([
      paperDoi
        ? (async () => {
            try {
              const params = openAlexParams();
              const workUrl = `https://api.openalex.org/works/https://doi.org/${encodeURIComponent(paperDoi)}${params.toString() ? `?${params.toString()}` : ""}`;
              const work = await fetchJson<OpenAlexWork>(workUrl, { timeoutMs: 8_000 });
              const shortId = work.id.replace(/^https?:\/\/openalex\.org\//i, "");

              const citeParams = openAlexParams();
              citeParams.set("filter", `cites:${shortId}`);
              citeParams.set("sort", "cited_by_count:desc");
              citeParams.set("per-page", String(maxPerBucket));

              const refIds = (work.referenced_works ?? [])
                .slice(0, maxPerBucket)
                .map((id) => id.replace(/^https?:\/\/openalex\.org\//i, ""));

              const [citesRes, refsRes] = await Promise.allSettled([
                fetchJson<{ results?: OpenAlexWork[] }>(
                  `https://api.openalex.org/works?${citeParams.toString()}`,
                  { timeoutMs: 8_000 },
                ),
                refIds.length > 0
                  ? (() => {
                      const refParams = openAlexParams();
                      refParams.set("filter", `openalex:${refIds.join("|")}`);
                      refParams.set("sort", "cited_by_count:desc");
                      refParams.set("per-page", String(maxPerBucket));
                      return fetchJson<{ results?: OpenAlexWork[] }>(
                        `https://api.openalex.org/works?${refParams.toString()}`,
                        { timeoutMs: 8_000 },
                      );
                    })()
                  : Promise.resolve({ results: [] as OpenAlexWork[] }),
              ]);

              if (citesRes.status === "fulfilled") {
                citingPapers.push(
                  ...(citesRes.value.results ?? []).map((w, idx) => normalizeOpenAlexWork(w, idx)),
                );
              }
              if (refsRes.status === "fulfilled") {
                referencedPapers.push(
                  ...(refsRes.value.results ?? []).map((w, idx) => normalizeOpenAlexWork(w, idx)),
                );
              }
            } catch (err) {
              warnings.push(`OpenAlex citation graph: ${formatError(err)}`);
            }
          })()
        : Promise.resolve(),
      hnAdapter
        ? hnAdapter
            .search({
              query: discussionQuery,
              domain: "general",
              recency: "any",
              sort: "popular",
              limit: Math.min(maxPerBucket, 6),
            })
            .then((r) => {
              discussions.push(...r.artifacts);
              if (r.warning) warnings.push(r.warning);
            })
        : Promise.resolve(),
      bskyAdapter
        ? bskyAdapter
            .search({
              query: discussionQuery,
              domain: "general",
              recency: "any",
              sort: "popular",
              limit: Math.min(maxPerBucket, 6),
            })
            .then((r) => {
              discussions.push(...r.artifacts);
              if (r.warning) warnings.push(r.warning);
            })
        : Promise.resolve(),
      ghAdapter && (ghSlug || inspected?.title)
        ? (() => {
            const topicQuery =
              inspected?.tags && inspected.tags.length > 0
                ? inspected.tags.slice(0, 4).join(" ")
                : inspected?.title || ghSlug || trimmed;
            return ghAdapter
              .search({
                query: topicQuery,
                domain: "general",
                recency: "any",
                sort: "popular",
                limit: maxPerBucket,
              })
              .then((r) => {
                for (const repo of r.artifacts) {
                  if (ghSlug && repo.id === `github:${ghSlug}`) continue;
                  similarRepos.push(repo);
                }
                if (r.warning) warnings.push(r.warning);
              });
          })()
        : Promise.resolve(),
    ]);

    return {
      target: trimmed,
      resolvedTitle: inspected?.title || trimmed,
      resolvedUrl: inspected?.url || trimmed,
      citingPapers,
      referencedPapers,
      discussions,
      similarRepos,
      linkedArtifacts: inspected?.links ?? [],
      warnings,
    };
  }
}

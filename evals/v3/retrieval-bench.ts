import { clusterAndRankArtifacts } from "../../src/core/linker.js";
import { rerankClusters, type RerankScorer } from "../../src/core/rerank.js";
import { inferDomain, inferIntent } from "../../src/sources/registry.js";
import type { DomainCategory, QueryIntent, ResearchArtifact } from "../../src/types.js";
import { extractExpansionTerms } from "../../src/utils/query.js";

export interface RetrievalBenchCase {
  id: string;
  category:
    | "conceptual_alt"
    | "fresh_gem"
    | "buzzword_pass2"
    | "intent_routing"
    | "release_notes"
    | "official_docs"
    | "leaderboard"
    | "distractor_filter"
    | "semantic_rerank";
  query: string;
  altQueries?: string[];
  expectedDomain?: Exclude<DomainCategory, "auto">;
  expectedIntent?: Exclude<QueryIntent, "auto">;
  expectedTop3Ids: string[];
  expectedExpansionContains?: string;
  candidates: ResearchArtifact[];
}

const NOW_MS = Date.parse("2026-12-30T00:00:00Z");

function art(
  overrides: Partial<ResearchArtifact> & { id: string; title: string },
): ResearchArtifact {
  return {
    kind: "repo",
    source: "github",
    url: `https://example.com/${overrides.id}`,
    summary: "",
    authors: ["author"],
    metrics: {},
    tags: [],
    links: [],
    canonicalKeys: [overrides.id],
    ...overrides,
  };
}

/**
 * 12-query $0 deterministic retrieval benchmark exercising every PR #12/#13/#15 capability:
 * - Multi-phrasing conceptual recall (--alt)
 * - Fresh low-star gem protection against older 50k-star classics
 * - Two-pass buzzword discovery from Round-1 OpenAlex/HF tags
 * - Intent & domain routing (release/bug, benchmark/eval, community consensus, paper deep)
 * - Official docs, GitHub Releases, live leaderboards, and distractor suppression
 * - Local semantic reranker lift when surface wording differs from the query
 */
export const RETRIEVAL_BENCH_CASES: RetrievalBenchCase[] = [
  {
    id: "RB01",
    category: "conceptual_alt",
    query: "personal alignment",
    altQueries: ["pluralistic alignment", "personalized RLHF"],
    expectedDomain: "ai",
    expectedTop3Ids: ["arxiv:2612.90001"],
    candidates: [
      art({
        id: "github:old/alignment-lint",
        title: "old/alignment-lint",
        summary: "CSS text alignment linter for personal websites.",
        publishedAt: "2022-01-01",
        metrics: { stars: 4_000 },
        sourceRank: 0,
      }),
      art({
        id: "arxiv:2612.90001",
        kind: "paper",
        source: "arxiv",
        title: "Pluralistic Alignment via Steerable User Preference Models",
        summary: "Value-diverse alignment optimizing personalized RLHF objectives.",
        publishedAt: "2026-12-12",
        sourceRank: 3,
      }),
    ],
  },
  {
    id: "RB02",
    category: "fresh_gem",
    query: "vllm prefix cache compaction",
    expectedDomain: "ai",
    expectedTop3Ids: ["github:newlab/prefix-compact"],
    candidates: [
      art({
        id: "github:giant/ml-cache-classic",
        title: "giant/ml-cache-classic",
        summary: "General caching utilities for ML workloads.",
        publishedAt: "2021-05-01",
        updatedAt: "2022-03-01",
        metrics: { stars: 55_000 },
        sourceRank: 0,
      }),
      art({
        id: "github:newlab/prefix-compact",
        title: "newlab/prefix-compact",
        summary: "vLLM prefix cache compaction controller for multi-step coding agents.",
        publishedAt: "2026-12-18",
        updatedAt: "2026-12-28",
        metrics: { stars: 22 },
        sourceRank: 5,
      }),
    ],
  },
  {
    id: "RB03",
    category: "fresh_gem",
    query: "sqlite rust concurrent writes",
    expectedDomain: "software",
    expectedTop3Ids: ["github:indie/sqlite-mvcc-rs"],
    candidates: [
      ...Array.from({ length: 8 }, (_, i) =>
        art({
          id: `github:classic/sqlite-rust-${i}`,
          title: `classic/sqlite-rust-${i}`,
          summary: "Mature SQLite Rust wrapper supporting concurrent reads and writes.",
          publishedAt: "2022-01-01",
          updatedAt: "2023-01-01",
          metrics: { stars: 30_000 - i * 1_000 },
          sourceRank: i,
        }),
      ),
      art({
        id: "github:indie/sqlite-mvcc-rs",
        title: "indie/sqlite-mvcc-rs",
        summary: "Embedded SQLite Rust concurrent writes engine using MVCC snapshots.",
        publishedAt: "2026-12-20",
        updatedAt: "2026-12-26",
        metrics: { stars: 15 },
        sourceRank: 11,
      }),
    ],
  },
  {
    id: "RB04",
    category: "buzzword_pass2",
    query: "personal alignment",
    expectedDomain: "ai",
    expectedTop3Ids: ["openalex:W101"],
    expectedExpansionContains: "pluralistic",
    candidates: [
      art({
        id: "openalex:W101",
        kind: "paper",
        source: "openalex",
        title: "Pluralistic Alignment: Roadmap for Value-Diverse Assistants",
        summary: "Personal alignment across diverse user values.",
        tags: ["Pluralistic Alignment", "Steerable Preferences"],
        publishedAt: "2026-11-10",
      }),
      art({
        id: "hf:paper:2611.99999",
        kind: "paper",
        source: "huggingface",
        title: "Pluralistic Alignment Benchmarks for Personalized Agents",
        summary: "Personal alignment evaluation benchmarks.",
        tags: ["Pluralistic Alignment"],
        publishedAt: "2026-11-22",
      }),
    ],
  },
  {
    id: "RB05",
    category: "intent_routing",
    query: "duckdb v2.0 breaking change migration bug",
    expectedDomain: "software",
    expectedIntent: "release_bug",
    expectedTop3Ids: ["ghrelease:duckdb/duckdb@v2.0.1"],
    candidates: [
      art({
        id: "ghrelease:duckdb/duckdb@v2.0.1",
        kind: "package",
        source: "github_releases",
        title: "duckdb/duckdb release v2.0.1 — Bugfix & Migration Notes",
        summary: "DuckDB v2.0 breaking change migration fixes and regressions.",
        publishedAt: "2026-11-20",
        sourceRank: 0,
      }),
      art({
        id: "arxiv:2201.00001",
        kind: "paper",
        source: "arxiv",
        title: "Analytical Query Processing Survey",
        summary: "Historical database survey mentioning DuckDB.",
        publishedAt: "2022-01-01",
        metrics: { citations: 600 },
        sourceRank: 2,
      }),
    ],
  },
  {
    id: "RB06",
    category: "release_notes",
    query: "rolldown 1.6.0 breaking change cjs umd",
    expectedDomain: "software",
    expectedIntent: "release_bug",
    expectedTop3Ids: ["ghrelease:rolldown/rolldown@v1.6.0"],
    candidates: [
      art({
        id: "ghrelease:rolldown/rolldown@v1.6.0",
        kind: "package",
        source: "github_releases",
        title: "rolldown/rolldown release v1.6.0",
        summary: "Peak memory down 27%; breaking change for CJS/UMD entry export * from external.",
        publishedAt: "2026-12-23",
        sourceRank: 0,
      }),
    ],
  },
  {
    id: "RB07",
    category: "official_docs",
    query: "anthropic prompt caching ttl limits",
    expectedTop3Ids: ["doc:anthropic-prompt-caching"],
    candidates: [
      art({
        id: "doc:anthropic-prompt-caching",
        kind: "webpage",
        source: "docs",
        title: "Prompt caching (Anthropic Docs [Messages])",
        summary: "Official Anthropic prompt caching TTL limits and breakpoints.",
        publishedAt: "2026-12-01",
        sourceRank: 0,
      }),
      art({
        id: "bsky:random-rant",
        kind: "post",
        source: "bluesky",
        title: "Caching rant",
        summary: "Anyone else hitting limits with prompt caching?",
        metrics: { likes: 1 },
        sourceRank: 1,
      }),
    ],
  },
  {
    id: "RB08",
    category: "leaderboard",
    query: "best coding model swe-bench leaderboard 2026",
    expectedDomain: "ai",
    expectedIntent: "benchmark_eval",
    expectedTop3Ids: ["benchmark:swebench-verified"],
    candidates: [
      art({
        id: "benchmark:swebench-verified",
        kind: "dataset",
        source: "benchmarks",
        title: "SWE-bench Verified Live Leaderboard",
        summary: "Top coding model standings on SWE-bench Verified 2026.",
        publishedAt: "2026-12-15",
        metrics: { points: 79 },
        sourceRank: 0,
      }),
    ],
  },
  {
    id: "RB09",
    category: "intent_routing",
    query: "practitioner consensus on vllm vs sglang in production",
    expectedDomain: "ai",
    expectedIntent: "community_consensus",
    expectedTop3Ids: ["lobsters:vllm-sglang"],
    candidates: [
      art({
        id: "lobsters:vllm-sglang",
        kind: "discussion",
        source: "lobsters",
        title: "vLLM vs SGLang in production: practitioner consensus & gotchas",
        summary: "Real-world serving throughput and stability comparison.",
        publishedAt: "2026-12-10",
        metrics: { points: 92, comments: 44 },
        sourceRank: 0,
      }),
    ],
  },
  {
    id: "RB10",
    category: "intent_routing",
    query: "recent arxiv paper citations on haar unitary weingarten formalization",
    expectedDomain: "math",
    expectedIntent: "paper_deep",
    expectedTop3Ids: ["arxiv:2612.26363"],
    candidates: [
      art({
        id: "arxiv:2612.26363",
        kind: "paper",
        source: "arxiv",
        title: "lean-haar: Formalizing Haar Unitary Weingarten Calculus in Lean 4",
        summary: "Formalized Weingarten formula for Haar unitary integrals.",
        publishedAt: "2026-12-15",
        sourceRank: 0,
      }),
    ],
  },
  {
    id: "RB11",
    category: "distractor_filter",
    query: "steerable user preferences",
    expectedDomain: "ai",
    expectedTop3Ids: ["hf:paper:2612.77777"],
    candidates: [
      art({
        id: "bsky:low-signal-spam",
        kind: "post",
        source: "bluesky",
        title: "Steerable user preferences!!",
        summary: "Check out my newsletter!",
        metrics: { likes: 0 },
        sourceRank: 0,
      }),
      art({
        id: "hf:paper:2612.77777",
        kind: "paper",
        source: "huggingface",
        title: "Steerable User Preferences via Multi-Objective Reward Adapters",
        summary: "Empirical study on steerable user preferences in open-weight models.",
        publishedAt: "2026-12-14",
        metrics: { upvotes: 14 },
        sourceRank: 1,
      }),
    ],
  },
  {
    id: "RB12",
    category: "semantic_rerank",
    query: "stopping agents from agreeing with wrong user pushback",
    expectedDomain: "ai",
    expectedTop3Ids: ["arxiv:2605.27288"],
    candidates: [
      art({
        id: "github:noise/pushback-ui",
        title: "noise/pushback-ui",
        summary: "Stopping UI pushback animations for web user agents.",
        publishedAt: "2026-10-01",
        metrics: { stars: 300 },
        sourceRank: 0,
      }),
      art({
        id: "arxiv:2605.27288",
        kind: "paper",
        source: "arxiv",
        title: "MUSE: Disentangling Sycophancy and Epistemic Uncertainty Under Adversarial Challenge",
        summary: "Measures conformity and false concession when users challenge grounded answers.",
        publishedAt: "2026-05-20",
        sourceRank: 4,
      }),
    ],
  },
];

export interface RetrievalBenchReport {
  totalCases: number;
  hitAt3Rate: number;
  mrr: number;
  routingAccuracy: number;
  pass2RecallRate: number;
  perCase: Array<{
    id: string;
    category: string;
    hitAt3: boolean;
    rank: number | null;
    routingOk: boolean;
    expansionOk: boolean;
  }>;
}

export async function runRetrievalBench(options: {
  reserveFreshSlots?: boolean;
  useAltQueries?: boolean;
  rerankScorer?: RerankScorer;
} = {}): Promise<RetrievalBenchReport> {
  const { reserveFreshSlots = true, useAltQueries = true, rerankScorer } = options;
  const perCase: RetrievalBenchReport["perCase"] = [];
  let hits = 0;
  let rrSum = 0;
  let routingTotal = 0;
  let routingPassed = 0;
  let expTotal = 0;
  let expPassed = 0;

  for (const tc of RETRIEVAL_BENCH_CASES) {
    let clusters = clusterAndRankArtifacts(tc.candidates, {
      query: tc.query,
      altQueries: useAltQueries ? tc.altQueries : undefined,
      sort: "relevance",
      limit: 8,
      nowMs: NOW_MS,
      reserveFreshSlots,
      disableRelevanceFloor: Boolean(rerankScorer),
    });

    if (rerankScorer && clusters.length > 1) {
      const rr = await rerankClusters(tc.query, clusters, { scorer: rerankScorer });
      clusters = rr.clusters;
    }

    const expectedSet = new Set(tc.expectedTop3Ids);
    const foundIdx = clusters.findIndex((c) => expectedSet.has(c.primary.id));
    const rank = foundIdx === -1 ? null : foundIdx + 1;
    const hitAt3 = rank !== null && rank <= 3;
    if (hitAt3) hits += 1;
    if (rank !== null) rrSum += 1 / rank;

    let routingOk = true;
    if (tc.expectedDomain || tc.expectedIntent) {
      routingTotal += 1;
      if (tc.expectedDomain && inferDomain(tc.query) !== tc.expectedDomain) routingOk = false;
      if (tc.expectedIntent && inferIntent(tc.query) !== tc.expectedIntent) routingOk = false;
      if (routingOk) routingPassed += 1;
    }

    let expansionOk = true;
    if (tc.expectedExpansionContains) {
      expTotal += 1;
      const terms = extractExpansionTerms(
        tc.query,
        clusters.map((c) => ({
          title: c.primary.title,
          tags: c.primary.tags,
          source: c.primary.source,
          relevance: c.relevance,
        })),
      );
      expansionOk = terms.some((t) =>
        t.toLowerCase().includes(tc.expectedExpansionContains!.toLowerCase()),
      );
      if (expansionOk) expPassed += 1;
    }

    perCase.push({ id: tc.id, category: tc.category, hitAt3, rank, routingOk, expansionOk });
  }

  const n = RETRIEVAL_BENCH_CASES.length;
  return {
    totalCases: n,
    hitAt3Rate: Math.round((hits / n) * 1000) / 10,
    mrr: Math.round((rrSum / n) * 1000) / 1000,
    routingAccuracy: routingTotal === 0 ? 100 : Math.round((routingPassed / routingTotal) * 1000) / 10,
    pass2RecallRate: expTotal === 0 ? 100 : Math.round((expPassed / expTotal) * 1000) / 10,
    perCase,
  };
}

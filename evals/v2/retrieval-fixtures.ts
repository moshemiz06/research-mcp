import type {
  ArtifactKind,
  ClusteredResult,
  DomainCategory,
  InspectionResult,
  RecencyWindow,
  ResearchArtifact,
  SearchQuery,
  SortMode,
  SourceAdapter,
  SourceId,
} from "../../src/types.js";
import { ResearchEngine } from "../../src/core/engine.js";
import { SourceRegistry } from "../../src/sources/registry.js";

export interface FixtureSourcePayload {
  source: SourceId;
  domains?: Array<Exclude<DomainCategory, "auto">>;
  artifacts?: ResearchArtifact[];
  warning?: string;
  /** Simulate an unhandled adapter crash to test engine fault isolation. */
  throwError?: string;
}

export interface RetrievalFixture {
  id: string;
  description: string;
  query: string;
  domain: DomainCategory;
  recency?: RecencyWindow;
  sort?: SortMode;
  limit?: number;
  /** Frozen "now" ISO string for deterministic recency scoring & cutoffs. */
  nowIso: string;
  sources: FixtureSourcePayload[];
  /**
   * Each inner array is an OR-group of acceptable canonical keys / artifact IDs
   * representing one required logical artifact.
   */
  requiredGroups: string[][];
  /** Pairs of canonical keys / IDs that must NEVER be merged into the same cluster. */
  forbiddenMerges?: Array<[string, string]>;
  /** Keys/IDs that must NOT appear anywhere in results (e.g., stale items under recency cutoff). */
  forbiddenPresent?: string[];
  /** Maximum standalone social (`kind === "post"`) results allowed in top 5. */
  maxSocialInTop5?: number;
  /** Minimum Recall@5 across requiredGroups (default 1.0). */
  minRecallAt5?: number;
  /** Minimum MRR across requiredGroups (default 0.35). */
  minMrr?: number;
  /** Assert specific kinds appear among `brief({ inspectTop: 3 })` deep-dive targets. */
  expectedBriefInspectKinds?: ArtifactKind[];
  /** Assert `brief({ inspectTop: 3 })` never wastes a deep dive on these kinds. */
  forbiddenBriefInspectKinds?: ArtifactKind[];
  /** Minimum number of distinct sources merged into the #1 cluster (for dedupe fixtures). */
  minTopClusterSources?: number;
  /** Expect at least N warnings recorded (for outage fixtures). */
  minWarnings?: number;
}

export interface RetrievalFixtureReport {
  id: string;
  recallAt5: number;
  recallAt10: number;
  mrr: number;
  entityCoverage: number;
  duplicateRate: number;
  socialInTop5: number;
  briefInspectKinds: ArtifactKind[];
  warnings: number;
  failures: string[];
  passed: boolean;
}

function makeArt(
  partial: Partial<ResearchArtifact> & Pick<ResearchArtifact, "id" | "kind" | "source" | "title" | "url">,
): ResearchArtifact {
  return {
    summary: "",
    authors: [],
    metrics: {},
    tags: [],
    links: [{ type: partial.kind === "repo" ? "github" : partial.kind === "paper" ? "arxiv" : "other", url: partial.url }],
    canonicalKeys: [partial.id],
    ...partial,
  };
}

const FROZEN_NOW = "2026-12-28T18:00:00Z";

export const RETRIEVAL_FIXTURES: RetrievalFixture[] = [
  {
    id: "multi-entity-sqlite",
    description: "Multi-entity SQLite/libSQL/Turso/DuckDB comparison beats 0-like Bluesky flood",
    query: "embedded SQLite libSQL Turso DuckDB vector sync",
    domain: "software",
    nowIso: FROZEN_NOW,
    limit: 10,
    sources: [
      {
        source: "github",
        domains: ["software", "general"],
        artifacts: [
          makeArt({
            id: "github:sqliteai/sqlite-vector",
            kind: "repo",
            source: "github",
            title: "sqliteai/sqlite-vector",
            url: "https://github.com/sqliteai/sqlite-vector",
            summary: "Cross-platform SQLite extension bringing vector search to embedded databases",
            updatedAt: "2026-11-30T00:00:00Z",
            metrics: { stars: 1254 },
            tags: ["C", "sqlite", "vector"],
            canonicalKeys: ["github:sqliteai/sqlite-vector"],
            sourceRank: 0,
          }),
          makeArt({
            id: "github:duckdb/duckdb",
            kind: "repo",
            source: "github",
            title: "duckdb/duckdb",
            url: "https://github.com/duckdb/duckdb",
            summary: "DuckDB is a high-performance analytical in-process SQL database system",
            updatedAt: "2026-12-27T00:00:00Z",
            metrics: { stars: 44581 },
            tags: ["C++", "embedded-database", "sql"],
            canonicalKeys: ["github:duckdb/duckdb"],
            sourceRank: 1,
          }),
          makeArt({
            id: "github:tursodatabase/turso",
            kind: "repo",
            source: "github",
            title: "tursodatabase/turso",
            url: "https://github.com/tursodatabase/turso",
            summary: "A SQL database in Rust: SQLite-compatible embedded database",
            updatedAt: "2026-12-28T00:00:00Z",
            metrics: { stars: 25737 },
            tags: ["Rust", "sqlite", "embedded-database"],
            canonicalKeys: ["github:tursodatabase/turso"],
            sourceRank: 2,
          }),
          makeArt({
            id: "github:tursodatabase/libsql",
            kind: "repo",
            source: "github",
            title: "tursodatabase/libsql",
            url: "https://github.com/tursodatabase/libsql",
            summary: "libSQL is an open-source fork of SQLite with sync and embedded replicas",
            updatedAt: "2026-12-16T00:00:00Z",
            metrics: { stars: 17520 },
            tags: ["Rust", "C", "sqlite"],
            canonicalKeys: ["github:tursodatabase/libsql"],
            sourceRank: 3,
          }),
        ],
      },
      {
        source: "bluesky",
        domains: ["software", "general"],
        artifacts: [0, 1, 2, 3].map((i) =>
          makeArt({
            id: `bsky:sqlite-noise-${i}`,
            kind: "post",
            source: "bluesky",
            title: `TIL SQLite libSQL Turso DuckDB embedded vector sync thought ${i} — @user${i}.bsky.social`,
            url: `https://bsky.app/profile/user${i}.bsky.social/post/p${i}`,
            summary: "Thinking about embedded SQLite libSQL Turso DuckDB vector sync today",
            publishedAt: "2026-12-25T00:00:00Z",
            metrics: { likes: 0, reposts: 0, comments: 0 },
            canonicalKeys: [`bsky:sqlite-noise-${i}`],
            sourceRank: i,
          }),
        ),
      },
    ],
    requiredGroups: [
      ["github:duckdb/duckdb"],
      ["github:tursodatabase/turso"],
      ["github:tursodatabase/libsql"],
      ["github:sqliteai/sqlite-vector"],
    ],
    maxSocialInTop5: 1,
    expectedBriefInspectKinds: ["repo"],
    forbiddenBriefInspectKinds: ["post"],
  },
  {
    id: "multi-entity-crdt",
    description: "CRDT comparison surfaces Yjs, Automerge, Loro and merges npm package into GitHub repo",
    query: "local-first CRDT collaborative sync Yjs Automerge Loro",
    domain: "software",
    nowIso: FROZEN_NOW,
    limit: 10,
    sources: [
      {
        source: "github",
        domains: ["software"],
        artifacts: [
          makeArt({
            id: "github:yjs/yjs",
            kind: "repo",
            source: "github",
            title: "yjs/yjs",
            url: "https://github.com/yjs/yjs",
            summary: "Shared data types for building collaborative software (CRDT)",
            updatedAt: "2026-12-10T00:00:00Z",
            metrics: { stars: 23234 },
            tags: ["TypeScript", "crdt", "local-first"],
            canonicalKeys: ["github:yjs/yjs"],
            sourceRank: 1,
          }),
          makeArt({
            id: "github:automerge/automerge",
            kind: "repo",
            source: "github",
            title: "automerge/automerge",
            url: "https://github.com/automerge/automerge",
            summary: "A JSON-like CRDT data structure in Rust and TypeScript for local-first sync",
            updatedAt: "2026-12-20T00:00:00Z",
            metrics: { stars: 6819 },
            tags: ["Rust", "TypeScript", "crdt"],
            canonicalKeys: ["github:automerge/automerge"],
            sourceRank: 2,
          }),
          makeArt({
            id: "github:loro-dev/loro",
            kind: "repo",
            source: "github",
            title: "loro-dev/loro",
            url: "https://github.com/loro-dev/loro",
            summary: "Make your JSON data collaborative and version-controlled with Rust CRDTs",
            updatedAt: "2026-12-22T00:00:00Z",
            metrics: { stars: 6394 },
            tags: ["Rust", "crdt", "local-first"],
            canonicalKeys: ["github:loro-dev/loro"],
            sourceRank: 3,
          }),
          makeArt({
            id: "github:random/crdt-tutorial-app",
            kind: "repo",
            source: "github",
            title: "random/crdt-tutorial-app",
            url: "https://github.com/random/crdt-tutorial-app",
            summary: "Local-first CRDT collaborative sync demo using Yjs Automerge Loro",
            updatedAt: "2026-12-26T00:00:00Z",
            metrics: { stars: 3 },
            canonicalKeys: ["github:random/crdt-tutorial-app"],
            sourceRank: 0,
          }),
        ],
      },
      {
        source: "packages",
        domains: ["software"],
        artifacts: [
          makeArt({
            id: "npm:yjs",
            kind: "package",
            source: "packages",
            title: "npm: yjs (13.6.20)",
            url: "https://www.npmjs.com/package/yjs",
            summary: "CRDT framework for collaborative editing",
            updatedAt: "2026-11-15T00:00:00Z",
            metrics: { downloads: 12_000_000 },
            canonicalKeys: ["npm:yjs", "github:yjs/yjs"],
            sourceRank: 0,
          }),
        ],
      },
    ],
    requiredGroups: [
      ["github:yjs/yjs"],
      ["github:automerge/automerge"],
      ["github:loro-dev/loro"],
    ],
    minTopClusterSources: 2,
    maxSocialInTop5: 1,
  },
  {
    id: "multi-entity-serving",
    description: "AI serving comparison surfaces vLLM, SGLang, TensorRT-LLM alongside quantization paper",
    query: "vLLM SGLang TensorRT-LLM quantization",
    domain: "ai",
    nowIso: FROZEN_NOW,
    limit: 10,
    sources: [
      {
        source: "github",
        domains: ["ai"],
        artifacts: [
          makeArt({
            id: "github:vllm-project/vllm",
            kind: "repo",
            source: "github",
            title: "vllm-project/vllm",
            url: "https://github.com/vllm-project/vllm",
            summary: "High-throughput and memory-efficient LLM inference engine with FP8/AWQ quantization",
            updatedAt: "2026-12-28T00:00:00Z",
            metrics: { stars: 99782 },
            tags: ["Python", "cuda", "quantization"],
            canonicalKeys: ["github:vllm-project/vllm"],
            sourceRank: 1,
          }),
          makeArt({
            id: "github:sgl-project/sglang",
            kind: "repo",
            source: "github",
            title: "sgl-project/sglang",
            url: "https://github.com/sgl-project/sglang",
            summary: "Fast serving framework for LLMs and VLMs with FP8 quantization",
            updatedAt: "2026-12-28T00:00:00Z",
            metrics: { stars: 40275 },
            tags: ["Python", "cuda", "quantization"],
            canonicalKeys: ["github:sgl-project/sglang"],
            sourceRank: 2,
          }),
          makeArt({
            id: "github:nvidia/tensorrt-llm",
            kind: "repo",
            source: "github",
            title: "NVIDIA/TensorRT-LLM",
            url: "https://github.com/NVIDIA/TensorRT-LLM",
            summary: "TensorRT-LLM provides FP4/FP8/INT4 quantization kernels for LLM inference",
            updatedAt: "2026-12-27T00:00:00Z",
            metrics: { stars: 15413 },
            tags: ["C++", "cuda", "quantization"],
            canonicalKeys: ["github:nvidia/tensorrt-llm"],
            sourceRank: 3,
          }),
        ],
      },
      {
        source: "arxiv",
        domains: ["ai"],
        artifacts: [
          makeArt({
            id: "arxiv:2611.01234",
            kind: "paper",
            source: "arxiv",
            title: "FP4Serve: Benchmarking Quantized Serving Across vLLM, SGLang, and TensorRT-LLM",
            url: "https://arxiv.org/abs/2611.01234",
            summary: "Systematic quantization latency and throughput benchmark across vLLM, SGLang, and TensorRT-LLM",
            publishedAt: "2026-11-10T00:00:00Z",
            metrics: { citations: 18 },
            canonicalKeys: ["arxiv:2611.01234"],
            sourceRank: 0,
          }),
        ],
      },
    ],
    requiredGroups: [
      ["arxiv:2611.01234"],
      ["github:vllm-project/vllm"],
      ["github:sgl-project/sglang"],
      ["github:nvidia/tensorrt-llm"],
    ],
    expectedBriefInspectKinds: ["paper", "repo"],
  },
  {
    id: "social-noise-flood",
    description: "Low-engagement Bluesky posts do not flood top 5 or steal brief deep dives",
    query: "Rust async runtime Tokio benchmarks",
    domain: "software",
    nowIso: FROZEN_NOW,
    limit: 8,
    sources: [
      {
        source: "bluesky",
        domains: ["software"],
        artifacts: [0, 1, 2, 3, 4].map((i) =>
          makeArt({
            id: `bsky:tokio-chatter-${i}`,
            kind: "post",
            source: "bluesky",
            title: `Rust async runtime Tokio benchmarks note ${i} — @dev${i}.bsky.social`,
            url: `https://bsky.app/profile/dev${i}.bsky.social/post/t${i}`,
            summary: "Rust async runtime Tokio benchmarks are interesting",
            publishedAt: "2026-12-27T00:00:00Z",
            metrics: { likes: 0, reposts: 0, comments: 0 },
            canonicalKeys: [`bsky:tokio-chatter-${i}`],
            sourceRank: i,
          }),
        ),
      },
      {
        source: "github",
        domains: ["software"],
        artifacts: [
          makeArt({
            id: "github:tokio-rs/tokio",
            kind: "repo",
            source: "github",
            title: "tokio-rs/tokio",
            url: "https://github.com/tokio-rs/tokio",
            summary: "A runtime for writing reliable asynchronous applications with Rust",
            updatedAt: "2026-12-20T00:00:00Z",
            metrics: { stars: 29500 },
            tags: ["Rust", "async", "runtime"],
            canonicalKeys: ["github:tokio-rs/tokio"],
            sourceRank: 0,
          }),
          makeArt({
            id: "github:bytedance/monoio",
            kind: "repo",
            source: "github",
            title: "bytedance/monoio",
            url: "https://github.com/bytedance/monoio",
            summary: "A thread-per-core Rust async runtime built on io_uring with Tokio benchmarks",
            updatedAt: "2026-12-18T00:00:00Z",
            metrics: { stars: 4100 },
            tags: ["Rust", "async", "runtime", "benchmarks"],
            canonicalKeys: ["github:bytedance/monoio"],
            sourceRank: 1,
          }),
          makeArt({
            id: "github:datadog/glommio",
            kind: "repo",
            source: "github",
            title: "DataDog/glommio",
            url: "https://github.com/DataDog/glommio",
            summary: "Thread-per-core Rust async runtime targeting io_uring with Tokio comparison benchmarks",
            updatedAt: "2026-11-28T00:00:00Z",
            metrics: { stars: 3600 },
            tags: ["Rust", "async", "runtime"],
            canonicalKeys: ["github:datadog/glommio"],
            sourceRank: 2,
          }),
        ],
      },
      {
        source: "hackernews",
        domains: ["software"],
        artifacts: [
          makeArt({
            id: "hn:48811223",
            kind: "discussion",
            source: "hackernews",
            title: "Benchmarking Rust async runtimes: Tokio vs Monoio vs Glommio",
            url: "https://news.ycombinator.com/item?id=48811223",
            summary: "Production benchmark comparing Rust async runtimes including Tokio under tail-latency load",
            publishedAt: "2026-10-05T00:00:00Z",
            metrics: { points: 310, comments: 142 },
            canonicalKeys: ["hn:48811223"],
            sourceRank: 0,
          }),
        ],
      },
      {
        source: "blogs",
        domains: ["software"],
        artifacts: [
          makeArt({
            id: "blog:tokio-2026",
            kind: "webpage",
            source: "blogs",
            title: "Tokio Work-Stealing Scheduler Benchmarks in Production",
            url: "https://example.org/tokio-benchmarks",
            summary: "Deep dive into Rust async runtime Tokio benchmarks and scheduler contention",
            publishedAt: "2026-11-12T00:00:00Z",
            metrics: {},
            canonicalKeys: ["url:example.org/tokio-benchmarks"],
            sourceRank: 0,
          }),
        ],
      },
    ],
    requiredGroups: [
      ["github:tokio-rs/tokio"],
      ["hn:48811223"],
      ["url:example.org/tokio-benchmarks"],
    ],
    maxSocialInTop5: 1,
    forbiddenBriefInspectKinds: ["post"],
  },
  {
    id: "cross-source-paper-dedupe",
    description: "Same paper across arXiv, HF, OpenReview, and HN merges into one #1 cluster",
    query: "SkillOrchestra agent orchestration reinforcement learning",
    domain: "ai",
    nowIso: FROZEN_NOW,
    limit: 8,
    sources: [
      {
        source: "arxiv",
        domains: ["ai"],
        artifacts: [
          makeArt({
            id: "arxiv:2602.19672",
            kind: "paper",
            source: "arxiv",
            title: "SkillOrchestra: Learning to Route Agent Skills with Reinforcement Learning",
            url: "https://arxiv.org/abs/2602.19672",
            summary: "We compare skill-based routing and RL fine-tuning for multi-agent orchestration.",
            publishedAt: "2026-02-22T00:00:00Z",
            canonicalKeys: ["arxiv:2602.19672"],
            sourceRank: 0,
          }),
        ],
      },
      {
        source: "huggingface",
        domains: ["ai"],
        artifacts: [
          makeArt({
            id: "hf:paper:2602.19672",
            kind: "paper",
            source: "huggingface",
            title: "SkillOrchestra: Learning to Route Agent Skills with Reinforcement Learning",
            url: "https://huggingface.co/papers/2602.19672",
            summary: "SkillOrchestra evaluates skill routing vs RL orchestration across agent benchmarks.",
            publishedAt: "2026-02-23T00:00:00Z",
            metrics: { upvotes: 94 },
            canonicalKeys: ["arxiv:2602.19672", "hf:paper:2602.19672"],
            sourceRank: 0,
          }),
        ],
      },
      {
        source: "hackernews",
        domains: ["ai"],
        artifacts: [
          makeArt({
            id: "hn:49100200",
            kind: "discussion",
            source: "hackernews",
            title: "SkillOrchestra: Learning to Route Agent Skills",
            url: "https://news.ycombinator.com/item?id=49100200",
            summary: "Discussion of https://arxiv.org/abs/2602.19672 on agent orchestration",
            publishedAt: "2026-02-25T00:00:00Z",
            metrics: { points: 185, comments: 77 },
            canonicalKeys: ["hn:49100200", "arxiv:2602.19672"],
            sourceRank: 0,
          }),
        ],
      },
      {
        source: "openreview",
        domains: ["ai"],
        artifacts: [
          makeArt({
            id: "openreview:skillorch01",
            kind: "paper",
            source: "openreview",
            title: "SkillOrchestra: Learning to Route Agent Skills with Reinforcement Learning",
            url: "https://openreview.net/forum?id=skillorch01",
            summary: "ICLR submission comparing skill routing and RL orchestration.",
            publishedAt: "2026-02-20T00:00:00Z",
            canonicalKeys: ["openreview:skillorch01"],
            sourceRank: 0,
          }),
        ],
      },
    ],
    requiredGroups: [["arxiv:2602.19672"]],
    minTopClusterSources: 4,
  },
  {
    id: "forbidden-fuzzy-merges",
    description: "Distinct versioned/subtitled papers with different arXiv IDs are never falsely merged",
    query: "Llama open foundation models",
    domain: "ai",
    nowIso: FROZEN_NOW,
    limit: 10,
    sources: [
      {
        source: "arxiv",
        domains: ["ai"],
        artifacts: [
          makeArt({
            id: "arxiv:2307.09288",
            kind: "paper",
            source: "arxiv",
            title: "Llama 2: Open Foundation and Fine-Tuned Chat Models",
            url: "https://arxiv.org/abs/2307.09288",
            summary: "We develop and release Llama 2, a collection of open foundation models.",
            publishedAt: "2023-07-18T00:00:00Z",
            canonicalKeys: ["arxiv:2307.09288"],
            sourceRank: 0,
          }),
          makeArt({
            id: "arxiv:2407.21783",
            kind: "paper",
            source: "arxiv",
            title: "Llama 3: Open Foundation and Fine-Tuned Chat Models",
            url: "https://arxiv.org/abs/2407.21783",
            summary: "We introduce Llama 3, a new generation of open foundation models.",
            publishedAt: "2024-07-31T00:00:00Z",
            canonicalKeys: ["arxiv:2407.21783"],
            sourceRank: 1,
          }),
          makeArt({
            id: "arxiv:2501.11111",
            kind: "paper",
            source: "arxiv",
            title: "Deep Learning: Forest Mapping — Part I",
            url: "https://arxiv.org/abs/2501.11111",
            summary: "Open foundation models applied to forest canopy mapping.",
            publishedAt: "2025-01-10T00:00:00Z",
            canonicalKeys: ["arxiv:2501.11111"],
            sourceRank: 2,
          }),
          makeArt({
            id: "arxiv:2501.22222",
            kind: "paper",
            source: "arxiv",
            title: "Deep Learning: Cardiac Imaging — Part II",
            url: "https://arxiv.org/abs/2501.22222",
            summary: "Open foundation models applied to cardiac imaging.",
            publishedAt: "2025-01-12T00:00:00Z",
            canonicalKeys: ["arxiv:2501.22222"],
            sourceRank: 3,
          }),
        ],
      },
    ],
    requiredGroups: [["arxiv:2307.09288"], ["arxiv:2407.21783"]],
    forbiddenMerges: [
      ["arxiv:2307.09288", "arxiv:2407.21783"],
      ["arxiv:2501.11111", "arxiv:2501.22222"],
    ],
  },
  {
    id: "collection-identity-isolation",
    description: "HF Collection keeps member papers as links without collapsing unrelated papers",
    query: "single-cell RNA foundation models",
    domain: "science",
    nowIso: FROZEN_NOW,
    limit: 10,
    sources: [
      {
        source: "huggingface",
        domains: ["science", "ai"],
        artifacts: [
          makeArt({
            id: "hf:collection:bio/scrna-models",
            kind: "space",
            source: "huggingface",
            title: "Curated Single-Cell RNA Foundation Models Collection",
            url: "https://huggingface.co/collections/bio/scrna-models",
            summary: "Collection tracking open single-cell RNA foundation models and checkpoints.",
            updatedAt: "2026-10-01T00:00:00Z",
            metrics: { upvotes: 45 },
            links: [
              { type: "huggingface", url: "https://huggingface.co/collections/bio/scrna-models" },
              { type: "arxiv", url: "https://arxiv.org/abs/2305.00001" },
              { type: "arxiv", url: "https://arxiv.org/abs/2306.00002" },
            ],
            canonicalKeys: ["hf:collection:bio/scrna-models"],
            sourceRank: 0,
          }),
        ],
      },
      {
        source: "arxiv",
        domains: ["science"],
        artifacts: [
          makeArt({
            id: "arxiv:2305.00001",
            kind: "paper",
            source: "arxiv",
            title: "scGPT: Toward Building a Foundation Model for Single-Cell Multi-omics",
            url: "https://arxiv.org/abs/2305.00001",
            summary: "Single-cell RNA foundation model trained on 33 million cells.",
            publishedAt: "2023-05-01T00:00:00Z",
            metrics: { citations: 950 },
            canonicalKeys: ["arxiv:2305.00001"],
            sourceRank: 0,
          }),
          makeArt({
            id: "arxiv:2306.00002",
            kind: "paper",
            source: "arxiv",
            title: "Geneformer: Transfer Learning Enables Predictions in Network Biology",
            url: "https://arxiv.org/abs/2306.00002",
            summary: "Transformer foundation model pretrained on single-cell RNA transcriptomes.",
            publishedAt: "2023-06-01T00:00:00Z",
            metrics: { citations: 1100 },
            canonicalKeys: ["arxiv:2306.00002"],
            sourceRank: 1,
          }),
        ],
      },
      {
        source: "github",
        domains: ["science"],
        artifacts: [
          makeArt({
            id: "github:bowang-lab/scgpt",
            kind: "repo",
            source: "github",
            title: "bowang-lab/scGPT",
            url: "https://github.com/bowang-lab/scGPT",
            summary: "Official implementation of scGPT single-cell RNA foundation model",
            updatedAt: "2026-11-15T00:00:00Z",
            metrics: { stars: 2100 },
            canonicalKeys: ["github:bowang-lab/scgpt"],
            sourceRank: 0,
          }),
        ],
      },
    ],
    requiredGroups: [
      ["arxiv:2305.00001"],
      ["arxiv:2306.00002"],
      ["github:bowang-lab/scgpt"],
    ],
    forbiddenMerges: [
      ["arxiv:2305.00001", "arxiv:2306.00002"],
      ["hf:collection:bio/scrna-models", "arxiv:2305.00001"],
    ],
    expectedBriefInspectKinds: ["paper", "space"],
  },
  {
    id: "exact-phrase-acronym-symmetry",
    description: "Exact phrase 'Model Context Protocol' and acronym 'MCP' both score high symmetrically",
    query: "Model Context Protocol agent delegation",
    domain: "ai",
    nowIso: FROZEN_NOW,
    limit: 8,
    sources: [
      {
        source: "github",
        domains: ["ai"],
        artifacts: [
          makeArt({
            id: "github:org/model-context-protocol-delegation",
            kind: "repo",
            source: "github",
            title: "Model Context Protocol Agent Delegation Harness",
            url: "https://github.com/org/model-context-protocol-delegation",
            summary: "Open-source benchmark for Model Context Protocol sub-agent delegation.",
            updatedAt: "2026-12-10T00:00:00Z",
            metrics: { stars: 820 },
            canonicalKeys: ["github:org/model-context-protocol-delegation"],
            sourceRank: 0,
          }),
          makeArt({
            id: "github:org/mcp-delegation-eval",
            kind: "repo",
            source: "github",
            title: "MCP Delegation Eval Suite",
            url: "https://github.com/org/mcp-delegation-eval",
            summary: "Evaluates MCP multi-agent delegation latency and tool routing.",
            updatedAt: "2026-12-12T00:00:00Z",
            metrics: { stars: 640 },
            canonicalKeys: ["github:org/mcp-delegation-eval"],
            sourceRank: 1,
          }),
          makeArt({
            id: "github:noise/unrelated-cooking-recipes",
            kind: "repo",
            source: "github",
            title: "Unrelated Cooking Recipes",
            url: "https://github.com/noise/unrelated-cooking-recipes",
            summary: "A collection of pasta recipes.",
            updatedAt: "2026-12-20T00:00:00Z",
            metrics: { stars: 50000 },
            canonicalKeys: ["github:noise/unrelated-cooking-recipes"],
            sourceRank: 2,
          }),
        ],
      },
    ],
    requiredGroups: [
      ["github:org/model-context-protocol-delegation"],
      ["github:org/mcp-delegation-eval"],
    ],
    forbiddenPresent: ["github:noise/unrelated-cooking-recipes"],
  },
  {
    id: "partial-source-outage",
    description: "Unhandled adapter crash and warnings do not abort search or drop surviving primary hits",
    query: "speculative decoding EAGLE Medusa",
    domain: "ai",
    nowIso: FROZEN_NOW,
    limit: 8,
    sources: [
      {
        source: "openalex",
        domains: ["ai"],
        throwError: "TypeError: Cannot read properties of null (reading 'toLocaleString')",
      },
      {
        source: "openreview",
        domains: ["ai"],
        warning: "OpenReview rate limited (429)",
        artifacts: [],
      },
      {
        source: "github",
        domains: ["ai"],
        artifacts: [
          makeArt({
            id: "github:safeai-lab/eagle",
            kind: "repo",
            source: "github",
            title: "SafeAILab/EAGLE",
            url: "https://github.com/SafeAILab/EAGLE",
            summary: "Official implementation of EAGLE-1/2/3 speculative decoding for LLM acceleration",
            updatedAt: "2026-12-15T00:00:00Z",
            metrics: { stars: 4800 },
            canonicalKeys: ["github:safeai-lab/eagle"],
            sourceRank: 0,
          }),
        ],
      },
      {
        source: "arxiv",
        domains: ["ai"],
        artifacts: [
          makeArt({
            id: "arxiv:2503.01840",
            kind: "paper",
            source: "arxiv",
            title: "EAGLE-3: Scaling up Inference Acceleration of Large Language Models via Training-Time Test",
            url: "https://arxiv.org/abs/2503.01840",
            summary: "Speculative decoding with direct feature fusion achieving 3x–6x speedups over Medusa.",
            publishedAt: "2025-03-03T00:00:00Z",
            metrics: { citations: 140 },
            canonicalKeys: ["arxiv:2503.01840"],
            sourceRank: 0,
          }),
        ],
      },
    ],
    requiredGroups: [["github:safeai-lab/eagle"], ["arxiv:2503.01840"]],
    minWarnings: 2,
  },
  {
    id: "recency-window-enforcement",
    description: "Engine recency post-filter strips stale 2021-2023 items under --recency month",
    query: "AI agent harness self-improvement",
    domain: "ai",
    recency: "month",
    nowIso: FROZEN_NOW,
    limit: 8,
    sources: [
      {
        source: "github",
        domains: ["ai"],
        artifacts: [
          makeArt({
            id: "github:agentexams/rsibench",
            kind: "repo",
            source: "github",
            title: "agentexams/rsibench",
            url: "https://github.com/agentexams/rsibench",
            summary: "Held-out benchmark for AI agent harness self-improvement",
            publishedAt: "2026-12-18T00:00:00Z",
            updatedAt: "2026-12-26T00:00:00Z",
            metrics: { stars: 420 },
            canonicalKeys: ["github:agentexams/rsibench"],
            sourceRank: 0,
          }),
        ],
      },
      {
        source: "packages",
        domains: ["ai", "general"],
        artifacts: [
          makeArt({
            id: "npm:ancient-agent-harness",
            kind: "package",
            source: "packages",
            title: "npm: ancient-agent-harness (0.1.0)",
            url: "https://www.npmjs.com/package/ancient-agent-harness",
            summary: "Old AI agent harness self-improvement experiment from 2021",
            publishedAt: "2021-05-01T00:00:00Z",
            updatedAt: "2021-06-01T00:00:00Z",
            metrics: { downloads: 100000 },
            canonicalKeys: ["npm:ancient-agent-harness"],
            sourceRank: 0,
          }),
        ],
      },
    ],
    requiredGroups: [["github:agentexams/rsibench"]],
    forbiddenPresent: ["npm:ancient-agent-harness"],
  },
  {
    id: "kind-diverse-brief-promotion",
    description: "brief({ inspectTop: 3 }) promotes a relevant flagship repo when top 3 are all papers",
    query: "automated theorem proving Lean 4",
    domain: "math",
    nowIso: FROZEN_NOW,
    limit: 8,
    sources: [
      {
        source: "arxiv",
        domains: ["math"],
        artifacts: [1, 2, 3, 4].map((i) =>
          makeArt({
            id: `arxiv:2612.0000${i}`,
            kind: "paper",
            source: "arxiv",
            title: `Automated Theorem Proving in Lean 4 Study ${i}`,
            url: `https://arxiv.org/abs/2612.0000${i}`,
            summary: "Neural automated theorem proving benchmark and RL policy for Lean 4 formalization.",
            publishedAt: `2026-12-2${i}T00:00:00Z`,
            metrics: { citations: 20 * (5 - i) },
            canonicalKeys: [`arxiv:2612.0000${i}`],
            sourceRank: i - 1,
          }),
        ),
      },
      {
        source: "github",
        domains: ["math"],
        artifacts: [
          makeArt({
            id: "github:lean-dojo/leandojo",
            kind: "repo",
            source: "github",
            title: "lean-dojo/LeanDojo",
            url: "https://github.com/lean-dojo/LeanDojo",
            summary: "Automated theorem proving and Lean 4 formalization toolkit with ReProver",
            updatedAt: "2026-08-01T00:00:00Z",
            metrics: { stars: 1450 },
            canonicalKeys: ["github:lean-dojo/leandojo"],
            sourceRank: 4,
          }),
        ],
      },
    ],
    requiredGroups: [["arxiv:2612.00001"], ["github:lean-dojo/leandojo"]],
    expectedBriefInspectKinds: ["paper", "repo"],
  },
  {
    id: "non-cs-science-datasets",
    description: "Non-CS science query surfaces Europe PMC paper, Zenodo dataset, and GitHub benchmark",
    query: "single-cell transcriptomics benchmark datasets",
    domain: "science",
    nowIso: FROZEN_NOW,
    limit: 8,
    sources: [
      {
        source: "europepmc",
        domains: ["science"],
        artifacts: [
          makeArt({
            id: "doi:10.1038/s41592-025-0001",
            kind: "paper",
            source: "europepmc",
            title: "OpenProblems: Benchmarking Single-Cell Transcriptomics Methods",
            url: "https://doi.org/10.1038/s41592-025-0001",
            summary: "Comprehensive benchmark datasets and metrics for single-cell transcriptomics.",
            publishedAt: "2025-09-01T00:00:00Z",
            metrics: { citations: 190 },
            canonicalKeys: ["doi:10.1038/s41592-025-0001"],
            sourceRank: 0,
          }),
        ],
      },
      {
        source: "datasets",
        domains: ["science"],
        artifacts: [
          makeArt({
            id: "zenodo:12345678",
            kind: "dataset",
            source: "datasets",
            title: "Zenodo: Curated Single-Cell Transcriptomics Benchmark Datasets v2",
            url: "https://zenodo.org/records/12345678",
            summary: "Downloadable H5AD benchmark datasets for single-cell transcriptomics evaluation.",
            publishedAt: "2026-04-15T00:00:00Z",
            metrics: { downloads: 4200 },
            canonicalKeys: ["zenodo:12345678"],
            sourceRank: 0,
          }),
        ],
      },
      {
        source: "github",
        domains: ["science"],
        artifacts: [
          makeArt({
            id: "github:scverse/scib-metrics",
            kind: "repo",
            source: "github",
            title: "scverse/scib-metrics",
            url: "https://github.com/scverse/scib-metrics",
            summary: "Fast JAX-accelerated benchmark metrics for single-cell transcriptomics datasets.",
            updatedAt: "2026-12-10T00:00:00Z",
            metrics: { stars: 980 },
            canonicalKeys: ["github:scverse/scib-metrics"],
            sourceRank: 0,
          }),
        ],
      },
    ],
    requiredGroups: [
      ["doi:10.1038/s41592-025-0001"],
      ["zenodo:12345678"],
      ["github:scverse/scib-metrics"],
    ],
    expectedBriefInspectKinds: ["paper", "dataset", "repo"],
  },
];

function clusterMatchesAny(cluster: ClusteredResult, keys: string[]): boolean {
  const clusterKeys = new Set<string>([
    cluster.primary.id,
    ...cluster.canonicalKeys,
    ...cluster.corroborations.map((c) => c.id),
  ]);
  return keys.some((k) => clusterKeys.has(k));
}

function makeStubAdapter(payload: FixtureSourcePayload): SourceAdapter {
  const domains = payload.domains ?? ["ai", "science", "math", "software", "general"];
  return {
    id: payload.source,
    name: payload.source,
    description: `Offline fixture adapter for ${payload.source}`,
    domains,
    async getStatus() {
      return {
        id: payload.source,
        name: payload.source,
        available: true,
        configured: true,
        domains,
      };
    },
    async search(q: SearchQuery) {
      if (payload.throwError) {
        throw new Error(payload.throwError);
      }
      const sliced = (payload.artifacts ?? []).slice(0, Math.max(1, q.limit));
      return {
        source: payload.source,
        artifacts: sliced,
        durationMs: 1,
        ...(payload.warning ? { warning: payload.warning } : {}),
      };
    },
  };
}

export async function runRetrievalFixture(
  fixture: RetrievalFixture,
): Promise<RetrievalFixtureReport> {
  const adapters = fixture.sources.map(makeStubAdapter);
  const engine = new ResearchEngine(new SourceRegistry(adapters));

  // Stub inspect() so brief() never touches live network
  engine.inspect = async (target: string): Promise<InspectionResult> => ({
    target,
    kind: target.startsWith("github:")
      ? "repo"
      : target.startsWith("arxiv:") || target.startsWith("doi:")
        ? "paper"
        : target.startsWith("zenodo:")
          ? "dataset"
          : "webpage",
    source: "github",
    title: `Mock inspection for ${target}`,
    url: target.startsWith("http") ? target : `https://example.invalid/${encodeURIComponent(target)}`,
    links: [],
    canonicalKeys: [target],
    sections: [{ heading: "Overview", content: `Mock inspection content for ${target}` }],
  });

  // Freeze Date.now() for deterministic recency windows & scoring
  const realNow = Date.now;
  Date.now = () => Date.parse(fixture.nowIso);
  let searchOut;
  let briefOut;
  try {
    searchOut = await engine.search({
      query: fixture.query,
      domain: fixture.domain,
      sources: fixture.sources.map((s) => s.source),
      includeSaved: false,
      recency: fixture.recency ?? "any",
      sort: fixture.sort ?? "relevance",
      limit: fixture.limit ?? 10,
    });
    briefOut = await engine.brief({
      query: fixture.query,
      domain: fixture.domain,
      sources: fixture.sources.map((s) => s.source),
      includeSaved: false,
      recency: fixture.recency ?? "any",
      sort: fixture.sort ?? "relevance",
      limit: fixture.limit ?? 10,
      inspectTop: 3,
    });
  } finally {
    Date.now = realNow;
  }

  const clusters = searchOut.clusters;
  const top5 = clusters.slice(0, 5);
  const top10 = clusters.slice(0, 10);

  let foundIn5 = 0;
  let foundIn10 = 0;
  let rrSum = 0;

  for (const group of fixture.requiredGroups) {
    const idx = clusters.findIndex((c) => clusterMatchesAny(c, group));
    if (idx !== -1 && idx < 5) foundIn5 += 1;
    if (idx !== -1 && idx < 10) foundIn10 += 1;
    if (idx !== -1) rrSum += 1 / (idx + 1);
  }

  const groupCount = Math.max(1, fixture.requiredGroups.length);
  const recallAt5 = foundIn5 / groupCount;
  const recallAt10 = foundIn10 / groupCount;
  const mrr = rrSum / groupCount;
  const entityCoverage = foundIn10 / groupCount;

  // Duplicate rate: fraction of clusters sharing a clusterable canonical key with an earlier cluster
  const seenCanon = new Set<string>();
  let duplicateClusters = 0;
  for (const c of clusters) {
    const clusterable = c.canonicalKeys.filter(
      (k) => k.startsWith("arxiv:") || k.startsWith("github:") || k.startsWith("doi:"),
    );
    if (clusterable.some((k) => seenCanon.has(k))) {
      duplicateClusters += 1;
    }
    for (const k of clusterable) seenCanon.add(k);
  }
  const duplicateRate = clusters.length > 0 ? duplicateClusters / clusters.length : 0;

  const socialInTop5 = top5.filter(
    (c) => c.primary.kind === "post" && c.primary.source !== "x",
  ).length;
  const briefInspectKinds = briefOut.deepDives.map((d) => d.cluster.primary.kind);
  const warnings = searchOut.sourceStats.filter((s) => s.warning).length;

  const failures: string[] = [];
  const minR5 = fixture.minRecallAt5 ?? 1.0;
  const minMrr = fixture.minMrr ?? 0.35;
  if (recallAt5 < minR5) {
    failures.push(`Recall@5 ${recallAt5.toFixed(2)} < ${minR5}`);
  }
  if (mrr < minMrr) {
    failures.push(`MRR ${mrr.toFixed(2)} < ${minMrr}`);
  }
  if (duplicateRate > 0) {
    failures.push(`Duplicate rate ${duplicateRate.toFixed(2)} > 0`);
  }
  if (fixture.maxSocialInTop5 !== undefined && socialInTop5 > fixture.maxSocialInTop5) {
    failures.push(`Social posts in top 5 (${socialInTop5}) > ${fixture.maxSocialInTop5}`);
  }
  for (const [a, b] of fixture.forbiddenMerges ?? []) {
    const merged = clusters.some((c) => clusterMatchesAny(c, [a]) && clusterMatchesAny(c, [b]));
    if (merged) {
      failures.push(`Forbidden merge occurred between ${a} and ${b}`);
    }
  }
  for (const forbidden of fixture.forbiddenPresent ?? []) {
    if (clusters.some((c) => clusterMatchesAny(c, [forbidden]))) {
      failures.push(`Forbidden artifact present in results: ${forbidden}`);
    }
  }
  if (fixture.minTopClusterSources !== undefined) {
    const topSources = clusters[0]?.sources.length ?? 0;
    if (topSources < fixture.minTopClusterSources) {
      failures.push(`Top cluster sources (${topSources}) < ${fixture.minTopClusterSources}`);
    }
  }
  if (fixture.minWarnings !== undefined && warnings < fixture.minWarnings) {
    failures.push(`Warnings (${warnings}) < ${fixture.minWarnings}`);
  }
  for (const reqKind of fixture.expectedBriefInspectKinds ?? []) {
    if (!briefInspectKinds.includes(reqKind)) {
      failures.push(`Expected brief inspect kind "${reqKind}", got [${briefInspectKinds.join(", ")}]`);
    }
  }
  for (const badKind of fixture.forbiddenBriefInspectKinds ?? []) {
    if (briefInspectKinds.includes(badKind)) {
      failures.push(`Forbidden brief inspect kind "${badKind}" appeared in [${briefInspectKinds.join(", ")}]`);
    }
  }

  return {
    id: fixture.id,
    recallAt5: Math.round(recallAt5 * 100) / 100,
    recallAt10: Math.round(recallAt10 * 100) / 100,
    mrr: Math.round(mrr * 100) / 100,
    entityCoverage: Math.round(entityCoverage * 100) / 100,
    duplicateRate: Math.round(duplicateRate * 100) / 100,
    socialInTop5,
    briefInspectKinds,
    warnings,
    failures,
    passed: failures.length === 0,
  };
}

import type { AdapterStatus, DomainCategory, QueryIntent, SourceAdapter, SourceId } from "../types.js";
import { ArxivAdapter } from "./arxiv.js";
import { BenchmarksAdapter } from "./benchmarks.js";
import { BlogsAdapter } from "./blogs.js";
import { BlueskyAdapter } from "./bluesky.js";
import { DatasetsAdapter } from "./datasets.js";
import { DocsAdapter } from "./docs.js";
import { EuropePmcAdapter } from "./europepmc.js";
import { ExaAdapter } from "./exa.js";
import { GitHubIssuesAdapter } from "./github-issues.js";
import { GitHubReleasesAdapter } from "./github-releases.js";
import { GitHubAdapter } from "./github.js";
import { HackerNewsAdapter } from "./hackernews.js";
import { HuggingFaceAdapter } from "./huggingface.js";
import { LessWrongAdapter } from "./lesswrong.js";
import { LobstersAdapter } from "./lobsters.js";
import { OpenAlexAdapter } from "./openalex.js";
import { OpenReviewAdapter } from "./openreview.js";
import { PackagesAdapter } from "./packages.js";
import { RedditAdapter } from "./reddit.js";
import { SemanticScholarAdapter } from "./semanticscholar.js";
import { StackExchangeAdapter } from "./stackexchange.js";
import { XAdapter } from "./x.js";
import { YouTubeAdapter } from "./youtube.js";

const DOMAIN_DEFAULT_SOURCES: Record<Exclude<DomainCategory, "auto">, SourceId[]> = {
  ai: [
    "github",
    "huggingface",
    "arxiv",
    "openreview",
    "openalex",
    "blogs",
    "docs",
    "benchmarks",
    "lesswrong",
    "datasets",
    "youtube",
    "hackernews",
    "reddit",
    "bluesky",
    "x",
    "exa",
    "semanticscholar",
  ],
  science: [
    "openalex",
    "arxiv",
    "europepmc",
    "datasets",
    "blogs",
    "github",
    "stackexchange",
    "huggingface",
    "youtube",
    "reddit",
    "bluesky",
    "hackernews",
    "x",
    "exa",
    "semanticscholar",
  ],
  math: [
    "arxiv",
    "openalex",
    "stackexchange",
    "openreview",
    "github",
    "lobsters",
    "bluesky",
    "hackernews",
    "x",
    "exa",
    "semanticscholar",
  ],
  software: [
    "github",
    "packages",
    "docs",
    "blogs",
    "hackernews",
    "lobsters",
    "arxiv",
    "youtube",
    "reddit",
    "stackexchange",
    "bluesky",
    "x",
    "exa",
  ],
  general: [
    "github",
    "huggingface",
    "arxiv",
    "openreview",
    "openalex",
    "blogs",
    "docs",
    "datasets",
    "lesswrong",
    "youtube",
    "hackernews",
    "lobsters",
    "reddit",
    "bluesky",
    "packages",
    "x",
    "exa",
    "semanticscholar",
  ],
};

const AI_HINTS =
  /\b(llm|llms|agent|agents|agentic|orchestrat|eval|evals|benchmark|leaderboard|swe-?bench|livebench|rlhf|grpo|dpo|ppo|lora|qlora|fine-?tun|post-?train|pre-?train|transformer|diffusion|embedding|embeddings|rerank|reranker|rag|mcp|vlm|multimodal|tokeniz|quantiz|reasoning|model weights|open-?weights|hugging\s?face|pytorch|vllm|sglang|triton|cuda|kv\s?cache|speculative decoding|distillation|interpretability|alignment|steerable|pluralistic|personaliz|sycophanc|iclr|neurips|icml|acl|emnlp)\b/i;
const MATH_HINTS =
  /\b(theorem|proof|lemma|conjecture|cohomology|topology|manifold|algebraic|number theory|combinatorics|lean4|lean\s*4|formalization|stochastic|differential equation|pde|category theory|sheaf|homotopy|riemann|eigenvalue|convex optimization|graph theory)\b/i;
const SCIENCE_HINTS =
  /\b(protein|genomic|crispr|quantum|physics|chemistry|molecular|biology|neuroscience|climate|astronomy|material science|biomedical|clinical|experiment|pubmed|biorxiv|medrxiv|cell|rna|dna|folding|spectroscopy|catalyst)\b/i;
const SOFTWARE_HINTS =
  /\b(cli|sdk|library|framework|database|compiler|runtime|typescript|rust|python|go|golang|react|svelte|docker|kubernetes|postgres|postgresql|sqlite|duckdb|libsql|vector\s?db|wasm|webassembly|browser|plugin|mcp server|parser|bundler|webserver|crate|npm|pypi|changelog|release|migration|breaking change|bug|issue|regression)\b/i;

const RELEASE_BUG_INTENT_HINTS =
  /\b(release|releases|changelog|breaking change|breaking changes|migration|migrate|deprecated|deprecation|bug|error|crash|regression|workaround|fixed in|issue|issues|version|upgrade|v\d+\.\d+|compatibility|timeout|memory leak)\b/i;
const BENCHMARK_EVAL_INTENT_HINTS =
  /\b(benchmark|benchmarks|leaderboard|eval|evals|evaluation|dataset|datasets|sota|state of the art|harness|metrics|scoring|accuracy|compare|comparison|vs\.?|versus)\b/i;
const COMMUNITY_INTENT_HINTS =
  /\b(consensus|opinions?|discussion|discussions|practitioner|practitioners|builders?|community|reddit|hacker\s?news|hn|twitter|worth it|in production|real-?world|gotchas|pitfalls|experience with|people saying|who is working on)\b/i;
const PAPER_DEEP_INTENT_HINTS =
  /\b(paper|papers|arxiv|preprint|citation|citations|theorem|proof|lemma|study|studies|literature|survey|ablation|methodology|peer review|openreview)\b/i;

export function inferDomain(query: string): Exclude<DomainCategory, "auto"> {
  if (AI_HINTS.test(query)) return "ai";
  if (MATH_HINTS.test(query)) return "math";
  if (SCIENCE_HINTS.test(query)) return "science";
  if (SOFTWARE_HINTS.test(query)) return "software";
  return "general";
}

export function inferIntent(query: string): Exclude<QueryIntent, "auto"> {
  if (RELEASE_BUG_INTENT_HINTS.test(query)) return "release_bug";
  if (COMMUNITY_INTENT_HINTS.test(query)) return "community_consensus";
  if (BENCHMARK_EVAL_INTENT_HINTS.test(query)) return "benchmark_eval";
  if (PAPER_DEEP_INTENT_HINTS.test(query)) return "paper_deep";
  return "exploratory";
}

const INTENT_SOURCE_SETS: Record<Exclude<QueryIntent, "auto" | "exploratory">, SourceId[]> = {
  release_bug: [
    "github",
    "github_releases",
    "github_issues",
    "docs",
    "packages",
    "blogs",
    "hackernews",
    "lobsters",
    "reddit",
    "stackexchange",
    "bluesky",
    "x",
    "exa",
  ],
  benchmark_eval: [
    "benchmarks",
    "huggingface",
    "datasets",
    "github",
    "arxiv",
    "openreview",
    "openalex",
    "blogs",
    "hackernews",
    "bluesky",
    "x",
    "exa",
    "semanticscholar",
  ],
  community_consensus: [
    "hackernews",
    "lobsters",
    "bluesky",
    "reddit",
    "lesswrong",
    "blogs",
    "youtube",
    "github",
    "x",
    "exa",
  ],
  paper_deep: [
    "arxiv",
    "huggingface",
    "openreview",
    "openalex",
    "semanticscholar",
    "europepmc",
    "datasets",
    "github",
    "blogs",
    "exa",
  ],
};

export class SourceRegistry {
  private readonly adapters: Map<SourceId, SourceAdapter>;

  constructor(customAdapters?: SourceAdapter[]) {
    const list: SourceAdapter[] = customAdapters ?? [
      new GitHubAdapter(),
      new GitHubIssuesAdapter(),
      new GitHubReleasesAdapter(),
      new HuggingFaceAdapter(),
      new ArxivAdapter(),
      new OpenReviewAdapter(),
      new OpenAlexAdapter(),
      new EuropePmcAdapter(),
      new SemanticScholarAdapter(),
      new LessWrongAdapter(),
      new DatasetsAdapter(),
      new BenchmarksAdapter(),
      new StackExchangeAdapter(),
      new BlogsAdapter(),
      new DocsAdapter(),
      new HackerNewsAdapter(),
      new LobstersAdapter(),
      new BlueskyAdapter(),
      new PackagesAdapter(),
      new YouTubeAdapter(),
      new RedditAdapter(),
      new XAdapter(),
      new ExaAdapter(),
    ];
    this.adapters = new Map(list.map((a) => [a.id, a]));
  }

  get(id: SourceId): SourceAdapter | undefined {
    return this.adapters.get(id);
  }

  all(): SourceAdapter[] {
    return [...this.adapters.values()];
  }

  async getAllStatuses(): Promise<AdapterStatus[]> {
    return Promise.all(this.all().map((a) => a.getStatus()));
  }

  async selectAdapters(options: {
    query: string;
    domain: DomainCategory;
    intent?: QueryIntent;
    explicitSources?: SourceId[];
    includeX?: boolean;
  }): Promise<{
    resolvedDomain: Exclude<DomainCategory, "auto">;
    resolvedIntent: Exclude<QueryIntent, "auto">;
    selected: SourceAdapter[];
    skippedUnconfigured: SourceId[];
  }> {
    const resolvedDomain =
      options.domain === "auto" ? inferDomain(options.query) : options.domain;
    const resolvedIntent =
      !options.intent || options.intent === "auto"
        ? inferIntent(options.query)
        : options.intent;

    if (options.explicitSources && options.explicitSources.length > 0) {
      const ids = options.includeX
        ? [...new Set<SourceId>([...options.explicitSources, "x"])]
        : options.explicitSources;
      const selected = ids
        .map((id) => this.adapters.get(id))
        .filter((a): a is SourceAdapter => Boolean(a));
      return { resolvedDomain, resolvedIntent, selected, skippedUnconfigured: [] };
    }

    const domainIds = DOMAIN_DEFAULT_SOURCES[resolvedDomain] ?? DOMAIN_DEFAULT_SOURCES.general;
    let candidateIds: SourceId[] = domainIds;

    if (resolvedIntent !== "exploratory") {
      const intentIds = INTENT_SOURCE_SETS[resolvedIntent];
      const domainSet = new Set<SourceId>(domainIds);
      // Keep intent-focused sources that fit the domain, plus always keep signature intent sources
      // (like github_issues for release_bug or datasets/huggingface for benchmark_eval).
      const mandatoryForIntent = new Set<SourceId>(
        resolvedIntent === "release_bug"
          ? ["github", "github_releases", "github_issues", "docs", "packages", "blogs", "hackernews", "lobsters"]
          : resolvedIntent === "benchmark_eval"
            ? ["benchmarks", "huggingface", "datasets", "github", "arxiv"]
            : resolvedIntent === "community_consensus"
              ? ["hackernews", "lobsters", "bluesky", "blogs", "github"]
              : ["arxiv", "openalex", "openreview", "semanticscholar"],
      );
      candidateIds = intentIds.filter(
        (id) => domainSet.has(id) || mandatoryForIntent.has(id) || resolvedDomain === "general",
      );
    }

    const candidateAdapters = candidateIds
      .map((id) => this.adapters.get(id))
      .filter((a): a is SourceAdapter => Boolean(a));
    const statuses = await Promise.all(candidateAdapters.map((a) => a.getStatus()));

    const selected: SourceAdapter[] = [];
    const skippedUnconfigured: SourceId[] = [];

    for (let i = 0; i < candidateAdapters.length; i++) {
      const adapter = candidateAdapters[i]!;
      const status = statuses[i]!;
      const forceIncludeX = adapter.id === "x" && options.includeX && status.available;
      if (
        forceIncludeX ||
        (status.available &&
          (status.configured || adapter.id === "github" || adapter.id === "github_issues"))
      ) {
        selected.push(adapter);
      } else {
        skippedUnconfigured.push(adapter.id);
      }
    }

    return { resolvedDomain, resolvedIntent, selected, skippedUnconfigured };
  }
}

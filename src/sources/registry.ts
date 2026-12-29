import type { AdapterStatus, DomainCategory, SourceAdapter, SourceId } from "../types.js";
import { ArxivAdapter } from "./arxiv.js";
import { BlogsAdapter } from "./blogs.js";
import { BlueskyAdapter } from "./bluesky.js";
import { DatasetsAdapter } from "./datasets.js";
import { EuropePmcAdapter } from "./europepmc.js";
import { ExaAdapter } from "./exa.js";
import { GitHubIssuesAdapter } from "./github-issues.js";
import { GitHubAdapter } from "./github.js";
import { HackerNewsAdapter } from "./hackernews.js";
import { HuggingFaceAdapter } from "./huggingface.js";
import { LessWrongAdapter } from "./lesswrong.js";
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
    "bluesky",
    "hackernews",
    "x",
    "exa",
    "semanticscholar",
  ],
  software: [
    "github",
    "packages",
    "arxiv",
    "blogs",
    "hackernews",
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
    "datasets",
    "lesswrong",
    "youtube",
    "hackernews",
    "reddit",
    "bluesky",
    "packages",
    "x",
    "exa",
    "semanticscholar",
  ],
};

const AI_HINTS =
  /\b(llm|agent|agents|orchestrat|eval|evals|benchmark|rlhf|grpo|dpo|lora|fine-?tun|post-?train|transformer|diffusion|embedding|rag|mcp|vlm|multimodal|tokeniz|quantiz|reasoning|model weights|open-?weights|hugging\s?face|pytorch|vllm|interpretability|alignment|iclr|neurips|icml)\b/i;
const MATH_HINTS =
  /\b(theorem|proof|lemma|cohomology|topology|manifold|algebraic|number theory|combinatorics|lean4|formalization|stochastic|differential equation|pde|category theory|sheaf|homotopy|riemann)\b/i;
const SCIENCE_HINTS =
  /\b(protein|genomic|crispr|quantum|physics|chemistry|molecular|biology|neuroscience|climate|astronomy|material science|biomedical|clinical|experiment|pubmed|biorxiv|medrxiv|cell|rna|dna)\b/i;
const SOFTWARE_HINTS =
  /\b(cli|sdk|library|framework|database|compiler|runtime|typescript|rust|python|go|react|svelte|docker|kubernetes|postgres|sqlite|browser|plugin|mcp server|parser|bundler|webserver|crate|npm)\b/i;

export function inferDomain(query: string): Exclude<DomainCategory, "auto"> {
  if (AI_HINTS.test(query)) return "ai";
  if (MATH_HINTS.test(query)) return "math";
  if (SCIENCE_HINTS.test(query)) return "science";
  if (SOFTWARE_HINTS.test(query)) return "software";
  return "general";
}

export class SourceRegistry {
  private readonly adapters: Map<SourceId, SourceAdapter>;

  constructor(customAdapters?: SourceAdapter[]) {
    const list: SourceAdapter[] = customAdapters ?? [
      new GitHubAdapter(),
      new GitHubIssuesAdapter(),
      new HuggingFaceAdapter(),
      new ArxivAdapter(),
      new OpenReviewAdapter(),
      new OpenAlexAdapter(),
      new EuropePmcAdapter(),
      new SemanticScholarAdapter(),
      new LessWrongAdapter(),
      new DatasetsAdapter(),
      new StackExchangeAdapter(),
      new BlogsAdapter(),
      new HackerNewsAdapter(),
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
    explicitSources?: SourceId[];
    includeX?: boolean;
  }): Promise<{
    resolvedDomain: Exclude<DomainCategory, "auto">;
    selected: SourceAdapter[];
    skippedUnconfigured: SourceId[];
  }> {
    const resolvedDomain =
      options.domain === "auto" ? inferDomain(options.query) : options.domain;

    if (options.explicitSources && options.explicitSources.length > 0) {
      const ids = options.includeX
        ? [...new Set<SourceId>([...options.explicitSources, "x"])]
        : options.explicitSources;
      const selected = ids
        .map((id) => this.adapters.get(id))
        .filter((a): a is SourceAdapter => Boolean(a));
      return { resolvedDomain, selected, skippedUnconfigured: [] };
    }

    const candidateIds = DOMAIN_DEFAULT_SOURCES[resolvedDomain] ?? DOMAIN_DEFAULT_SOURCES.general;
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
      if (forceIncludeX || (status.available && (status.configured || adapter.id === "github"))) {
        selected.push(adapter);
      } else {
        skippedUnconfigured.push(adapter.id);
      }
    }

    return { resolvedDomain, selected, skippedUnconfigured };
  }
}

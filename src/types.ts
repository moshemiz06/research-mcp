export type SourceId =
  | "github"
  | "github_issues"
  | "github_releases"
  | "huggingface"
  | "arxiv"
  | "openalex"
  | "openreview"
  | "semanticscholar"
  | "europepmc"
  | "lesswrong"
  | "datasets"
  | "benchmarks"
  | "stackexchange"
  | "blogs"
  | "docs"
  | "hackernews"
  | "lobsters"
  | "bluesky"
  | "packages"
  | "youtube"
  | "reddit"
  | "x"
  | "exa";

export type DomainCategory = "auto" | "ai" | "science" | "math" | "software" | "general";

export type QueryIntent =
  | "auto"
  | "exploratory"
  | "release_bug"
  | "benchmark_eval"
  | "paper_deep"
  | "community_consensus";

export type ArtifactKind =
  | "paper"
  | "repo"
  | "model"
  | "dataset"
  | "space"
  | "discussion"
  | "video"
  | "post"
  | "package"
  | "webpage";

export type RecencyWindow = "day" | "week" | "month" | "year" | "any";
export type SortMode = "relevance" | "recent" | "popular";

export interface ArtifactLink {
  type:
    | "github"
    | "arxiv"
    | "huggingface"
    | "openreview"
    | "doi"
    | "homepage"
    | "discussion"
    | "pdf"
    | "other";
  url: string;
  label?: string;
  canonicalKey?: string;
}

export interface ArtifactMetrics {
  stars?: number;
  forks?: number;
  likes?: number;
  upvotes?: number;
  downloads?: number;
  citations?: number;
  points?: number;
  comments?: number;
  reposts?: number;
}

export interface ResearchArtifact {
  id: string;
  kind: ArtifactKind;
  source: SourceId;
  title: string;
  url: string;
  summary: string;
  authors: string[];
  publishedAt?: string;
  updatedAt?: string;
  metrics: ArtifactMetrics;
  tags: string[];
  links: ArtifactLink[];
  canonicalKeys: string[];
  /** Relevance rank returned by the originating source (0 = best). */
  sourceRank?: number;
  meta?: Record<string, unknown>;
}

export interface ClusteredResult {
  primary: ResearchArtifact;
  corroborations: ResearchArtifact[];
  sources: SourceId[];
  canonicalKeys: string[];
  allLinks: ArtifactLink[];
  relevance: number;
  score: number;
  /** Marked true when promoted via a reserved fresh/rising gem slot. */
  isFreshGem?: boolean;
  /** Optional semantic reranker score (0-1) when local reranker is active. */
  rerankScore?: number;
}

export interface KeyPersonSummary {
  name: string;
  count: number;
  sources: SourceId[];
  sampleIds: string[];
}

export interface SearchQuery {
  query: string;
  /** Optional alternate phrasings of the same topic (0-3) for broader recall. */
  altQueries?: string[];
  domain: DomainCategory;
  intent?: QueryIntent;
  recency: RecencyWindow;
  sort: SortMode;
  limit: number;
  /** Hint from Fast Mode (`pulse`) to prefer recent papers/studies without extra API bursts. */
  preferFresh?: boolean;
  /** Optional per-adapter deadline in ms so adapters can cap HTTP timeouts and avoid multi-round-trip stalls. */
  deadlineMs?: number;
  /** Optional provider-specific extras (e.g., github language, arxiv category, x handles). */
  filters?: {
    language?: string;
    arxivCategory?: string;
    xHandles?: string[];
    includeDomains?: string[];
  };
}

export interface SourceSearchResult {
  source: SourceId;
  artifacts: ResearchArtifact[];
  durationMs: number;
  warning?: string;
  backend?: string;
}

export interface AdapterStatus {
  id: SourceId;
  name: string;
  available: boolean;
  configured: boolean;
  backend?: string;
  reason?: string;
  setupHint?: string;
  domains: Exclude<DomainCategory, "auto">[];
}

export interface SourceAdapter {
  readonly id: SourceId;
  readonly name: string;
  readonly description: string;
  readonly domains: Exclude<DomainCategory, "auto">[];
  getStatus(): Promise<AdapterStatus>;
  search(query: SearchQuery): Promise<SourceSearchResult>;
}

export interface InspectionResult {
  target: string;
  kind: ArtifactKind;
  source: SourceId | "web";
  title: string;
  url: string;
  summary?: string;
  authors?: string[];
  publishedAt?: string;
  updatedAt?: string;
  metrics?: ArtifactMetrics;
  tags?: string[];
  links: ArtifactLink[];
  canonicalKeys: string[];
  sections: Array<{
    heading: string;
    content: string;
  }>;
  meta?: Record<string, unknown>;
}

import type {
  ArtifactKind,
  ClusteredResult,
  ResearchArtifact,
  SortMode,
  SourceId,
} from "../types.js";
import { dedupeLinks } from "../utils/identifiers.js";

const KIND_PRIORITY: Record<ArtifactKind, number> = {
  paper: 100,
  repo: 95,
  model: 90,
  dataset: 85,
  space: 80,
  package: 75,
  webpage: 60,
  discussion: 45,
  post: 40,
};

const SOURCE_RICHNESS: Record<SourceId, number> = {
  huggingface: 12,
  github: 11,
  openreview: 11,
  arxiv: 10,
  openalex: 9,
  europepmc: 9,
  semanticscholar: 9,
  datasets: 9,
  lesswrong: 8,
  packages: 8,
  stackexchange: 7,
  github_issues: 7,
  exa: 7,
  hackernews: 6,
  x: 5,
  bluesky: 5,
};

function isClusterableKey(key: string): boolean {
  if (
    key.startsWith("arxiv:") ||
    key.startsWith("github:") ||
    key.startsWith("doi:") ||
    key.startsWith("hf:")
  ) {
    return true;
  }
  if (key.startsWith("url:")) {
    // Avoid clustering on generic root domains like url:github.com/
    const path = key.slice(4);
    const slashIdx = path.indexOf("/");
    return slashIdx !== -1 && path.length - slashIdx > 2;
  }
  return false;
}

class UnionFind {
  private readonly parent: number[];

  constructor(size: number) {
    this.parent = Array.from({ length: size }, (_, i) => i);
  }

  find(x: number): number {
    let root = x;
    while (this.parent[root] !== root) {
      root = this.parent[root]!;
    }
    let cur = x;
    while (cur !== root) {
      const next = this.parent[cur]!;
      this.parent[cur] = root;
      cur = next;
    }
    return root;
  }

  union(a: number, b: number): void {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra !== rb) this.parent[rb] = ra;
  }
}

function tokenize(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((t) => t.length >= 2),
  );
}

function computeQueryOverlap(query: string, artifact: ResearchArtifact): number {
  const qTokens = tokenize(query);
  if (qTokens.size === 0) return 0.5;

  const titleTokens = tokenize(artifact.title);
  const bodyTokens = tokenize(`${artifact.summary} ${artifact.tags.join(" ")}`);

  let titleHits = 0;
  let bodyHits = 0;
  for (const t of qTokens) {
    if (titleTokens.has(t)) titleHits += 1;
    else if (bodyTokens.has(t)) bodyHits += 1;
  }
  return Math.min(1, (titleHits * 1.0 + bodyHits * 0.55) / qTokens.size);
}

function computeEngagementScore(artifacts: ResearchArtifact[]): number {
  let maxStars = 0;
  let maxCitations = 0;
  let maxUpvotes = 0;
  let maxPoints = 0;
  let maxDownloads = 0;
  let maxLikes = 0;

  for (const a of artifacts) {
    maxStars = Math.max(maxStars, a.metrics.stars ?? 0);
    maxCitations = Math.max(maxCitations, a.metrics.citations ?? 0);
    maxUpvotes = Math.max(maxUpvotes, a.metrics.upvotes ?? 0);
    maxPoints = Math.max(maxPoints, a.metrics.points ?? 0);
    maxDownloads = Math.max(maxDownloads, a.metrics.downloads ?? 0);
    maxLikes = Math.max(maxLikes, a.metrics.likes ?? 0);
  }

  // Soft log scaling so mega-repos don't completely crush fresh niche research
  const score =
    Math.log10(1 + maxStars) * 0.45 +
    Math.log10(1 + maxCitations) * 0.5 +
    Math.log10(1 + maxUpvotes) * 0.65 +
    Math.log10(1 + maxPoints) * 0.45 +
    Math.log10(1 + maxLikes) * 0.35 +
    Math.log10(1 + maxDownloads) * 0.15;

  return Math.min(4.0, score);
}

function computeRecencyScore(artifacts: ResearchArtifact[], nowMs: number): number {
  let newestTs = 0;
  for (const a of artifacts) {
    for (const raw of [a.updatedAt, a.publishedAt]) {
      if (!raw) continue;
      const ts = Date.parse(raw);
      if (!Number.isNaN(ts) && ts <= nowMs + 86_400_000) {
        newestTs = Math.max(newestTs, ts);
      }
    }
  }
  if (newestTs === 0) return 0.25;
  const ageDays = Math.max(0, (nowMs - newestTs) / (24 * 60 * 60 * 1000));
  if (ageDays <= 14) return 1.0;
  if (ageDays <= 60) return 0.85;
  if (ageDays <= 180) return 0.65;
  if (ageDays <= 365) return 0.45;
  if (ageDays <= 730) return 0.25;
  return 0.1;
}

function pickPrimaryArtifact(members: ResearchArtifact[]): ResearchArtifact {
  return [...members].sort((a, b) => {
    const kindDiff = KIND_PRIORITY[b.kind] - KIND_PRIORITY[a.kind];
    if (kindDiff !== 0) return kindDiff;

    const sourceDiff = SOURCE_RICHNESS[b.source] - SOURCE_RICHNESS[a.source];
    if (sourceDiff !== 0) return sourceDiff;

    // Prefer richer summary
    return b.summary.length - a.summary.length;
  })[0]!;
}

function diversityBucket(kind: ArtifactKind): string {
  if (kind === "model" || kind === "dataset" || kind === "space") return "hf_asset";
  if (kind === "discussion" || kind === "post") return "social";
  return kind;
}

/**
 * Light greedy diversity re-ranking so high-signal repos, models/datasets,
 * papers, and community discussions all surface instead of one bucket
 * crowding out the rest.
 */
function diversifyClusters(sorted: ClusteredResult[], limit?: number): ClusteredResult[] {
  const remaining = [...sorted];
  const selected: ClusteredResult[] = [];
  const bucketCounts = new Map<string, number>();
  const targetCount = limit ? Math.min(limit, remaining.length) : remaining.length;

  while (selected.length < targetCount && remaining.length > 0) {
    let bestIdx = 0;
    let bestAdjusted = -Infinity;

    for (let i = 0; i < remaining.length; i++) {
      const candidate = remaining[i]!;
      const bucket = diversityBucket(candidate.primary.kind);
      const count = bucketCounts.get(bucket) ?? 0;
      const adjusted = candidate.score / (1 + count * 0.22);
      if (adjusted > bestAdjusted) {
        bestAdjusted = adjusted;
        bestIdx = i;
      }
    }

    const [picked] = remaining.splice(bestIdx, 1);
    if (!picked) break;
    selected.push(picked);
    const bucket = diversityBucket(picked.primary.kind);
    bucketCounts.set(bucket, (bucketCounts.get(bucket) ?? 0) + 1);
  }

  return selected;
}

export function clusterAndRankArtifacts(
  artifacts: ResearchArtifact[],
  options: {
    query: string;
    sort: SortMode;
    nowMs?: number;
    limit?: number;
  },
): ClusteredResult[] {
  if (artifacts.length === 0) return [];
  const nowMs = options.nowMs ?? Date.now();

  // Step 1: exact dedupe by artifact.id
  const unique: ResearchArtifact[] = [];
  const seenIds = new Set<string>();
  for (const art of artifacts) {
    if (seenIds.has(art.id)) continue;
    seenIds.add(art.id);
    unique.push(art);
  }

  // Step 2: union-find across shared canonical keys
  const uf = new UnionFind(unique.length);
  const keyToFirstIdx = new Map<string, number>();

  for (let i = 0; i < unique.length; i++) {
    const art = unique[i]!;
    for (const key of art.canonicalKeys) {
      if (!isClusterableKey(key)) continue;
      const existing = keyToFirstIdx.get(key);
      if (existing !== undefined) {
        uf.union(existing, i);
      } else {
        keyToFirstIdx.set(key, i);
      }
    }
  }

  const groups = new Map<number, ResearchArtifact[]>();
  for (let i = 0; i < unique.length; i++) {
    const root = uf.find(i);
    const list = groups.get(root);
    if (list) list.push(unique[i]!);
    else groups.set(root, [unique[i]!]);
  }

  // Step 3: assemble & score clusters
  const clusters: ClusteredResult[] = [];
  for (const members of groups.values()) {
    const primary = pickPrimaryArtifact(members);
    const corroborations = members.filter((m) => m.id !== primary.id);
    const sources = [...new Set(members.map((m) => m.source))];
    const canonicalKeys = [...new Set(members.flatMap((m) => m.canonicalKeys))];
    const allLinks = dedupeLinks(members.flatMap((m) => m.links));

    const bestSourceRank = Math.min(...members.map((m) => m.sourceRank ?? 5));
    const rankSignal = 1 / (1 + bestSourceRank * 0.3);
    const overlapSignal = Math.max(...members.map((m) => computeQueryOverlap(options.query, m)));
    const engagementSignal = computeEngagementScore(members);
    const recencySignal = computeRecencyScore(members, nowMs);
    const crossSourceBonus = Math.min(2.2, (sources.length - 1) * 0.95);

    let score: number;
    if (options.sort === "recent") {
      score =
        recencySignal * 3.8 +
        overlapSignal * 2.2 +
        crossSourceBonus * 1.1 +
        rankSignal * 1.0 +
        engagementSignal * 0.35;
    } else if (options.sort === "popular") {
      score =
        engagementSignal * 2.2 +
        crossSourceBonus * 1.5 +
        overlapSignal * 1.8 +
        rankSignal * 0.9 +
        recencySignal * 0.5;
    } else {
      score =
        overlapSignal * 3.0 +
        rankSignal * 2.0 +
        crossSourceBonus * 1.4 +
        engagementSignal * 0.75 +
        recencySignal * 0.7;
    }

    clusters.push({
      primary,
      corroborations,
      sources,
      canonicalKeys,
      allLinks,
      score: Math.round(score * 100) / 100,
    });
  }

  clusters.sort((a, b) => b.score - a.score);
  return diversifyClusters(clusters, options.limit);
}

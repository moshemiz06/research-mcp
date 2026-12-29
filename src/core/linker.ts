import type {
  ArtifactKind,
  ClusteredResult,
  ResearchArtifact,
  SortMode,
  SourceId,
} from "../types.js";
import { dedupeLinks } from "../utils/identifiers.js";
import {
  expandQueryConcepts,
  extractComparisonEntities,
  extractTitleFingerprints,
  tokenizeStemmed,
  type ExtractedEntity,
} from "../utils/query.js";

const KIND_PRIORITY: Record<ArtifactKind, number> = {
  paper: 100,
  repo: 95,
  model: 90,
  dataset: 85,
  space: 80,
  package: 75,
  video: 70,
  webpage: 65,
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
  blogs: 9,
  lesswrong: 8,
  packages: 8,
  stackexchange: 7,
  github_issues: 7,
  youtube: 7,
  reddit: 7,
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
    key.startsWith("hf:") ||
    key.startsWith("openreview:")
  ) {
    return true;
  }
  if (key.startsWith("url:")) {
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

function setOverlapCount(a: Set<string>, b: Set<string>): number {
  let count = 0;
  for (const item of a) {
    if (b.has(item)) count += 1;
  }
  return count;
}

function computeQueryOverlap(
  conceptGroups: Array<Set<string>>,
  artifact: ResearchArtifact,
  comparisonEntities: ExtractedEntity[] = [],
): number {
  if (conceptGroups.length === 0) return 0.7;

  const titleTokens = tokenizeStemmed(artifact.title);
  const bodyTokens = tokenizeStemmed(`${artifact.summary} ${artifact.tags.join(" ")}`);

  // When a query compares >= 2 named tools/projects (e.g., "SQLite libSQL Turso DuckDB"),
  // collapse the competing entity concept groups into a single OR-group so an official
  // repo/paper for one entity isn't penalized for not mentioning all its competitors.
  let effectiveGroups = conceptGroups;
  if (comparisonEntities.length >= 2) {
    const entityTokenSet = new Set<string>();
    for (const ent of comparisonEntities) {
      for (const tok of tokenizeStemmed(ent.raw)) entityTokenSet.add(tok);
      entityTokenSet.add(ent.normalized);
    }
    const mergedEntityGroup = new Set<string>();
    const nonEntityGroups: Array<Set<string>> = [];
    for (const group of conceptGroups) {
      let isEntityGroup = false;
      for (const v of group) {
        if (entityTokenSet.has(v)) {
          isEntityGroup = true;
          break;
        }
      }
      if (isEntityGroup) {
        for (const v of group) mergedEntityGroup.add(v);
      } else {
        nonEntityGroups.push(group);
      }
    }
    if (mergedEntityGroup.size > 0) {
      effectiveGroups = [...nonEntityGroups, mergedEntityGroup];
    }
  }

  let score = 0;
  for (const group of effectiveGroups) {
    let matchedTitle = false;
    let matchedBody = false;
    for (const variant of group) {
      if (titleTokens.has(variant)) {
        matchedTitle = true;
        break;
      }
      if (!matchedBody && bodyTokens.has(variant)) {
        matchedBody = true;
      }
    }
    if (matchedTitle) score += 1.0;
    else if (matchedBody) score += 0.6;
  }

  let overlap = Math.min(1, score / effectiveGroups.length);

  // If a flagship repo/package directly matches an unambiguous technical entity name
  // (e.g. `duckdb/duckdb` for `DuckDB`, `tursodatabase/libsql` for `libSQL`), preserve
  // it above the relevance floor even when its description uses synonym wording.
  if (comparisonEntities.length >= 2 && (artifact.kind === "repo" || artifact.kind === "package")) {
    const repoLeaf = artifact.title.split("/").pop()?.toLowerCase().replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, "") ?? "";
    const exactDistinctiveMatch = comparisonEntities.some(
      (e) => e.distinctive && (repoLeaf === e.normalized || titleTokens.has(e.normalized)),
    );
    if (exactDistinctiveMatch) {
      overlap = Math.max(overlap, 0.52);
    }
  }

  return overlap;
}

function computeSocialAuthorityMultiplier(
  primary: ResearchArtifact,
  sources: SourceId[],
  allLinks: Array<{ type: string }>,
): number {
  if (sources.length >= 2 || primary.kind !== "post" || primary.source === "x") {
    return 1.0;
  }
  const engagement =
    (primary.metrics.likes ?? 0) +
    (primary.metrics.reposts ?? 0) * 2 +
    (primary.metrics.comments ?? 0);
  const hasPrimaryResearchLink = allLinks.some(
    (l) =>
      l.type === "github" ||
      l.type === "arxiv" ||
      l.type === "paper" ||
      l.type === "huggingface" ||
      l.type === "doi",
  );
  if (engagement < 3 && !hasPrimaryResearchLink) return 0.55;
  if (engagement < 5) return 0.78;
  return 0.9;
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

    return b.summary.length - a.summary.length;
  })[0]!;
}

function diversityBucket(kind: ArtifactKind): string {
  if (kind === "model" || kind === "dataset" || kind === "space") return "hf_asset";
  if (kind === "discussion" || kind === "post") return "social";
  return kind;
}

/**
 * Light greedy diversity re-ranking with a relevance gate:
 * only clusters meeting the relevance bar receive diversity relief,
 * preventing weak/tangential items from jumping ahead of strong hits.
 */
function diversifyClusters(
  sorted: ClusteredResult[],
  options: { limit?: number; hasQuery: boolean },
): ClusteredResult[] {
  // Apply relevance floor when a search query is present
  const RELEVANCE_FLOOR = 0.28;
  let pool = sorted;
  if (options.hasQuery) {
    const aboveFloor = sorted.filter(
      (c) => c.relevance >= RELEVANCE_FLOOR || (c.sources.length >= 2 && c.relevance >= 0.18),
    );
    const nonZero = sorted.filter((c) => c.relevance >= 0.15);
    pool = aboveFloor.length > 0 ? aboveFloor : nonZero.length > 0 ? nonZero : sorted;
  }

  const remaining = [...pool];
  const selected: ClusteredResult[] = [];
  const bucketCounts = new Map<string, number>();
  const targetCount = options.limit ? Math.min(options.limit, remaining.length) : remaining.length;

  while (selected.length < targetCount && remaining.length > 0) {
    let bestIdx = 0;
    let bestAdjusted = -Infinity;

    for (let i = 0; i < remaining.length; i++) {
      const candidate = remaining[i]!;
      const bucket = diversityBucket(candidate.primary.kind);
      const count = bucketCounts.get(bucket) ?? 0;

      // Only grant diversity boost when candidate is solidly relevant; decay repeated
      // social posts more sharply so 1-2 top discussions appear without crowding out primary sources.
      const qualityMultiplier =
        !options.hasQuery || candidate.relevance >= 0.42 || candidate.sources.length >= 2
          ? 1.0
          : 0.72;
      const decayStep = bucket === "social" ? 0.5 : bucket === "video" ? 0.65 : 0.2;
      const adjusted = (candidate.score * qualityMultiplier) / (1 + count * decayStep);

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
    preferFresh?: boolean;
  },
): ClusteredResult[] {
  if (artifacts.length === 0) return [];
  const nowMs = options.nowMs ?? Date.now();
  const conceptGroups = expandQueryConcepts(options.query);
  const comparisonEntities = extractComparisonEntities(options.query);
  const hasQuery = conceptGroups.length > 0;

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

  // Step 2b: fuzzy normalized-title & distinctive project-name clustering
  // Guard against merging two artifacts with conflicting authoritative IDs (e.g. distinct arXiv IDs or DOIs)
  const getAuthoritativeId = (art: ResearchArtifact, prefix: string): string | undefined =>
    art.canonicalKeys.find((k) => k.startsWith(prefix));

  const canFuzzyMerge = (idxA: number, idxB: number): boolean => {
    const a = unique[idxA]!;
    const b = unique[idxB]!;
    for (const prefix of ["arxiv:", "doi:", "openreview:"]) {
      const idA = getAuthoritativeId(a, prefix);
      const idB = getAuthoritativeId(b, prefix);
      if (idA && idB && idA !== idB) return false;
    }
    return true;
  };

  const fingerprints = unique.map((a) =>
    extractTitleFingerprints(a.title, { isSocialPost: a.kind === "post" }),
  );
  const fullTitleMap = new Map<string, number[]>();
  const prefixMap = new Map<string, number[]>();

  for (let i = 0; i < unique.length; i++) {
    const fp = fingerprints[i]!;
    if (fp.fullTitleKey) {
      const existing = fullTitleMap.get(fp.fullTitleKey);
      if (existing) {
        for (const otherIdx of existing) {
          if (canFuzzyMerge(otherIdx, i)) {
            uf.union(otherIdx, i);
          }
        }
        existing.push(i);
      } else {
        fullTitleMap.set(fp.fullTitleKey, [i]);
      }
    }
    if (fp.namedPrefixKey) {
      const list = prefixMap.get(fp.namedPrefixKey);
      if (list) {
        for (const otherIdx of list) {
          if (!canFuzzyMerge(otherIdx, i)) continue;
          // Require >= 2 overlapping significant tokens OUTSIDE the matching prefix
          const overlap = setOverlapCount(
            fp.remainderTokens,
            fingerprints[otherIdx]!.remainderTokens,
          );
          if (overlap >= 2) {
            uf.union(otherIdx, i);
          }
        }
        list.push(i);
      } else {
        prefixMap.set(fp.namedPrefixKey, [i]);
      }
    }
  }

  // Also link a GitHub repo (`owner/proj`) to a paper/post whose distinctive prefix matches `proj`
  for (let i = 0; i < unique.length; i++) {
    const art = unique[i]!;
    if (art.kind !== "repo") continue;
    const repoName = art.title.split("/")[1]?.toLowerCase().replace(/[^a-z0-9]/g, "");
    if (!repoName || repoName.length < 5) continue;
    const matches = prefixMap.get(`name:${repoName}`);
    if (!matches) continue;
    const repoTokens = tokenizeStemmed(art.summary);
    for (const otherIdx of matches) {
      if (!canFuzzyMerge(otherIdx, i)) continue;
      if (setOverlapCount(repoTokens, fingerprints[otherIdx]!.remainderTokens) >= 2) {
        uf.union(otherIdx, i);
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
    const isDirectMatch = bestSourceRank < 0;
    const rankSignal = 1 / Math.max(0.4, 1 + bestSourceRank * 0.3);
    const rawRelevance = Math.max(
      ...members.map((m) => computeQueryOverlap(conceptGroups, m, comparisonEntities)),
    );
    const relevance = isDirectMatch ? Math.max(0.85, rawRelevance) : rawRelevance;
    const engagementSignal = computeEngagementScore(members);
    const recencySignal = computeRecencyScore(members, nowMs);
    const crossSourceBonus = Math.min(2.4, (sources.length - 1) * 1.0);
    const directBonus = isDirectMatch ? 1.8 : 0;
    const authorityMultiplier = computeSocialAuthorityMultiplier(primary, sources, allLinks);

    let score: number;
    if (options.sort === "recent") {
      score =
        recencySignal * 3.8 +
        relevance * 2.5 +
        crossSourceBonus * 1.1 +
        rankSignal * 1.0 +
        engagementSignal * 0.35 +
        directBonus;
    } else if (options.sort === "popular") {
      score =
        engagementSignal * 2.2 +
        crossSourceBonus * 1.5 +
        relevance * 2.1 +
        rankSignal * 0.9 +
        recencySignal * 0.5 +
        directBonus;
    } else {
      const recencyWeight = options.preferFresh && relevance >= 0.35 ? 1.35 : 0.7;
      score =
        relevance * 3.4 +
        rankSignal * 1.9 +
        crossSourceBonus * 1.45 +
        engagementSignal * 0.75 +
        recencySignal * recencyWeight +
        directBonus;
    }
    score *= authorityMultiplier;

    clusters.push({
      primary,
      corroborations,
      sources,
      canonicalKeys,
      allLinks,
      relevance: Math.round(relevance * 100) / 100,
      score: Math.round(score * 100) / 100,
    });
  }

  clusters.sort((a, b) => b.score - a.score);
  return diversifyClusters(clusters, { limit: options.limit, hasQuery });
}

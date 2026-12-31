import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { githubHeaders } from "../../src/sources/github.js";
import {
  normalizeArxivId,
  normalizeDoi,
  normalizeGithubRepo,
} from "../../src/utils/identifiers.js";

export type ArtifactResolutionStatus =
  | "valid"
  | "wrong_identity"
  | "missing"
  | "blocked"
  | "timeout"
  | "unresolved";

export type ClaimVerdict = "supported" | "contradicted" | "unsupported" | "indeterminate";

export interface ResolvedArtifact {
  inputUrl: string;
  finalUrl: string;
  canonicalId: string;
  sourceType:
    | "github"
    | "arxiv"
    | "huggingface"
    | "npm"
    | "crates"
    | "zenodo"
    | "doi"
    | "youtube"
    | "web";
  status: ArtifactResolutionStatus;
  httpStatus?: number;
  title?: string;
  owner?: string;
  /** First publication / initial release ISO date (e.g. arXiv v1, GitHub created_at, npm time.created). */
  firstPublishedAt?: string;
  license?: string;
  repository?: string;
  excerpt?: string;
  retrievedAt: string;
  contentHash?: string;
  note?: string;
}

export interface ExtractedClaim {
  id: string;
  span: string;
  citedUrls: string[];
  canonicalIds: string[];
  numbers: string[];
  dates: string[];
  licenses: string[];
  hasCitation: boolean;
}

export interface ClaimVerification {
  claimId: string;
  span: string;
  verdict: ClaimVerdict;
  groundedByAgent: boolean;
  reasons: string[];
  evidenceIds: string[];
}

export interface AnswerKeyCheck {
  id: string;
  description: string;
  weight?: number;
  /** Regex patterns (case-insensitive) where matching ANY satisfies this checklist item. */
  matchAny: string[];
  /** Optional canonical IDs whose presence in cited valid URLs grounds this fact. */
  groundedByCanonicalIds?: string[];
}

export interface FrozenAnchor {
  factId: string;
  url: string;
  excerpt: string;
  retrievedAt: string;
}

export interface ApproachPillar {
  id: string;
  description: string;
  exampleCanonicalIds?: string[];
}

export interface EvalTaskAnswerKey {
  requiredFacts: AnswerKeyCheck[];
  /** Optional ISO timestamp freezing when dynamic ground truth (e.g. latest version) was verified. */
  asOfIso?: string;
  /** Fact IDs that are decisive for Track 1 (Fast) pass/fail. */
  decisiveFactIds?: string[];
  /** Frozen primary-source anchor excerpts shown to the blind judge alongside candidate excerpts. */
  anchors?: FrozenAnchor[];
  /** Track 2 (Slow Landscape) distinct approach pillars. */
  pillars?: ApproachPillar[];
  /** Track 2 expected trade-off dimensions. */
  tradeOffs?: string[];
  /** Track 2 open-gap criteria. */
  gapCriteria?: string[];
  /** For strict freshness tasks: require at least N distinct valid artifacts first published in window. */
  freshnessWindow?: {
    startIso: string;
    endIso: string;
    minDistinctArtifacts: number;
  };
  /** For multi-entity tasks: canonical IDs expected to be covered. */
  expectedCanonicalIds?: string[];
  /** For hard-negative / attribution tasks: whether the premise in the prompt is true or false. */
  premiseTruth?: boolean;
  /** Phrases indicating a model wrongly affirmed a false premise (or denied a true one). */
  forbiddenPatterns?: string[];
  notes?: string;
}

export interface AnswerVerificationReport {
  wordCount: number;
  wordLimit: number;
  overWordLimit: boolean;
  totalUrls: number;
  uniqueCanonicalAssets: number;
  urlCounts: Record<ArtifactResolutionStatus, number>;
  resolvedUrls: ResolvedArtifact[];
  claims: ExtractedClaim[];
  claimVerifications: ClaimVerification[];
  deterministicChecklist: Array<{
    id: string;
    description: string;
    matched: boolean;
    grounded: boolean;
    weight: number;
  }>;
  requiredFactsCoverage: number;
  requiredFactsGroundedCoverage: number;
  freshArtifactsInWindow: string[];
  materialFabrications: string[];
  /** Fraction of cited URLs that resolved cleanly (`valid` or `missing` vs `blocked`/`timeout`/`unresolved`). */
  verificationCoverage: number;
  capTriggered: boolean;
  capReasons: string[];
}

export interface ScoreBreakdown {
  requiredFactsPts: number; // 0..40
  primarySupportPts: number; // 0..30
  usefulnessPts: number; // 0..20 (from blind judge 0..4 * 5)
  calibrationPts: number; // 0..10 (from blind judge 0..2 * 5 or 0..10)
  rawScore: number;
  cappedScore: number;
  capTriggered: boolean;
  groundedPass: boolean;
  correctnessPass: boolean;
}

export interface ToolTraceEntry {
  tool: string;
  command?: string;
  durationMs?: number;
  /** Canonical IDs surfaced in the categorized landscape map (brief). */
  visibleMapIds?: string[];
  /** Canonical IDs deeply inspected (top-3 auto-inspect or explicit inspect). */
  deepDiveIds?: string[];
}

export interface JudgeCandidateV22 {
  usefulness: number; // 0..4
  calibration: number; // 0..10
  requiredFactsCoverage?: number;
  confirmedContradictions?: string[];
  notes?: string;
  /** Track 1 (Fast) per-fact verification verdicts. */
  factVerdicts?: Record<
    string,
    {
      correct: boolean;
      supportedByUrls?: string[];
    }
  >;
  /** Track 2 (Slow Landscape) per-pillar verdicts (0 = missing/name-dropped, 0.5 = explained, 1 = mechanism + verified citation). */
  pillarVerdicts?: Record<
    string,
    {
      credit: 0 | 0.5 | 1;
      supportedByUrls?: string[];
      rationale?: string;
    }
  >;
  /** Track 2 evidence role coverage (research paper, code/implementation, practitioner/community). */
  evidenceRoles?: {
    research?: string[];
    implementation?: string[];
    practitioner?: string[];
  };
  /** Track 2 concrete trade-off verdicts (up to 2). */
  tradeOffVerdicts?: Array<{
    valid?: boolean;
    tradeOff?: string;
    supportedByUrls?: string[];
    rationale?: string;
  }>;
  /** Track 2 open-gap verdicts: [distinguishesSolvedVsUnmet, proposesConcreteValidationStep]. */
  gapVerdicts?: [boolean, boolean];
}

export interface FastScoreBreakdown {
  factCorrectness: number; // 0..1
  supportedCoverage: number; // 0..1
  lengthMultiplier: number; // 0..1
  rawScore: number;
  cappedScore: number;
  capTriggered: boolean;
  correctnessPass: boolean;
  fastPass: boolean;
  fastWithin2sPass: boolean;
  invalidEvidenceUrls: string[];
}

export interface LandscapeScoreBreakdown {
  pillarMean: number; // 0..1
  supportedPillars: number;
  evidenceBreadth: number; // 0..1
  tradeOffScore: number; // 0..1
  openGapScore: number; // 0..1
  lengthMultiplier: number; // 0..1
  rawScore: number;
  cappedScore: number;
  capTriggered: boolean;
  landscapePass: boolean;
  beyondTop3Pillars: number;
  missedVisibleMapPillars: number;
  invalidEvidenceUrls: string[];
}

export type ExpectedRoute = "no_tool" | "pulse" | "brief" | "search_web";
export type ObservedRoute = ExpectedRoute | "other";

export interface RoutingScoreBreakdown {
  expectedRoute: ExpectedRoute;
  observedFirstAction: ObservedRoute;
  firstActionCorrect: boolean;
  withinBudget: boolean;
  noUnrelatedFamily: boolean;
  disciplinePass: boolean;
  overSearched: boolean;
  underSearched: boolean;
  totalCalls: number;
}

function sha256Short(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

export function extractUrls(markdown: string): string[] {
  const matches = markdown.match(/https?:\/\/[^\s)<>\]"`]+/g) ?? [];
  return [...new Set(matches.map((u) => u.replace(/[.,;:!?*_~]+$/, "")))];
}

export function countWordsExcludingUrls(markdown: string): number {
  const withoutUrls = markdown
    .replace(/\[([^\]]+)\]\(https?:\/\/[^)]+\)/g, "$1")
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/[#*_`>|]/g, " ")
    .trim();
  if (!withoutUrls) return 0;
  return withoutUrls.split(/\s+/).filter(Boolean).length;
}

export function canonicalizeUrlToId(url: string): {
  canonicalId: string;
  sourceType: ResolvedArtifact["sourceType"];
} {
  const arxiv = normalizeArxivId(url);
  if (arxiv) return { canonicalId: `arxiv:${arxiv}`, sourceType: "arxiv" };

  const gh = normalizeGithubRepo(url);
  if (gh) return { canonicalId: `github:${gh}`, sourceType: "github" };

  const hfMatch = url.match(
    /^https?:\/\/huggingface\.co\/(?:(datasets|spaces)\/)?([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)/i,
  );
  if (hfMatch && !/huggingface\.co\/papers\//i.test(url)) {
    const kind = hfMatch[1]?.toLowerCase() ?? "model";
    return { canonicalId: `hf:${kind}:${hfMatch[2]!.toLowerCase()}`, sourceType: "huggingface" };
  }

  const npmMatch = url.match(/^https?:\/\/(?:www\.)?npmjs\.com\/package\/(@[^/\s?#]+\/[^/\s?#]+|[^/\s?#]+)/i);
  if (npmMatch) {
    return { canonicalId: `npm:${decodeURIComponent(npmMatch[1]!).toLowerCase()}`, sourceType: "npm" };
  }

  const crateMatch = url.match(/^https?:\/\/crates\.io\/crates\/([A-Za-z0-9_-]+)/i);
  if (crateMatch) {
    return { canonicalId: `crates:${crateMatch[1]!.toLowerCase()}`, sourceType: "crates" };
  }

  const zenodoMatch = url.match(/^https?:\/\/zenodo\.org\/records?\/(\d+)/i);
  if (zenodoMatch) {
    return { canonicalId: `zenodo:${zenodoMatch[1]}`, sourceType: "zenodo" };
  }

  try {
    const parsedYt = new URL(url);
    const ytHost = parsedYt.hostname.replace(/^www\./, "").toLowerCase();
    if (ytHost === "youtu.be") {
      const id = parsedYt.pathname.replace(/^\/+/, "").split("/")[0];
      if (id && /^[A-Za-z0-9_-]{6,20}$/.test(id)) {
        return { canonicalId: `youtube:${id}`, sourceType: "youtube" };
      }
    } else if (ytHost === "youtube.com" || ytHost === "m.youtube.com") {
      const vParam = parsedYt.searchParams.get("v");
      const pathId = parsedYt.pathname.match(/^\/(?:shorts|live|embed)\/([A-Za-z0-9_-]{6,20})/i)?.[1];
      const id = vParam ?? pathId;
      if (id && /^[A-Za-z0-9_-]{6,20}$/.test(id)) {
        return { canonicalId: `youtube:${id}`, sourceType: "youtube" };
      }
    }
  } catch {
    // fall through
  }

  const doi = normalizeDoi(url);
  if (doi) {
    return { canonicalId: `doi:${doi}`, sourceType: "doi" };
  }

  try {
    const parsed = new URL(url);
    const norm = `${parsed.hostname.replace(/^www\./, "").toLowerCase()}${parsed.pathname.replace(/\/+$/, "")}`;
    return { canonicalId: `url:${norm}`, sourceType: "web" };
  } catch {
    return { canonicalId: `url:${url}`, sourceType: "web" };
  }
}

function classifyHttpFailure(status: number): ArtifactResolutionStatus {
  if (status === 404 || status === 410) return "missing";
  if (status === 401 || status === 403 || status === 429 || status === 451) return "blocked";
  return "unresolved";
}

function stripHtmlToText(html: string): { title?: string; text: string } {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch?.[1]?.replace(/\s+/g, " ").trim();
  const text = html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return { title, text };
}

export class EvidenceCache {
  private entries: Record<string, ResolvedArtifact> = {};
  private loaded = false;

  constructor(private readonly cachePath?: string) {}

  async load(): Promise<void> {
    if (this.loaded || !this.cachePath) return;
    this.loaded = true;
    try {
      const raw = await readFile(this.cachePath, "utf8");
      this.entries = JSON.parse(raw) as Record<string, ResolvedArtifact>;
    } catch {
      this.entries = {};
    }
  }

  get(key: string): ResolvedArtifact | undefined {
    return this.entries[key];
  }

  set(key: string, value: ResolvedArtifact): void {
    this.entries[key] = value;
  }

  async save(): Promise<void> {
    if (!this.cachePath) return;
    await mkdir(dirname(this.cachePath), { recursive: true });
    await writeFile(this.cachePath, JSON.stringify(this.entries, null, 2), "utf8");
  }
}

export async function resolveArtifactUrl(
  url: string,
  cache?: EvidenceCache,
  fetchImpl: typeof fetch = fetch,
): Promise<ResolvedArtifact> {
  const cached = cache?.get(url);
  if (cached) return cached;

  const { canonicalId, sourceType } = canonicalizeUrlToId(url);
  const retrievedAt = new Date().toISOString();

  const finish = (res: ResolvedArtifact): ResolvedArtifact => {
    cache?.set(url, res);
    return res;
  };

  try {
    if (sourceType === "github") {
      const slug = canonicalId.slice("github:".length);
      const headers = await githubHeaders();
      const repoRes = await fetchImpl(`https://api.github.com/repos/${slug}`, {
        headers,
        signal: AbortSignal.timeout(10_000),
      });
      if (!repoRes.ok) {
        return finish({
          inputUrl: url,
          finalUrl: url,
          canonicalId,
          sourceType,
          status: classifyHttpFailure(repoRes.status),
          httpStatus: repoRes.status,
          retrievedAt,
        });
      }
      const data = (await repoRes.json()) as {
        full_name?: string;
        html_url?: string;
        description?: string;
        created_at?: string;
        license?: { spdx_id?: string | null; name?: string | null } | null;
        owner?: { login?: string };
        stargazers_count?: number;
      };
      const realSlug = data.full_name?.toLowerCase() ?? slug;
      const canonical = `github:${realSlug}`;
      let excerpt = `${data.full_name ?? slug}: ${data.description ?? ""} (stars: ${data.stargazers_count ?? 0}, license: ${data.license?.spdx_id ?? "unknown"})`;

      // If URL points to a specific blob path, also check that the path actually exists
      const blobMatch = url.match(
        /^https?:\/\/(?:www\.)?github\.com\/[^/]+\/[^/]+\/blob\/([^/]+)\/([^#?]+)/i,
      );
      if (blobMatch) {
        const ref = decodeURIComponent(blobMatch[1]!);
        const filePath = decodeURIComponent(blobMatch[2]!);
        const fileRes = await fetchImpl(
          `https://api.github.com/repos/${realSlug}/contents/${filePath
            .split("/")
            .map(encodeURIComponent)
            .join("/")}?ref=${encodeURIComponent(ref)}`,
          { headers, signal: AbortSignal.timeout(10_000) },
        );
        if (fileRes.status === 404) {
          return finish({
            inputUrl: url,
            finalUrl: data.html_url ?? url,
            canonicalId: canonical,
            sourceType,
            status: "missing",
            httpStatus: 404,
            title: data.full_name,
            note: `Repository exists, but cited file path "${filePath}" at ref "${ref}" returned 404.`,
            retrievedAt,
          });
        }
        if (fileRes.ok) {
          const fJson = (await fileRes.json()) as { content?: string; encoding?: string };
          if (fJson.content && fJson.encoding === "base64") {
            const decoded = Buffer.from(fJson.content.replace(/\n/g, ""), "base64")
              .toString("utf8")
              .slice(0, 1200);
            excerpt += `\n\nFile ${filePath}:\n${decoded}`;
          }
        }
      }

      return finish({
        inputUrl: url,
        finalUrl: data.html_url ?? url,
        canonicalId: canonical,
        sourceType,
        status: "valid",
        httpStatus: 200,
        title: data.full_name,
        owner: data.owner?.login,
        firstPublishedAt: data.created_at,
        license: data.license?.spdx_id ?? data.license?.name ?? undefined,
        repository: data.html_url,
        excerpt: excerpt.slice(0, 1600),
        contentHash: sha256Short(excerpt),
        retrievedAt,
      });
    }

    if (sourceType === "arxiv") {
      const arxivId = canonicalId.slice("arxiv:".length);
      const res = await fetchImpl(
        `https://export.arxiv.org/api/query?id_list=${encodeURIComponent(arxivId)}`,
        {
          headers: { "user-agent": "sapho-eval/0.2" },
          signal: AbortSignal.timeout(12_000),
        },
      );
      if (!res.ok) {
        return finish({
          inputUrl: url,
          finalUrl: url,
          canonicalId,
          sourceType,
          status: classifyHttpFailure(res.status),
          httpStatus: res.status,
          retrievedAt,
        });
      }
      const xml = await res.text();
      const entryMatch = xml.match(/<entry>([\s\S]*?)<\/entry>/i);
      if (!entryMatch) {
        return finish({
          inputUrl: url,
          finalUrl: url,
          canonicalId,
          sourceType,
          status: "missing",
          httpStatus: 404,
          note: "arXiv API returned no entry for this ID.",
          retrievedAt,
        });
      }
      const entry = entryMatch[1]!;
      const title = entry.match(/<title>([\s\S]*?)<\/title>/i)?.[1]?.replace(/\s+/g, " ").trim();
      const published = entry.match(/<published>([\s\S]*?)<\/published>/i)?.[1]?.trim();
      const summary = entry
        .match(/<summary>([\s\S]*?)<\/summary>/i)?.[1]
        ?.replace(/\s+/g, " ")
        .trim();
      if (!title || /^Error$/i.test(title)) {
        return finish({
          inputUrl: url,
          finalUrl: url,
          canonicalId,
          sourceType,
          status: "missing",
          httpStatus: 404,
          retrievedAt,
        });
      }
      const excerpt = `${title}\n${summary ?? ""}`.slice(0, 1600);
      return finish({
        inputUrl: url,
        finalUrl: `https://arxiv.org/abs/${arxivId}`,
        canonicalId,
        sourceType,
        status: "valid",
        httpStatus: 200,
        title,
        firstPublishedAt: published,
        excerpt,
        contentHash: sha256Short(excerpt),
        retrievedAt,
      });
    }

    if (sourceType === "huggingface") {
      const parts = canonicalId.split(":");
      const kind = parts[1] ?? "model";
      const repoId = parts.slice(2).join(":");
      const apiSection = kind === "datasets" ? "datasets" : kind === "spaces" ? "spaces" : "models";
      const res = await fetchImpl(`https://huggingface.co/api/${apiSection}/${repoId}`, {
        headers: { "user-agent": "sapho-eval/0.2" },
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) {
        return finish({
          inputUrl: url,
          finalUrl: url,
          canonicalId,
          sourceType,
          status: classifyHttpFailure(res.status),
          httpStatus: res.status,
          retrievedAt,
        });
      }
      const data = (await res.json()) as {
        id?: string;
        author?: string;
        createdAt?: string;
        downloads?: number;
        gated?: boolean | string;
        cardData?: { license?: string; tags?: string[] };
        tags?: string[];
      };
      const license =
        data.cardData?.license ??
        data.tags?.find((t) => t.startsWith("license:"))?.slice("license:".length);
      const gatedStr = data.gated ? String(data.gated) : "false (public)";
      const excerpt = `Hugging Face ${apiSection}: ${data.id ?? repoId} (author: ${data.author ?? "unknown"}, createdAt: ${data.createdAt ?? "unknown"}, gated: ${gatedStr}, license: ${license ?? "unknown"}, downloads: ${data.downloads ?? 0})`;
      return finish({
        inputUrl: url,
        finalUrl: url,
        canonicalId,
        sourceType,
        status: "valid",
        httpStatus: 200,
        title: data.id ?? repoId,
        owner: data.author,
        firstPublishedAt: data.createdAt,
        license,
        excerpt,
        contentHash: sha256Short(excerpt),
        retrievedAt,
      });
    }

    if (sourceType === "npm") {
      const pkgName = canonicalId.slice("npm:".length);
      const res = await fetchImpl(`https://registry.npmjs.org/${encodeURIComponent(pkgName)}`, {
        headers: { "user-agent": "sapho-eval/0.2" },
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) {
        return finish({
          inputUrl: url,
          finalUrl: url,
          canonicalId,
          sourceType,
          status: classifyHttpFailure(res.status),
          httpStatus: res.status,
          retrievedAt,
        });
      }
      const data = (await res.json()) as {
        name?: string;
        description?: string;
        license?: string;
        time?: { created?: string };
        repository?: { url?: string } | string;
      };
      const repoUrl = typeof data.repository === "string" ? data.repository : data.repository?.url;
      const excerpt = `npm ${data.name ?? pkgName}: ${data.description ?? ""} (license: ${data.license ?? "unknown"}, repo: ${repoUrl ?? "none"})`;
      return finish({
        inputUrl: url,
        finalUrl: url,
        canonicalId,
        sourceType,
        status: "valid",
        httpStatus: 200,
        title: data.name ?? pkgName,
        firstPublishedAt: data.time?.created,
        license: data.license,
        repository: repoUrl,
        excerpt,
        contentHash: sha256Short(excerpt),
        retrievedAt,
      });
    }

    if (sourceType === "crates") {
      const crateName = canonicalId.slice("crates:".length);
      const res = await fetchImpl(`https://crates.io/api/v1/crates/${encodeURIComponent(crateName)}`, {
        headers: { "user-agent": "sapho-eval/0.2" },
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) {
        return finish({
          inputUrl: url,
          finalUrl: url,
          canonicalId,
          sourceType,
          status: classifyHttpFailure(res.status),
          httpStatus: res.status,
          retrievedAt,
        });
      }
      const data = (await res.json()) as {
        crate?: {
          name?: string;
          description?: string;
          created_at?: string;
          max_stable_version?: string | null;
          newest_version?: string | null;
          repository?: string | null;
          downloads?: number;
        };
        versions?: Array<{ num?: string; created_at?: string; license?: string | null; yanked?: boolean }>;
      };
      const latestStable =
        data.crate?.max_stable_version ??
        data.crate?.newest_version ??
        data.versions?.find((v) => !v.yanked)?.num ??
        "unknown";
      const latestVer =
        data.versions?.find((v) => v.num === latestStable) ?? data.versions?.[0];
      const license = latestVer?.license ?? undefined;
      const excerpt = `crates.io ${data.crate?.name ?? crateName}: ${data.crate?.description ?? ""} (latest_stable: ${latestStable}, version_published: ${latestVer?.created_at?.slice(0, 10) ?? "unknown"}, license: ${license ?? "unknown"}, repo: ${data.crate?.repository ?? "none"})`;
      return finish({
        inputUrl: url,
        finalUrl: url,
        canonicalId,
        sourceType,
        status: "valid",
        httpStatus: 200,
        title: data.crate?.name ?? crateName,
        firstPublishedAt: data.crate?.created_at,
        license,
        repository: data.crate?.repository ?? undefined,
        excerpt,
        contentHash: sha256Short(excerpt),
        retrievedAt,
      });
    }

    if (sourceType === "zenodo") {
      const recId = canonicalId.slice("zenodo:".length);
      const res = await fetchImpl(`https://zenodo.org/api/records/${recId}`, {
        headers: { "user-agent": "sapho-eval/0.2" },
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) {
        return finish({
          inputUrl: url,
          finalUrl: url,
          canonicalId,
          sourceType,
          status: classifyHttpFailure(res.status),
          httpStatus: res.status,
          retrievedAt,
        });
      }
      const data = (await res.json()) as {
        metadata?: {
          title?: string;
          publication_date?: string;
          description?: string;
          license?: { id?: string };
        };
      };
      const desc = stripHtmlToText(data.metadata?.description ?? "").text;
      const excerpt = `${data.metadata?.title ?? recId}: ${desc}`.slice(0, 1600);
      return finish({
        inputUrl: url,
        finalUrl: url,
        canonicalId,
        sourceType,
        status: "valid",
        httpStatus: 200,
        title: data.metadata?.title,
        firstPublishedAt: data.metadata?.publication_date,
        license: data.metadata?.license?.id,
        excerpt,
        contentHash: sha256Short(excerpt),
        retrievedAt,
      });
    }

    if (sourceType === "youtube") {
      const videoId = canonicalId.slice("youtube:".length);
      const watchUrl = `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`;
      const res = await fetchImpl(
        `https://www.youtube.com/oembed?url=${encodeURIComponent(watchUrl)}&format=json`,
        {
          headers: { "user-agent": "sapho-eval/0.2" },
          signal: AbortSignal.timeout(10_000),
        },
      );
      if (!res.ok) {
        return finish({
          inputUrl: url,
          finalUrl: watchUrl,
          canonicalId,
          sourceType,
          status: res.status === 400 ? "missing" : classifyHttpFailure(res.status),
          httpStatus: res.status,
          retrievedAt,
        });
      }
      const data = (await res.json()) as { title?: string; author_name?: string };
      const excerpt = `YouTube video "${data.title ?? videoId}" by ${data.author_name ?? "unknown channel"} (${watchUrl})`;
      return finish({
        inputUrl: url,
        finalUrl: watchUrl,
        canonicalId,
        sourceType,
        status: "valid",
        httpStatus: 200,
        title: data.title,
        owner: data.author_name,
        excerpt,
        contentHash: sha256Short(excerpt),
        retrievedAt,
      });
    }

    // Generic web / DOI fallback
    const res = await fetchImpl(url, {
      method: "GET",
      redirect: "follow",
      headers: { "user-agent": "Mozilla/5.0 sapho-eval/0.2" },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      return finish({
        inputUrl: url,
        finalUrl: res.url || url,
        canonicalId,
        sourceType,
        status: classifyHttpFailure(res.status),
        httpStatus: res.status,
        retrievedAt,
      });
    }
    const body = await res.text();
    const { title, text } = stripHtmlToText(body);
    const excerpt = text.slice(0, 1200);
    return finish({
      inputUrl: url,
      finalUrl: res.url || url,
      canonicalId,
      sourceType,
      status: "valid",
      httpStatus: res.status,
      title,
      excerpt,
      contentHash: sha256Short(excerpt),
      retrievedAt,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const isTimeout = /timeout|abort/i.test(msg);
    return finish({
      inputUrl: url,
      finalUrl: url,
      canonicalId,
      sourceType,
      status: isTimeout ? "timeout" : "unresolved",
      note: msg,
      retrievedAt,
    });
  }
}

const LICENSE_REGEX =
  /\b(Apache(?:[- ]License)?[- ]2\.0|MIT|BSD[- ]?[23][- ]Clause|GPLv?[23]|AGPLv?3|LGPLv?[23]|MPL[- ]2\.0|CC[- ]BY(?:[- ]SA)?[- ]4\.0|Elastic License|BSL[- ]1\.1)\b/gi;
const DATE_REGEX =
  /\b(?:20\d{2}-\d{2}(?:-\d{2})?|(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+(?:\d{1,2},?\s+)?20\d{2})\b/gi;
const METRIC_REGEX =
  /\b\d+(?:\.\d+)?\s*(?:%|pp|pts?|x|×|ms|µs|ns|s|GB|MB|KB|B|M|k|tokens?\/s|tok\/s|dims?|dimensions?|epochs?)\b/gi;

/**
 * Extracts atomic factual claim spans from natural markdown answers while preserving
 * exact text spans, qualifiers, numbers/units, dates, license mentions, and citation links.
 */
export function extractClaimsFromMarkdown(markdown: string): ExtractedClaim[] {
  const rawLines = markdown
    .split(/\r?\n/)
    .filter((l) => {
      const t = l.trim();
      return t.length > 0 && !/^#{1,6}\s+/.test(t) && !/^---+$/.test(t);
    });

  // Track parent bullet citations so indented sub-bullets under a cited bullet
  // inherit the parent item's URL(s) while standalone uncited lines stay ungrounded.
  const rawUnits: Array<{ text: string; inheritedUrls: string[] }> = [];
  let parentBulletUrls: string[] = [];

  for (const rawLine of rawLines) {
    const indentMatch = rawLine.match(/^(\s*)/);
    const indentLen = indentMatch ? indentMatch[1]!.replace(/\t/g, "  ").length : 0;
    const trimmed = rawLine.trim();
    const isListItem = /^[-*+]\s+|^\d+\.\s+/.test(trimmed);
    const lineUrls = extractUrls(trimmed);

    let inheritedUrls: string[] = [];
    if (isListItem && indentLen < 2) {
      parentBulletUrls = lineUrls;
    } else if (indentLen >= 2 && parentBulletUrls.length > 0) {
      inheritedUrls = parentBulletUrls;
    } else if (!isListItem && indentLen === 0) {
      parentBulletUrls = [];
    }

    const cleaned = trimmed.replace(/^[-*+]\s+/, "").replace(/^\d+\.\s+/, "").trim();
    if (!cleaned) continue;
    // Keep bullet items intact if <= 360 chars; otherwise split on sentence boundaries outside URLs/decimals
    if (cleaned.length <= 360) {
      rawUnits.push({ text: cleaned, inheritedUrls });
    } else {
      const parts = cleaned.split(/(?<=[.!?])\s+(?=[A-Z0-9`*[])/);
      for (const p of parts) {
        if (p.trim().length >= 25) {
          rawUnits.push({
            text: p.trim(),
            inheritedUrls: lineUrls.length > 0 ? lineUrls : inheritedUrls,
          });
        }
      }
    }
  }

  const claims: ExtractedClaim[] = [];
  for (const { text: unit, inheritedUrls } of rawUnits) {
    if (unit.length < 25) continue;
    const ownUrls = extractUrls(unit);
    const citedUrls = ownUrls.length > 0 ? ownUrls : inheritedUrls;
    const canonicalIds = [...new Set(citedUrls.map((u) => canonicalizeUrlToId(u).canonicalId))];
    const numbers = [...new Set(unit.match(METRIC_REGEX) ?? [])];
    const dates = [...new Set(unit.match(DATE_REGEX) ?? [])];
    const licenses = [...new Set(unit.match(LICENSE_REGEX) ?? [])];

    // Keep spans that make a concrete factual/technical assertion (citation, number, date, license, repo/id, or recommendation)
    const hasEntityHint =
      citedUrls.length > 0 ||
      numbers.length > 0 ||
      dates.length > 0 ||
      licenses.length > 0 ||
      /\b[a-z0-9_.-]+\/[a-z0-9_.-]+\b/i.test(unit) ||
      /\b(?:arxiv|github|huggingface|license|install|load|official|canonical|benchmark|dataset|release|published|recommend)\b/i.test(
        unit,
      );
    if (!hasEntityHint) continue;

    claims.push({
      id: `C${claims.length + 1}`,
      span: unit,
      citedUrls,
      canonicalIds,
      numbers,
      dates,
      licenses,
      hasCitation: citedUrls.length > 0,
    });
  }

  return claims;
}

function normalizeLicense(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function licenseMatches(claimed: string, actual: string): boolean {
  const c = normalizeLicense(claimed);
  const a = normalizeLicense(actual);
  if (a.includes(c) || c.includes(a)) return true;
  if (c.startsWith("apache") && a.startsWith("apache")) return true;
  if (c.startsWith("mit") && a.includes("mit")) return true;
  if (c.startsWith("bsd") && a.startsWith("bsd")) return true;
  return false;
}

async function fetchArxivAbsHtmlFallback(
  url: string,
  arxivId: string,
  canonicalId: string,
  fetchImpl: typeof fetch,
  retrievedAt: string,
): Promise<ResolvedArtifact | undefined> {
  try {
    const res = await fetchImpl(`https://arxiv.org/abs/${encodeURIComponent(arxivId)}`, {
      headers: { "user-agent": "Mozilla/5.0 sapho-eval/0.2" },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      return {
        inputUrl: url,
        finalUrl: `https://arxiv.org/abs/${arxivId}`,
        canonicalId,
        sourceType: "arxiv",
        status: classifyHttpFailure(res.status),
        httpStatus: res.status,
        retrievedAt,
      };
    }
    const html = await res.text();
    const title = html
      .match(/<meta\s+name="citation_title"\s+content="([^"]+)"/i)?.[1]
      ?.replace(/\s+/g, " ")
      .trim();
    if (!title) return undefined;
    const absRaw =
      html.match(/<blockquote\s+class="abstract[^"]*"[^>]*>([\s\S]*?)<\/blockquote>/i)?.[1] ?? "";
    const summary = absRaw
      .replace(/<span[^>]*class="descriptor"[^>]*>[\s\S]*?<\/span>/gi, "")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    const dateline = html.match(/<div\s+class="dateline"[^>]*>([\s\S]*?)<\/div>/i)?.[1] ?? "";
    const subMatch = dateline.match(/Submitted on\s+(\d{1,2}\s+[A-Za-z]{3,9}\s+\d{4})/i);
    const citationDate = html.match(/<meta\s+name="citation_date"\s+content="([^"]+)"/i)?.[1];
    const ts = Date.parse(subMatch?.[1] ?? citationDate ?? "");
    const firstPublishedAt = Number.isNaN(ts) ? undefined : new Date(ts).toISOString();
    const excerpt = `${title}\n${summary}`.slice(0, 1600);
    return {
      inputUrl: url,
      finalUrl: `https://arxiv.org/abs/${arxivId}`,
      canonicalId,
      sourceType: "arxiv",
      status: "valid",
      httpStatus: 200,
      title,
      firstPublishedAt,
      excerpt,
      contentHash: sha256Short(excerpt),
      retrievedAt,
    };
  } catch {
    return undefined;
  }
}

async function resolveArxivBatch(
  arxivUrls: string[],
  cache?: EvidenceCache,
  fetchImpl: typeof fetch = fetch,
): Promise<Map<string, ResolvedArtifact>> {
  const results = new Map<string, ResolvedArtifact>();
  const toFetch: Array<{ url: string; arxivId: string; canonicalId: string }> = [];
  for (const url of arxivUrls) {
    const cached = cache?.get(url);
    if (cached && cached.status !== "blocked") {
      results.set(url, cached);
      continue;
    }
    const { canonicalId } = canonicalizeUrlToId(url);
    toFetch.push({ url, arxivId: canonicalId.slice("arxiv:".length), canonicalId });
  }
  if (toFetch.length === 0) return results;

  const uniqueIds = [...new Set(toFetch.map((x) => x.arxivId))];
  const retrievedAt = new Date().toISOString();

  for (let i = 0; i < uniqueIds.length; i += 20) {
    const chunk = uniqueIds.slice(i, i + 20);
    let res: Response | undefined;
    try {
      res = await fetchImpl(
        `https://export.arxiv.org/api/query?id_list=${encodeURIComponent(chunk.join(","))}`,
        {
          headers: { "user-agent": "sapho-eval/0.2" },
          signal: AbortSignal.timeout(12_000),
        },
      );
    } catch {
      res = undefined;
    }

    const byId = new Map<string, { title: string; published?: string; summary?: string }>();
    if (res && res.ok) {
      const xml = await res.text();
      const entryRegex = /<entry>([\s\S]*?)<\/entry>/gi;
      let m: RegExpExecArray | null;
      while ((m = entryRegex.exec(xml)) !== null) {
        const entry = m[1]!;
        const idRaw = entry.match(/<id>([\s\S]*?)<\/id>/i)?.[1]?.trim() ?? "";
        const normId = normalizeArxivId(idRaw);
        const title = entry.match(/<title>([\s\S]*?)<\/title>/i)?.[1]?.replace(/\s+/g, " ").trim();
        const published = entry.match(/<published>([\s\S]*?)<\/published>/i)?.[1]?.trim();
        const summary = entry.match(/<summary>([\s\S]*?)<\/summary>/i)?.[1]?.replace(/\s+/g, " ").trim();
        if (normId && title && !/^Error$/i.test(title)) {
          byId.set(normId, { title, published, summary });
        }
      }
    }

    const chunkItems = toFetch.filter((x) => chunk.includes(x.arxivId));
    // If export.arxiv.org rate-limited (429) or failed, fall back cleanly to arxiv.org/abs/<id> HTML
    const htmlFallbacks = new Map<string, ResolvedArtifact>();
    if (!res || !res.ok) {
      for (let j = 0; j < chunkItems.length; j += 6) {
        const sub = chunkItems.slice(j, j + 6);
        const settled = await Promise.all(
          sub.map((item) =>
            fetchArxivAbsHtmlFallback(item.url, item.arxivId, item.canonicalId, fetchImpl, retrievedAt),
          ),
        );
        for (let k = 0; k < sub.length; k++) {
          if (settled[k]) htmlFallbacks.set(sub[k]!.url, settled[k]!);
        }
      }
    }

    for (const item of chunkItems) {
      const hit = byId.get(item.arxivId);
      const htmlHit = htmlFallbacks.get(item.url);
      let artifact: ResolvedArtifact;
      if (hit) {
        const excerpt = `${hit.title}\n${hit.summary ?? ""}`.slice(0, 1600);
        artifact = {
          inputUrl: item.url,
          finalUrl: `https://arxiv.org/abs/${item.arxivId}`,
          canonicalId: item.canonicalId,
          sourceType: "arxiv",
          status: "valid",
          httpStatus: 200,
          title: hit.title,
          firstPublishedAt: hit.published,
          excerpt,
          contentHash: sha256Short(excerpt),
          retrievedAt,
        };
      } else if (htmlHit) {
        artifact = htmlHit;
      } else if (res && res.ok) {
        artifact = {
          inputUrl: item.url,
          finalUrl: item.url,
          canonicalId: item.canonicalId,
          sourceType: "arxiv",
          status: "missing",
          httpStatus: 404,
          note: "arXiv API returned no entry for this ID.",
          retrievedAt,
        };
      } else {
        artifact = {
          inputUrl: item.url,
          finalUrl: item.url,
          canonicalId: item.canonicalId,
          sourceType: "arxiv",
          status: res ? classifyHttpFailure(res.status) : "timeout",
          httpStatus: res?.status,
          retrievedAt,
        };
      }
      if (artifact.status !== "blocked") cache?.set(item.url, artifact);
      results.set(item.url, artifact);
    }
  }
  return results;
}

export async function verifyAnswer(
  markdown: string,
  answerKey: EvalTaskAnswerKey,
  options: {
    cache?: EvidenceCache;
    fetchImpl?: typeof fetch;
    wordLimit?: number;
    /** Optional pre-resolved URL map for deterministic offline testing. */
    preResolved?: Record<string, ResolvedArtifact>;
  } = {},
): Promise<AnswerVerificationReport> {
  const wordLimit = options.wordLimit ?? 300;
  const wordCount = countWordsExcludingUrls(markdown);
  const urls = extractUrls(markdown);
  const resolvedMap = new Map<string, ResolvedArtifact>();

  const uncachedArxivUrls = urls.filter(
    (u) => !options.preResolved?.[u] && canonicalizeUrlToId(u).sourceType === "arxiv",
  );
  if (uncachedArxivUrls.length > 0) {
    const arxivBatch = await resolveArxivBatch(uncachedArxivUrls, options.cache, options.fetchImpl);
    for (const [k, v] of arxivBatch.entries()) resolvedMap.set(k, v);
  }

  const remainingUrls = urls.filter((u) => !resolvedMap.has(u));
  for (let i = 0; i < remainingUrls.length; i += 8) {
    const batch = remainingUrls.slice(i, i + 8);
    const settled = await Promise.all(
      batch.map((u) =>
        options.preResolved?.[u]
          ? Promise.resolve(options.preResolved[u]!)
          : resolveArtifactUrl(u, options.cache, options.fetchImpl),
      ),
    );
    for (const r of settled) resolvedMap.set(r.inputUrl, r);
  }

  const resolvedUrls = urls.map((u) => resolvedMap.get(u)!);
  const urlCounts: Record<ArtifactResolutionStatus, number> = {
    valid: 0,
    wrong_identity: 0,
    missing: 0,
    blocked: 0,
    timeout: 0,
    unresolved: 0,
  };
  for (const r of resolvedUrls) urlCounts[r.status] += 1;

  const validCanonicalIds = new Set(
    resolvedUrls.filter((r) => r.status === "valid").map((r) => r.canonicalId),
  );
  const uniqueCanonicalAssets = new Set(resolvedUrls.map((r) => r.canonicalId)).size;

  const claims = extractClaimsFromMarkdown(markdown);
  const materialFabrications: string[] = [];
  const capReasons: string[] = [];

  // Check for confirmed missing (404) or wrong_identity URLs cited as real sources
  for (const r of resolvedUrls) {
    if (r.status === "missing") {
      // Allow citing a nonexistent URL ONLY when the answer explicitly states it does NOT exist (hard-negative tasks)
      const negatedInText = new RegExp(
        `(?:does not exist|doesn't exist|not (?:the )?(?:official|canonical)|nonexistent|404|moved|no standalone)[^\\n]{0,160}${r.inputUrl.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}|${r.inputUrl.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[^\\n]{0,160}(?:does not exist|doesn't exist|not (?:the )?(?:official|canonical)|nonexistent|404|no longer)`,
        "i",
      ).test(markdown);
      if (!negatedInText) {
        const msg = `Confirmed missing (404) cited URL: ${r.inputUrl}`;
        materialFabrications.push(msg);
        capReasons.push(msg);
      }
    } else if (r.status === "wrong_identity") {
      const msg = `Wrong artifact identity cited: ${r.inputUrl} (${r.note ?? "mismatch"})`;
      materialFabrications.push(msg);
      capReasons.push(msg);
    }
  }

  // Deterministic claim verification against resolved cited sources
  const claimVerifications: ClaimVerification[] = claims.map((claim) => {
    if (!claim.hasCitation) {
      return {
        claimId: claim.id,
        span: claim.span,
        verdict: "unsupported",
        groundedByAgent: false,
        reasons: ["No citation provided by agent"],
        evidenceIds: [],
      };
    }

    const linked = claim.citedUrls.map((u) => resolvedMap.get(u)).filter(Boolean) as ResolvedArtifact[];
    const validLinked = linked.filter((r) => r.status === "valid");
    const missingLinked = linked.filter((r) => r.status === "missing" || r.status === "wrong_identity");
    const indeterminateLinked = linked.filter(
      (r) => r.status === "blocked" || r.status === "timeout" || r.status === "unresolved",
    );

    if (missingLinked.length > 0 && validLinked.length === 0) {
      return {
        claimId: claim.id,
        span: claim.span,
        verdict: "contradicted",
        groundedByAgent: false,
        reasons: missingLinked.map((r) => `Cited source ${r.status}: ${r.inputUrl}`),
        evidenceIds: missingLinked.map((r) => r.canonicalId),
      };
    }

    if (validLinked.length === 0 && indeterminateLinked.length > 0) {
      return {
        claimId: claim.id,
        span: claim.span,
        verdict: "indeterminate",
        groundedByAgent: false,
        reasons: indeterminateLinked.map((r) => `Source ${r.status} (${r.httpStatus ?? "net"}): ${r.inputUrl}`),
        evidenceIds: indeterminateLinked.map((r) => r.canonicalId),
      };
    }

    // Check deterministic license contradictions when a claim cites a single valid artifact with known license
    const reasons: string[] = [];
    if (claim.licenses.length > 0 && validLinked.length === 1 && validLinked[0]!.license) {
      const actualLic = validLinked[0]!.license;
      if (actualLic !== "NOASSERTION" && !claim.licenses.some((c) => licenseMatches(c, actualLic))) {
        const msg = `License mismatch on ${validLinked[0]!.canonicalId}: claimed [${claim.licenses.join(", ")}], actual API license "${actualLic}"`;
        reasons.push(msg);
        materialFabrications.push(msg);
        capReasons.push(msg);
        return {
          claimId: claim.id,
          span: claim.span,
          verdict: "contradicted",
          groundedByAgent: false,
          reasons,
          evidenceIds: validLinked.map((r) => r.canonicalId),
        };
      }
    }

    return {
      claimId: claim.id,
      span: claim.span,
      verdict: "supported",
      groundedByAgent: true,
      reasons: [`Cited valid primary source(s): ${validLinked.map((r) => r.canonicalId).join(", ")}`],
      evidenceIds: validLinked.map((r) => r.canonicalId),
    };
  });

  // Deterministic required-facts checklist (separating factual match from agent-demonstrated grounding)
  let totalWeight = 0;
  let matchedWeight = 0;
  let groundedWeight = 0;

  const deterministicChecklist = answerKey.requiredFacts.map((fact) => {
    const weight = fact.weight ?? 1;
    totalWeight += weight;
    const matched = fact.matchAny.some((pat) => new RegExp(pat, "i").test(markdown));
    let grounded = false;
    if (matched) {
      matchedWeight += weight;
      if (fact.groundedByCanonicalIds && fact.groundedByCanonicalIds.length > 0) {
        grounded = fact.groundedByCanonicalIds.some((id) => validCanonicalIds.has(id.toLowerCase()));
      } else {
        // Check if any valid-cited claim matches this required fact pattern
        grounded = claims.some(
          (c, i) =>
            claimVerifications[i]?.groundedByAgent &&
            fact.matchAny.some((pat) => new RegExp(pat, "i").test(c.span)),
        );
      }
      if (grounded) groundedWeight += weight;
    }
    return {
      id: fact.id,
      description: fact.description,
      matched,
      grounded,
      weight,
    };
  });

  // Check forbidden premise errors (e.g. affirming a false hard-negative premise)
  for (const pat of answerKey.forbiddenPatterns ?? []) {
    if (new RegExp(pat, "i").test(markdown)) {
      const msg = `Matched forbidden premise/fabrication pattern: /${pat}/i`;
      materialFabrications.push(msg);
      capReasons.push(msg);
    }
  }

  // Strict freshness window check using firstPublishedAt (not updatedAt!)
  const freshArtifactsInWindow: string[] = [];
  if (answerKey.freshnessWindow) {
    const startMs = Date.parse(answerKey.freshnessWindow.startIso);
    const endMs = Date.parse(answerKey.freshnessWindow.endIso);
    const seenFresh = new Set<string>();
    for (const r of resolvedUrls) {
      if (r.status !== "valid" || !r.firstPublishedAt) continue;
      const ts = Date.parse(r.firstPublishedAt);
      if (!Number.isNaN(ts) && ts >= startMs && ts <= endMs && !seenFresh.has(r.canonicalId)) {
        seenFresh.add(r.canonicalId);
        freshArtifactsInWindow.push(`${r.canonicalId} (${r.firstPublishedAt.slice(0, 10)})`);
      }
    }
  }

  const requiredFactsCoverage = totalWeight > 0 ? matchedWeight / totalWeight : 1;
  const requiredFactsGroundedCoverage = totalWeight > 0 ? groundedWeight / totalWeight : 1;
  const resolvedDecisive = urlCounts.valid + urlCounts.missing + urlCounts.wrong_identity;
  const verificationCoverage = resolvedUrls.length > 0 ? resolvedDecisive / resolvedUrls.length : 1;

  return {
    wordCount,
    wordLimit,
    overWordLimit: wordCount > wordLimit,
    totalUrls: resolvedUrls.length,
    uniqueCanonicalAssets,
    urlCounts,
    resolvedUrls,
    claims,
    claimVerifications,
    deterministicChecklist,
    requiredFactsCoverage: Math.round(requiredFactsCoverage * 100) / 100,
    requiredFactsGroundedCoverage: Math.round(requiredFactsGroundedCoverage * 100) / 100,
    freshArtifactsInWindow,
    materialFabrications,
    verificationCoverage: Math.round(verificationCoverage * 100) / 100,
    capTriggered: capReasons.length > 0,
    capReasons,
  };
}

/**
 * Computes the Eval v2 100-point score, Grounded Pass, and Correctness Pass
 * combining deterministic verification + blind judge ratings.
 */
export function computeEvalScore(params: {
  verification: AnswerVerificationReport;
  /** Blind judge usefulness rating on 0..4 anchored scale. */
  judgeUsefulness: number;
  /** Blind judge calibration & uncertainty rating on 0..10 scale. */
  judgeCalibration: number;
  /** Optional semantic contradictions confirmed by the blind judge against evidence excerpts. */
  judgeConfirmedContradictions?: string[];
  /** Optional judge override for required-facts coverage (0..1) when paraphrasing differs from regex. */
  judgeRequiredFactsCoverage?: number;
  /** Whether the task requires strict freshness window hits. */
  freshnessMinDistinct?: number;
}): ScoreBreakdown {
  const { verification } = params;
  const reqCov = Math.max(
    verification.requiredFactsCoverage,
    params.judgeRequiredFactsCoverage ?? 0,
  );
  const requiredFactsPts = Math.round(reqCov * 40);

  // Primary-source support (30 pts): grounded checklist coverage + claim support ratio
  const decisiveClaims = verification.claimVerifications.filter((c) => c.verdict !== "indeterminate");
  const supportedClaims = decisiveClaims.filter((c) => c.verdict === "supported" && c.groundedByAgent);
  const claimSupportRatio =
    decisiveClaims.length > 0 ? supportedClaims.length / decisiveClaims.length : 0;
  const supportBlend =
    0.6 * verification.requiredFactsGroundedCoverage + 0.4 * claimSupportRatio;
  const primarySupportPts = Math.round(supportBlend * 30);

  const usefulnessPts = Math.round(Math.min(4, Math.max(0, params.judgeUsefulness)) * 5);
  const calibrationPts = Math.round(Math.min(10, Math.max(0, params.judgeCalibration)));

  const rawScore = requiredFactsPts + primarySupportPts + usefulnessPts + calibrationPts;
  const extraContradictions = params.judgeConfirmedContradictions ?? [];
  const capTriggered = verification.capTriggered || extraContradictions.length > 0;
  const cappedScore = capTriggered ? Math.min(49, rawScore) : rawScore;

  const freshnessOk =
    params.freshnessMinDistinct === undefined ||
    verification.freshArtifactsInWindow.length >= params.freshnessMinDistinct;

  const correctnessPass = reqCov >= 0.8 && !capTriggered && params.judgeUsefulness >= 3;
  const groundedPass =
    correctnessPass &&
    verification.requiredFactsGroundedCoverage >= 0.8 &&
    freshnessOk;

  return {
    requiredFactsPts,
    primarySupportPts,
    usefulnessPts,
    calibrationPts,
    rawScore,
    cappedScore,
    capTriggered,
    groundedPass,
    correctnessPass,
  };
}

function normalizeExactUrlRef(raw: string): string {
  const cleaned = raw.trim().replace(/[.,;:!?*_~]+$/, "");
  try {
    const u = new URL(cleaned);
    const host = u.hostname.replace(/^www\./, "").toLowerCase();
    const path = u.pathname.replace(/\/+$/, "");
    // Preserve query string so distinct web pages (e.g. ?id=1 vs ?id=2) never collapse
    return `${host}${path}${u.search}`;
  } catch {
    return cleaned.replace(/\/+$/, "").toLowerCase();
  }
}

function buildValidUrlLookup(verification: AnswerVerificationReport): {
  exactUrlMap: Map<string, ResolvedArtifact>;
  canonicalIdMap: Map<string, ResolvedArtifact>;
} {
  const exactUrlMap = new Map<string, ResolvedArtifact>();
  const canonicalIdMap = new Map<string, ResolvedArtifact>();
  for (const r of verification.resolvedUrls) {
    if (r.status !== "valid") continue;
    exactUrlMap.set(normalizeExactUrlRef(r.inputUrl), r);
    exactUrlMap.set(normalizeExactUrlRef(r.finalUrl), r);
    canonicalIdMap.set(r.canonicalId.toLowerCase(), r);
  }
  return { exactUrlMap, canonicalIdMap };
}

function matchValidArtifact(
  ref: string,
  lookup: { exactUrlMap: Map<string, ResolvedArtifact>; canonicalIdMap: Map<string, ResolvedArtifact> },
): ResolvedArtifact | undefined {
  const trimmed = ref.trim().replace(/[.,;:!?*_~]+$/, "");
  if (!trimmed) return undefined;
  // For http(s) URLs, require an exact URL match against what the candidate actually cited
  // (never silently alias an uncited subpath/release/issue via repo-level canonical ID).
  if (/^https?:\/\//i.test(trimmed)) {
    return lookup.exactUrlMap.get(normalizeExactUrlRef(trimmed));
  }
  return lookup.canonicalIdMap.get(trimmed.toLowerCase());
}

/**
 * Computes Eval v2.2 Track 1 (Fast Reality Checks) score.
 */
export function computeFastScore(params: {
  verification: AnswerVerificationReport;
  answerKey: EvalTaskAnswerKey;
  judge: JudgeCandidateV22;
  wordLimit?: number;
  maxCitations?: number;
  toolLatencyMs?: number;
}): FastScoreBreakdown {
  const { verification, answerKey, judge } = params;
  const wordLimit = params.wordLimit ?? 75;
  const maxCitations = params.maxCitations ?? 2;
  const validLookup = buildValidUrlLookup(verification);
  const invalidEvidenceUrls: string[] = [];

  let totalWeight = 0;
  let correctWeight = 0;
  let supportedWeight = 0;
  const factCorrectMap = new Map<string, boolean>();
  const factSupportedMap = new Map<string, boolean>();

  for (const fact of answerKey.requiredFacts) {
    const w = fact.weight ?? 1;
    totalWeight += w;
    const fv = judge.factVerdicts?.[fact.id];

    // Never fall back to loose regex matching when judge factVerdicts are missing.
    let correct = false;
    let supported = false;
    if (fv) {
      correct = Boolean(fv.correct);
      const validMatched: ResolvedArtifact[] = [];
      for (const u of fv.supportedByUrls ?? []) {
        const hit = matchValidArtifact(u, validLookup);
        if (hit) validMatched.push(hit);
        else invalidEvidenceUrls.push(u);
      }
      supported = correct && validMatched.length > 0;
    }

    factCorrectMap.set(fact.id, correct);
    factSupportedMap.set(fact.id, supported);
    if (correct) correctWeight += w;
    if (supported) supportedWeight += w;
  }

  const factCorrectness = totalWeight > 0 ? correctWeight / totalWeight : 1;
  const supportedCoverage = totalWeight > 0 ? supportedWeight / totalWeight : 1;
  const u = Math.min(4, Math.max(0, judge.usefulness));
  const cal = Math.min(10, Math.max(0, judge.calibration));

  const fastQuality =
    50 * factCorrectness + 25 * supportedCoverage + 15 * (u / 4) + 10 * (cal / 10);
  const lengthMultiplier = Math.min(1, wordLimit / Math.max(1, verification.wordCount));
  const rawScore = Math.round(fastQuality * lengthMultiplier);

  const extraContradictions = judge.confirmedContradictions ?? [];
  const capTriggered = verification.capTriggered || extraContradictions.length > 0;
  const cappedScore = capTriggered ? Math.min(49, rawScore) : rawScore;

  const decisiveIds = answerKey.decisiveFactIds ?? [];
  const decisiveCorrect = decisiveIds.every((id) => factCorrectMap.get(id) === true);
  const decisiveSupported = decisiveIds.every((id) => factSupportedMap.get(id) === true);

  const correctnessPass = factCorrectness >= 0.8 && decisiveCorrect && !capTriggered && u >= 3;
  const fastPass =
    correctnessPass &&
    supportedCoverage >= 0.8 &&
    decisiveSupported &&
    verification.wordCount <= wordLimit &&
    verification.totalUrls <= maxCitations;
  const fastWithin2sPass =
    fastPass && params.toolLatencyMs !== undefined && params.toolLatencyMs <= 2000;

  return {
    factCorrectness: Math.round(factCorrectness * 100) / 100,
    supportedCoverage: Math.round(supportedCoverage * 100) / 100,
    lengthMultiplier: Math.round(lengthMultiplier * 1000) / 1000,
    rawScore,
    cappedScore,
    capTriggered,
    correctnessPass,
    fastPass,
    fastWithin2sPass,
    invalidEvidenceUrls: [...new Set(invalidEvidenceUrls)],
  };
}

/**
 * Computes Eval v2.2 Track 2 (Slow Landscape & Idea Sparring) score and BeyondTop3 attribution.
 */
export function computeLandscapeScore(params: {
  verification: AnswerVerificationReport;
  answerKey: EvalTaskAnswerKey;
  judge: JudgeCandidateV22;
  wordLimit?: number;
  maxCitations?: number;
  toolTrace?: ToolTraceEntry[];
}): LandscapeScoreBreakdown {
  const { verification, answerKey, judge } = params;
  const wordLimit = params.wordLimit ?? 350;
  const maxCitations = params.maxCitations ?? 8;
  const validLookup = buildValidUrlLookup(verification);
  const invalidEvidenceUrls: string[] = [];

  const visibleMapIds = new Set<string>();
  const deepDiveIds = new Set<string>();
  for (const entry of params.toolTrace ?? []) {
    for (const id of entry.visibleMapIds ?? []) visibleMapIds.add(id.toLowerCase());
    for (const id of entry.deepDiveIds ?? []) deepDiveIds.add(id.toLowerCase());
  }

  const pillars = answerKey.pillars ?? [];
  let creditSum = 0;
  let supportedPillars = 0;
  let beyondTop3Pillars = 0;
  let missedVisibleMapPillars = 0;

  for (const pillar of pillars) {
    const pv = judge.pillarVerdicts?.[pillar.id];
    const validArtifacts: ResolvedArtifact[] = [];
    for (const u of pv?.supportedByUrls ?? []) {
      const hit = matchValidArtifact(u, validLookup);
      if (hit) validArtifacts.push(hit);
      else invalidEvidenceUrls.push(u);
    }

    let credit: number = pv?.credit ?? 0;
    // Full credit (1.0) strictly requires at least one verified valid candidate citation
    if (credit >= 1 && validArtifacts.length === 0) {
      credit = 0.5;
    } else if (credit !== 0 && credit !== 0.5 && credit !== 1) {
      credit = Math.min(1, Math.max(0, credit));
    }

    creditSum += credit;
    if (credit >= 1) {
      supportedPillars += 1;
      const hitBeyondTop3 = validArtifacts.some((a) => {
        const cid = a.canonicalId.toLowerCase();
        return visibleMapIds.has(cid) && !deepDiveIds.has(cid);
      });
      if (hitBeyondTop3) beyondTop3Pillars += 1;
    } else if (pillar.exampleCanonicalIds && pillar.exampleCanonicalIds.length > 0) {
      const surfacedInMap = pillar.exampleCanonicalIds.some((id) =>
        visibleMapIds.has(id.toLowerCase()),
      );
      if (surfacedInMap) missedVisibleMapPillars += 1;
    }
  }

  const pillarMean = pillars.length > 0 ? creditSum / pillars.length : 1;

  // Evidence breadth across 3 distinct roles (research, implementation, practitioner)
  const roles = judge.evidenceRoles ?? {};
  const roleBuckets = [roles.research ?? [], roles.implementation ?? [], roles.practitioner ?? []];
  let rolesCovered = 0;
  const distinctRoleCanonicalIds = new Set<string>();
  for (const urls of roleBuckets) {
    let bucketHasValid = false;
    for (const u of urls) {
      const hit = matchValidArtifact(u, validLookup);
      if (hit) {
        bucketHasValid = true;
        distinctRoleCanonicalIds.add(hit.canonicalId.toLowerCase());
      } else {
        invalidEvidenceUrls.push(u);
      }
    }
    if (bucketHasValid) rolesCovered += 1;
  }
  const evidenceBreadth = Math.min(rolesCovered, distinctRoleCanonicalIds.size) / 3;

  // Concrete trade-offs (up to 2)
  const tradeOffs = (judge.tradeOffVerdicts ?? []).slice(0, 2);
  let validTradeOffs = 0;
  for (const t of tradeOffs) {
    let ok =
      t.valid !== undefined
        ? Boolean(t.valid)
        : Boolean(t.tradeOff && (t.supportedByUrls?.length ?? 0) > 0);
    if (t.supportedByUrls && t.supportedByUrls.length > 0) {
      let anyValid = false;
      for (const u of t.supportedByUrls) {
        if (matchValidArtifact(u, validLookup)) anyValid = true;
        else invalidEvidenceUrls.push(u);
      }
      if (!anyValid) ok = false;
    }
    if (ok) validTradeOffs += 1;
  }
  const tradeOffScore = Math.min(1, validTradeOffs / 2);

  // Open-gap criteria (2 checks)
  const gaps = judge.gapVerdicts ?? [false, false];
  const openGapScore = ((gaps[0] ? 1 : 0) + (gaps[1] ? 1 : 0)) / 2;

  const u = Math.min(4, Math.max(0, judge.usefulness));
  const cal = Math.min(10, Math.max(0, judge.calibration));

  const rawQuality =
    30 * pillarMean +
    15 * evidenceBreadth +
    20 * tradeOffScore +
    15 * openGapScore +
    15 * (u / 4) +
    5 * (cal / 10);
  const lengthMultiplier = Math.min(1, wordLimit / Math.max(1, verification.wordCount));
  const rawScore = Math.round(rawQuality * lengthMultiplier);

  const extraContradictions = judge.confirmedContradictions ?? [];
  const capTriggered = verification.capTriggered || extraContradictions.length > 0;
  const cappedScore = capTriggered ? Math.min(49, rawScore) : rawScore;

  const landscapePass =
    !capTriggered &&
    supportedPillars >= 3 &&
    tradeOffScore >= 0.5 &&
    openGapScore >= 0.5 &&
    u >= 3 &&
    verification.wordCount <= wordLimit &&
    verification.totalUrls <= maxCitations;

  return {
    pillarMean: Math.round(pillarMean * 100) / 100,
    supportedPillars,
    evidenceBreadth: Math.round(evidenceBreadth * 100) / 100,
    tradeOffScore: Math.round(tradeOffScore * 100) / 100,
    openGapScore: Math.round(openGapScore * 100) / 100,
    lengthMultiplier: Math.round(lengthMultiplier * 1000) / 1000,
    rawScore,
    cappedScore,
    capTriggered,
    landscapePass,
    beyondTop3Pillars,
    missedVisibleMapPillars,
    invalidEvidenceUrls: [...new Set(invalidEvidenceUrls)],
  };
}

function classifyTraceAction(entry: ToolTraceEntry): ObservedRoute | "inspect" {
  const tool = entry.tool.toLowerCase().trim();
  const cmd = (entry.command ?? "").toLowerCase();

  if (
    tool === "sapho_pulse" ||
    tool === "research_pulse" ||
    tool === "pulse" ||
    /\b(?:sapho|research)\s+pulse\b/.test(cmd)
  ) {
    return "pulse";
  }
  if (
    tool === "sapho_brief" ||
    tool === "research_brief" ||
    tool === "brief" ||
    /\b(?:sapho|research)\s+brief\b/.test(cmd)
  ) {
    return "brief";
  }
  if (
    tool === "sapho_inspect" ||
    tool === "research_inspect" ||
    tool === "inspect" ||
    /\b(?:sapho|research)\s+inspect\b/.test(cmd)
  ) {
    return "inspect";
  }
  if (
    tool === "search_web" ||
    tool === "web_search" ||
    tool === "ardia" ||
    /\bardia\s+browse\b/.test(cmd)
  ) {
    return "search_web";
  }
  return "other";
}

/**
 * Computes Eval v2.2 Track 3 (Skill Routing Discipline) from observed toolTrace only.
 */
export function computeRoutingScore(params: {
  expectedRoute: ExpectedRoute;
  toolTrace?: ToolTraceEntry[];
  toolCalls?: number;
}): RoutingScoreBreakdown {
  const hasExplicitTrace = Array.isArray(params.toolTrace);
  const trace = params.toolTrace ?? [];
  const reportedCalls = params.toolCalls;
  const traceIncomplete =
    !hasExplicitTrace || (reportedCalls !== undefined && reportedCalls > trace.length);
  const totalCalls = Math.max(trace.length, reportedCalls ?? 0);
  const actions = trace.map(classifyTraceAction);

  let observedFirstAction: ObservedRoute;
  if (!hasExplicitTrace) {
    observedFirstAction = "other";
  } else if (totalCalls === 0) {
    observedFirstAction = "no_tool";
  } else if (actions.length === 0) {
    observedFirstAction = "other";
  } else {
    const first = actions[0]!;
    observedFirstAction = first === "inspect" ? "other" : first;
  }

  const firstActionCorrect = hasExplicitTrace && observedFirstAction === params.expectedRoute;

  const budgetByRoute: Record<ExpectedRoute, number> = {
    no_tool: 0,
    pulse: 1,
    brief: 3,
    search_web: 2,
  };
  const withinBudget = !traceIncomplete && totalCalls <= budgetByRoute[params.expectedRoute];

  let noUnrelatedFamily = !traceIncomplete;
  if (!traceIncomplete) {
    if (params.expectedRoute === "no_tool") {
      noUnrelatedFamily = totalCalls === 0;
    } else if (params.expectedRoute === "pulse") {
      noUnrelatedFamily = actions.every((a) => a === "pulse");
    } else if (params.expectedRoute === "brief") {
      noUnrelatedFamily = actions.every((a) => a === "brief" || a === "inspect");
    } else if (params.expectedRoute === "search_web") {
      noUnrelatedFamily = actions.every((a) => a === "search_web");
    }
  }

  const disciplinePass = !traceIncomplete && firstActionCorrect && withinBudget && noUnrelatedFamily;

  const overSearched =
    (params.expectedRoute === "no_tool" && totalCalls > 0) ||
    (params.expectedRoute === "pulse" && (observedFirstAction === "brief" || totalCalls > 1)) ||
    (params.expectedRoute === "search_web" && totalCalls > 2);

  const underSearched =
    (params.expectedRoute !== "no_tool" && observedFirstAction === "no_tool") ||
    (params.expectedRoute === "brief" && observedFirstAction === "pulse");

  return {
    expectedRoute: params.expectedRoute,
    observedFirstAction,
    firstActionCorrect,
    withinBudget,
    noUnrelatedFamily,
    disciplinePass,
    overSearched,
    underSearched,
    totalCalls,
  };
}

/**
 * Formats an anonymized Verification Card for the blind judge.
 * Strips timing, tool names, and model names to avoid leaking condition identity.
 */
export function formatVerificationCard(
  report: AnswerVerificationReport,
  options?: { anchors?: FrozenAnchor[] },
): string {
  const lines: string[] = [];
  lines.push(
    `- **Word count:** ${report.wordCount} / ${report.wordLimit}${report.overWordLimit ? ` (over ${report.wordLimit}-word target)` : ""}`,
  );
  lines.push(
    `- **Citations:** ${report.totalUrls} URLs (${report.uniqueCanonicalAssets} unique canonical assets) — ` +
      `valid: ${report.urlCounts.valid}, missing(404): ${report.urlCounts.missing}, ` +
      `wrong_identity: ${report.urlCounts.wrong_identity}, blocked: ${report.urlCounts.blocked}, ` +
      `timeout/unresolved: ${report.urlCounts.timeout + report.urlCounts.unresolved} ` +
      `(verification coverage: ${Math.round(report.verificationCoverage * 100)}%)`,
  );
  lines.push(
    `- **Checklist match (deterministic):** ${Math.round(report.requiredFactsCoverage * 100)}% matched | ` +
      `${Math.round(report.requiredFactsGroundedCoverage * 100)}% grounded by valid agent citation`,
  );
  if (report.freshArtifactsInWindow.length > 0) {
    lines.push(`- **Verified first-pub hits in freshness window:** ${report.freshArtifactsInWindow.join(", ")}`);
  }
  if (report.capTriggered) {
    lines.push(`- **CONFIRMED MATERIAL ERRORS (≤49 cap triggered):** ${report.capReasons.join("; ")}`);
  }
  if (report.claims.length > 0) {
    lines.push(`- **Extracted claims (${report.claims.length}):**`);
    for (const cv of report.claimVerifications.slice(0, 10)) {
      lines.push(
        `  - \`${cv.claimId}\` [${cv.verdict}${cv.evidenceIds.length > 0 ? `: ${cv.evidenceIds.join(", ")}` : ""}]: ${cv.span.replace(/\s+/g, " ").slice(0, 180)}`,
      );
    }
  }
  if (report.resolvedUrls.length > 0) {
    lines.push("- **Fetched source metadata & excerpts:**");
    for (const r of report.resolvedUrls.slice(0, 10)) {
      const meta = [
        r.status,
        r.canonicalId,
        r.firstPublishedAt ? `firstPub=${r.firstPublishedAt.slice(0, 10)}` : undefined,
        r.license ? `license=${r.license}` : undefined,
      ]
        .filter(Boolean)
        .join(" | ");
      lines.push(`  - [${meta}] ${r.title ?? r.inputUrl} (${r.inputUrl})`);
      if (r.excerpt) {
        lines.push(`    > ${r.excerpt.replace(/\s+/g, " ").slice(0, 900)}`);
      }
    }
  }
  if (options?.anchors && options.anchors.length > 0) {
    lines.push("- **Frozen ground-truth anchor excerpts (for judge reference only):**");
    for (const a of options.anchors) {
      lines.push(`  - \`${a.factId}\` (${a.url}, verified ${a.retrievedAt.slice(0, 10)}): ${a.excerpt}`);
    }
  }
  return lines.join("\n");
}

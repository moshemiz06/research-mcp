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
  sourceType: "github" | "arxiv" | "huggingface" | "npm" | "crates" | "zenodo" | "doi" | "web";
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

export interface EvalTaskAnswerKey {
  requiredFacts: AnswerKeyCheck[];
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
          headers: { "user-agent": "research-mcp-eval/0.2" },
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
        headers: { "user-agent": "research-mcp-eval/0.2" },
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
        cardData?: { license?: string; tags?: string[] };
        tags?: string[];
      };
      const license =
        data.cardData?.license ??
        data.tags?.find((t) => t.startsWith("license:"))?.slice("license:".length);
      const excerpt = `Hugging Face ${apiSection}: ${data.id ?? repoId} (author: ${data.author ?? "unknown"}, license: ${license ?? "unknown"}, downloads: ${data.downloads ?? 0})`;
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
        headers: { "user-agent": "research-mcp-eval/0.2" },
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
        headers: { "user-agent": "research-mcp-eval/0.2" },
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
          repository?: string | null;
          downloads?: number;
        };
        versions?: Array<{ license?: string | null }>;
      };
      const license = data.versions?.[0]?.license ?? undefined;
      const excerpt = `crates.io ${data.crate?.name ?? crateName}: ${data.crate?.description ?? ""} (license: ${license ?? "unknown"}, repo: ${data.crate?.repository ?? "none"})`;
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
        headers: { "user-agent": "research-mcp-eval/0.2" },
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

    // Generic web / DOI fallback
    const res = await fetchImpl(url, {
      method: "GET",
      redirect: "follow",
      headers: { "user-agent": "Mozilla/5.0 research-mcp-eval/0.2" },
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

  for (let i = 0; i < urls.length; i += 8) {
    const batch = urls.slice(i, i + 8);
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

/**
 * Formats an anonymized Verification Card for the blind judge.
 * Strips timing, tool names, and model names to avoid leaking condition identity.
 */
export function formatVerificationCard(report: AnswerVerificationReport): string {
  const lines: string[] = [];
  lines.push(`- **Word count:** ${report.wordCount}${report.overWordLimit ? " (over 300-word target)" : ""}`);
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
  if (report.resolvedUrls.length > 0) {
    lines.push("- **Fetched source metadata & excerpts:**");
    for (const r of report.resolvedUrls.slice(0, 8)) {
      const meta = [
        r.status,
        r.canonicalId,
        r.firstPublishedAt ? `firstPub=${r.firstPublishedAt.slice(0, 10)}` : undefined,
        r.license ? `license=${r.license}` : undefined,
      ]
        .filter(Boolean)
        .join(" | ");
      lines.push(`  - [${meta}] ${r.title ?? r.inputUrl}`);
      if (r.excerpt) {
        lines.push(`    > ${r.excerpt.replace(/\s+/g, " ").slice(0, 260)}`);
      }
    }
  }
  return lines.join("\n");
}

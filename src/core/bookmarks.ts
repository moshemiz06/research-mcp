import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import type { ArtifactKind, ArtifactLink, InspectionResult, SourceId } from "../types.js";
import { fetchJson, formatError, truncateText } from "../utils/http.js";
import {
  classifyUrl,
  dedupeLinks,
  extractLinksAndKeysFromText,
  normalizeArxivId,
  normalizeDoi,
  normalizeGithubRepo,
  normalizeUrl,
} from "../utils/identifiers.js";
import { expandQueryConcepts, tokenizeStemmed } from "../utils/query.js";
import { githubHeaders, resolveGithubToken } from "../sources/github.js";
import { inspectArtifact } from "./inspectors.js";

const execFileAsync = promisify(execFile);

export type BookmarkOrigin = "manual" | "github_star" | "x_bookmark";

export interface SavedBookmark {
  id: string;
  url: string;
  canonicalKeys: string[];
  title: string;
  summary: string;
  kind: ArtifactKind;
  source: SourceId | "web";
  note?: string;
  tags: string[];
  project?: string;
  linkedArtifacts: ArtifactLink[];
  savedAt: string;
  updatedAt: string;
  origin: BookmarkOrigin;
}

export interface BookmarkStore {
  version: 1;
  bookmarks: SavedBookmark[];
}

export interface SaveBookmarkOptions {
  note?: string;
  tags?: string[];
  project?: string;
  title?: string;
  summary?: string;
  kind?: ArtifactKind;
  source?: SourceId | "web";
  linkedArtifacts?: ArtifactLink[];
  canonicalKeys?: string[];
  origin?: BookmarkOrigin;
  enrich?: boolean;
  enrichTimeoutMs?: number;
  storePath?: string;
  inspectFn?: (
    target: string,
    options?: { maxChars?: number; clean?: boolean },
  ) => Promise<InspectionResult>;
}

export interface SaveBookmarkResult {
  bookmark: SavedBookmark;
  created: boolean;
  enriched: boolean;
  warning?: string;
}

export interface BookmarkMatch {
  bookmark: SavedBookmark;
  relevance: number;
  matchedConcepts: number;
  totalConcepts: number;
}

export interface SearchBookmarksOptions {
  query?: string;
  tag?: string;
  tags?: string[];
  project?: string;
  origin?: BookmarkOrigin;
  limit?: number;
  minRelevance?: number;
  storePath?: string;
}

export interface SearchBookmarksResult {
  query?: string;
  totalStored: number;
  matches: BookmarkMatch[];
}

export interface GithubStarredRepo {
  full_name: string;
  html_url: string;
  description: string | null;
  homepage: string | null;
  language: string | null;
  topics?: string[];
  stargazers_count?: number;
  pushed_at?: string;
  updated_at?: string;
}

export interface XBookmarkRow {
  url: string;
  handle: string;
  author: string;
  text: string;
  publishedAt?: string;
  links: string[];
}

export interface SyncBookmarksOptions {
  github?: boolean;
  x?: boolean;
  limit?: number;
  storePath?: string;
  /** Optional test hook for GitHub stars fetching */
  fetchGithubStarsFn?: (limit: number) => Promise<GithubStarredRepo[]>;
  /** Optional test hook for X bookmarks fetching */
  fetchXBookmarksFn?: (limit: number) => Promise<{ rows: XBookmarkRow[]; warning?: string }>;
}

export interface SyncSourceSummary {
  source: "github" | "x";
  fetched: number;
  added: number;
  updated: number;
  warning?: string;
}

export interface SyncBookmarksResult {
  syncedAt: string;
  sources: SyncSourceSummary[];
  totalAdded: number;
  totalUpdated: number;
  totalStored: number;
  warnings: string[];
}

export function defaultDataDir(): string {
  const explicit = process.env.RESEARCH_MCP_DATA_DIR?.trim();
  if (explicit) return explicit;
  const xdgData = process.env.XDG_DATA_HOME?.trim() || join(homedir(), ".local", "share");
  return join(xdgData, "research-mcp");
}

export function defaultBookmarksPath(): string {
  return join(defaultDataDir(), "bookmarks.json");
}

export async function loadBookmarkStore(
  storePath = defaultBookmarksPath(),
): Promise<BookmarkStore> {
  try {
    const raw = await readFile(storePath, "utf8");
    const parsed = JSON.parse(raw) as Partial<BookmarkStore>;
    return {
      version: 1,
      bookmarks: Array.isArray(parsed.bookmarks) ? parsed.bookmarks : [],
    };
  } catch {
    return { version: 1, bookmarks: [] };
  }
}

export async function saveBookmarkStore(
  store: BookmarkStore,
  storePath = defaultBookmarksPath(),
): Promise<void> {
  await mkdir(dirname(storePath), { recursive: true });
  await writeFile(storePath, JSON.stringify(store, null, 2), "utf8");
}

function hashStableId(seed: string): string {
  return `bm:${createHash("sha256").update(seed).digest("hex").slice(0, 12)}`;
}

function normalizeTagList(tags: string[] | undefined): string[] {
  if (!tags || tags.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of tags) {
    const cleaned = raw.trim().replace(/^#/, "");
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
  }
  return out;
}

function mergeTags(existing: string[], incoming: string[]): string[] {
  return normalizeTagList([...existing, ...incoming]);
}

function extractXStatusId(url: string): string | undefined {
  const m = url.match(/^https?:\/\/(?:www\.)?(?:x|twitter)\.com\/[^/]+\/status\/(\d+)/i);
  return m?.[1];
}

interface ResolvedTarget {
  id: string;
  url: string;
  title: string;
  kind: ArtifactKind;
  source: SourceId | "web";
  canonicalKeys: string[];
  linkedArtifacts: ArtifactLink[];
}

export function resolveBookmarkTarget(rawTarget: string): ResolvedTarget {
  const trimmed = rawTarget.trim();
  const keys = new Set<string>();
  const links: ArtifactLink[] = [];

  // 1. GitHub repo (github:owner/repo, URL, or bare owner/repo)
  if (
    /^(?:github:|https?:\/\/(?:www\.)?github\.com\/)/i.test(trimmed) ||
    /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(trimmed)
  ) {
    const slug = normalizeGithubRepo(trimmed);
    if (slug) {
      const url = `https://github.com/${slug}`;
      const id = `github:${slug}`;
      keys.add(id);
      const norm = normalizeUrl(url);
      if (norm) keys.add(`url:${norm}`);
      return {
        id,
        url,
        title: slug,
        kind: "repo",
        source: "github",
        canonicalKeys: [...keys],
        linkedArtifacts: links,
      };
    }
  }

  // 2. Hugging Face paper
  const hfPaper = trimmed.match(
    /^(?:hf:paper:|https?:\/\/(?:www\.)?huggingface\.co\/papers\/)(\d{4}\.\d{4,5})/i,
  );
  if (hfPaper?.[1]) {
    const arxivId = hfPaper[1].toLowerCase();
    const id = `arxiv:${arxivId}`;
    const url = `https://huggingface.co/papers/${arxivId}`;
    keys.add(id);
    const norm = normalizeUrl(url);
    if (norm) keys.add(`url:${norm}`);
    links.push({ type: "arxiv", url: `https://arxiv.org/abs/${arxivId}`, canonicalKey: id });
    return {
      id,
      url,
      title: `arXiv:${arxivId}`,
      kind: "paper",
      source: "huggingface",
      canonicalKeys: [...keys],
      linkedArtifacts: dedupeLinks(links),
    };
  }

  // 3. arXiv paper
  if (
    /^(?:arxiv:|https?:\/\/(?:www\.)?(?:export\.)?arxiv\.org\/)/i.test(trimmed) ||
    /^\d{4}\.\d{4,5}(?:v\d+)?$/.test(trimmed)
  ) {
    const arxivId = normalizeArxivId(trimmed);
    if (arxivId) {
      const id = `arxiv:${arxivId}`;
      const url = `https://arxiv.org/abs/${arxivId}`;
      keys.add(id);
      const norm = normalizeUrl(url);
      if (norm) keys.add(`url:${norm}`);
      return {
        id,
        url,
        title: `arXiv:${arxivId}`,
        kind: "paper",
        source: "arxiv",
        canonicalKeys: [...keys],
        linkedArtifacts: links,
      };
    }
  }

  // 4. Hugging Face model/dataset/space
  const hfPrefixed = trimmed.match(/^hf:(model|dataset|space):([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)$/i);
  if (hfPrefixed?.[1] && hfPrefixed[2]) {
    const kind = hfPrefixed[1].toLowerCase() as "model" | "dataset" | "space";
    const slug = hfPrefixed[2];
    const id = `hf:${kind}:${slug.toLowerCase()}`;
    const url =
      kind === "model"
        ? `https://huggingface.co/${slug}`
        : `https://huggingface.co/${kind}s/${slug}`;
    keys.add(id);
    const norm = normalizeUrl(url);
    if (norm) keys.add(`url:${norm}`);
    return {
      id,
      url,
      title: slug,
      kind,
      source: "huggingface",
      canonicalKeys: [...keys],
      linkedArtifacts: links,
    };
  }

  // 5. OpenReview
  const orMatch = trimmed.match(
    /^(?:openreview:|https?:\/\/(?:www\.)?openreview\.net\/forum\?id=)([A-Za-z0-9_-]+)/i,
  );
  if (orMatch?.[1]) {
    const id = `openreview:${orMatch[1]}`;
    const url = `https://openreview.net/forum?id=${orMatch[1]}`;
    keys.add(id);
    const norm = normalizeUrl(url);
    if (norm) keys.add(`url:${norm}`);
    return {
      id,
      url,
      title: id,
      kind: "paper",
      source: "openreview",
      canonicalKeys: [...keys],
      linkedArtifacts: links,
    };
  }

  // 6. Hacker News
  const hnMatch = trimmed.match(
    /^(?:hn:|https?:\/\/news\.ycombinator\.com\/item\?id=)(\d+)/i,
  );
  if (hnMatch?.[1]) {
    const id = `hn:${hnMatch[1]}`;
    const url = `https://news.ycombinator.com/item?id=${hnMatch[1]}`;
    keys.add(id);
    const norm = normalizeUrl(url);
    if (norm) keys.add(`url:${norm}`);
    return {
      id,
      url,
      title: `Hacker News #${hnMatch[1]}`,
      kind: "discussion",
      source: "hackernews",
      canonicalKeys: [...keys],
      linkedArtifacts: links,
    };
  }

  // 7. DOI
  if (/^(?:doi:|https?:\/\/(?:dx\.)?doi\.org\/|10\.\d{4,9}\/)/i.test(trimmed)) {
    const doi = normalizeDoi(trimmed);
    if (doi) {
      const id = `doi:${doi}`;
      const url = `https://doi.org/${doi}`;
      keys.add(id);
      const arxivFromDoi = normalizeArxivId(doi);
      if (arxivFromDoi) keys.add(`arxiv:${arxivFromDoi}`);
      const norm = normalizeUrl(url);
      if (norm) keys.add(`url:${norm}`);
      return {
        id,
        url,
        title: `DOI ${doi}`,
        kind: "paper",
        source: "openalex",
        canonicalKeys: [...keys],
        linkedArtifacts: links,
      };
    }
  }

  // 8. Generic HTTP/HTTPS URL (including X/Twitter, HF URLs, blogs, etc.)
  if (/^https?:\/\//i.test(trimmed)) {
    const classified = classifyUrl(trimmed);
    for (const k of classified.canonicalKeys) keys.add(k);
    const norm = normalizeUrl(trimmed);
    if (norm) keys.add(`url:${norm}`);

    const xStatusId = extractXStatusId(trimmed);
    if (xStatusId) {
      const xKey = `x:${xStatusId}`;
      keys.add(xKey);
      return {
        id: xKey,
        url: trimmed,
        title: trimmed.replace(/^https?:\/\/(?:www\.)?/i, ""),
        kind: "post",
        source: "x",
        canonicalKeys: [...keys],
        linkedArtifacts: links,
      };
    }

    const strongKey = classified.canonicalKeys.find(
      (k) =>
        k.startsWith("github:") ||
        k.startsWith("arxiv:") ||
        k.startsWith("hf:") ||
        k.startsWith("openreview:") ||
        k.startsWith("doi:"),
    );

    const kind: ArtifactKind =
      classified.link.type === "github"
        ? "repo"
        : classified.link.type === "arxiv" ||
            classified.link.type === "openreview" ||
            classified.link.type === "doi" ||
            classified.link.type === "pdf"
          ? "paper"
          : classified.link.type === "huggingface"
            ? strongKey?.startsWith("hf:dataset:")
              ? "dataset"
              : strongKey?.startsWith("hf:space:")
                ? "space"
                : "model"
            : "webpage";

    const source: SourceId | "web" =
      classified.link.type === "github"
        ? "github"
        : classified.link.type === "arxiv"
          ? "arxiv"
          : classified.link.type === "huggingface"
            ? "huggingface"
            : classified.link.type === "openreview"
              ? "openreview"
              : "web";

    let fallbackTitle = trimmed;
    try {
      const u = new URL(trimmed);
      fallbackTitle = `${u.hostname.replace(/^www\./, "")}${u.pathname === "/" ? "" : u.pathname}`;
    } catch {
      // keep raw
    }

    return {
      id: strongKey ?? hashStableId(norm ?? trimmed.toLowerCase()),
      url: classified.link.url || trimmed,
      title: fallbackTitle,
      kind,
      source,
      canonicalKeys: [...keys],
      linkedArtifacts: links,
    };
  }

  // Fallback for arbitrary canonical ID or slug
  const stableId = trimmed.includes(":") ? trimmed.toLowerCase() : hashStableId(trimmed.toLowerCase());
  keys.add(stableId);
  return {
    id: stableId,
    url: trimmed,
    title: trimmed,
    kind: "webpage",
    source: "web",
    canonicalKeys: [...keys],
    linkedArtifacts: links,
  };
}

function findMatchingBookmarkIndex(
  bookmarks: SavedBookmark[],
  candidate: { id: string; url: string; canonicalKeys: string[] },
): number {
  const idLower = candidate.id.toLowerCase();
  const normCandidateUrl = normalizeUrl(candidate.url);
  const candidateKeys = new Set(candidate.canonicalKeys.map((k) => k.toLowerCase()));
  candidateKeys.add(idLower);
  if (normCandidateUrl) candidateKeys.add(`url:${normCandidateUrl}`);

  return bookmarks.findIndex((b) => {
    if (b.id.toLowerCase() === idLower) return true;
    const normExistingUrl = normalizeUrl(b.url);
    if (normCandidateUrl && normExistingUrl && normCandidateUrl === normExistingUrl) return true;
    for (const k of b.canonicalKeys) {
      if (candidateKeys.has(k.toLowerCase())) return true;
    }
    return false;
  });
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`enrichment timed out after ${timeoutMs}ms`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function summarizeInspection(inspection: InspectionResult): string {
  if (inspection.summary?.trim()) {
    return truncateText(inspection.summary.trim(), 500);
  }
  for (const sec of inspection.sections) {
    const text = sec.content.replace(/\s+/g, " ").trim();
    if (text.length > 20) {
      return truncateText(text, 500);
    }
  }
  return "";
}

function filterLinkedArtifacts(links: ArtifactLink[], selfUrl: string): ArtifactLink[] {
  const normSelf = normalizeUrl(selfUrl);
  const filtered = links.filter((l) => {
    const normLink = normalizeUrl(l.url);
    if (normSelf && normLink && normSelf === normLink) return false;
    return true;
  });
  return dedupeLinks(filtered);
}

/**
 * Upserts a bookmark into an already-loaded BookmarkStore (in memory).
 */
function upsertBookmarkInStore(
  store: BookmarkStore,
  incoming: {
    id: string;
    url: string;
    canonicalKeys: string[];
    title: string;
    summary: string;
    kind: ArtifactKind;
    source: SourceId | "web";
    note?: string;
    tags: string[];
    project?: string;
    linkedArtifacts: ArtifactLink[];
    origin: BookmarkOrigin;
  },
  nowIso: string,
): { bookmark: SavedBookmark; created: boolean } {
  const idx = findMatchingBookmarkIndex(store.bookmarks, incoming);
  const isAutomated = incoming.origin !== "manual";

  if (idx !== -1) {
    const existing = store.bookmarks[idx]!;
    const mergedKeys = [...new Set([...existing.canonicalKeys, ...incoming.canonicalKeys])];
    const mergedLinks = filterLinkedArtifacts(
      [...existing.linkedArtifacts, ...incoming.linkedArtifacts],
      incoming.url || existing.url,
    );
    const mergedTags = mergeTags(existing.tags, incoming.tags);

    // Automated syncs NEVER overwrite human notes or project tags.
    const nextNote = isAutomated
      ? existing.note
      : incoming.note?.trim()
        ? incoming.note.trim()
        : existing.note;
    const nextProject = isAutomated
      ? existing.project
      : incoming.project?.trim()
        ? incoming.project.trim()
        : existing.project;

    // Preserve manual origin if the user explicitly saved it before a sync saw it
    const nextOrigin: BookmarkOrigin =
      existing.origin === "manual" && isAutomated ? "manual" : incoming.origin;

    // Prefer richer title/summary if incoming is more informative
    const nextTitle =
      incoming.title && incoming.title !== incoming.url && incoming.title.length >= existing.title.length
        ? incoming.title
        : existing.title || incoming.title;
    const nextSummary =
      incoming.summary && incoming.summary.length > existing.summary.length
        ? incoming.summary
        : existing.summary || incoming.summary;

    const updated: SavedBookmark = {
      ...existing,
      url: incoming.url || existing.url,
      canonicalKeys: mergedKeys,
      title: nextTitle,
      summary: nextSummary,
      kind: existing.kind === "webpage" && incoming.kind !== "webpage" ? incoming.kind : existing.kind,
      source: existing.source === "web" && incoming.source !== "web" ? incoming.source : existing.source,
      note: nextNote,
      tags: mergedTags,
      project: nextProject,
      linkedArtifacts: mergedLinks,
      updatedAt: nowIso,
      origin: nextOrigin,
    };

    store.bookmarks[idx] = updated;
    return { bookmark: updated, created: false };
  }

  const createdBookmark: SavedBookmark = {
    id: incoming.id,
    url: incoming.url,
    canonicalKeys: [...new Set(incoming.canonicalKeys)],
    title: incoming.title,
    summary: incoming.summary,
    kind: incoming.kind,
    source: incoming.source,
    ...(incoming.note?.trim() ? { note: incoming.note.trim() } : {}),
    tags: normalizeTagList(incoming.tags),
    ...(incoming.project?.trim() ? { project: incoming.project.trim() } : {}),
    linkedArtifacts: filterLinkedArtifacts(incoming.linkedArtifacts, incoming.url),
    savedAt: nowIso,
    updatedAt: nowIso,
    origin: incoming.origin,
  };

  store.bookmarks.push(createdBookmark);
  return { bookmark: createdBookmark, created: true };
}

export async function saveBookmark(
  target: string,
  options: SaveBookmarkOptions = {},
): Promise<SaveBookmarkResult> {
  const trimmed = target.trim();
  if (!trimmed) {
    throw new Error("A URL or canonical artifact ID is required to save a bookmark.");
  }

  const storePath = options.storePath ?? defaultBookmarksPath();
  const origin: BookmarkOrigin = options.origin ?? "manual";
  const shouldEnrich = options.enrich ?? true;
  const timeoutMs = options.enrichTimeoutMs ?? 10_000;
  const inspectFn = options.inspectFn ?? inspectArtifact;

  const resolved = resolveBookmarkTarget(trimmed);
  let url = resolved.url;
  let title = options.title?.trim() || resolved.title;
  let summary = options.summary?.trim() || "";
  let kind: ArtifactKind = options.kind ?? resolved.kind;
  let source: SourceId | "web" = options.source ?? resolved.source;
  const canonicalKeys = new Set<string>([...resolved.canonicalKeys, ...(options.canonicalKeys ?? [])]);
  const linkedArtifacts: ArtifactLink[] = [
    ...resolved.linkedArtifacts,
    ...(options.linkedArtifacts ?? []),
  ];
  let tags = normalizeTagList(options.tags);

  let enriched = false;
  let warning: string | undefined;

  if (shouldEnrich) {
    try {
      const inspected = await withTimeout(
        inspectFn(trimmed, { maxChars: 2500, clean: true }),
        timeoutMs,
      );
      enriched = true;
      url = inspected.url || url;
      if (!options.title?.trim() && inspected.title?.trim()) {
        title = inspected.title.trim();
      }
      if (!options.summary?.trim()) {
        summary = summarizeInspection(inspected) || summary;
      }
      kind = inspected.kind || kind;
      source = inspected.source || source;
      for (const k of inspected.canonicalKeys) canonicalKeys.add(k);
      linkedArtifacts.push(...inspected.links);
      if (inspected.tags && inspected.tags.length > 0) {
        tags = mergeTags(tags, inspected.tags.slice(0, 6));
      }
      const normInspected = normalizeUrl(url);
      if (normInspected) canonicalKeys.add(`url:${normInspected}`);
    } catch (err) {
      warning = `Enrichment skipped (${formatError(err)}); saved with basic metadata.`;
    }
  }

  // Also extract any GitHub/arXiv/HF/DOI links mentioned in the human note or summary
  const textLinks = extractLinksAndKeysFromText(`${options.note ?? ""}\n${summary}`);
  linkedArtifacts.push(...textLinks.links);
  for (const k of textLinks.canonicalKeys) canonicalKeys.add(k);

  // Prefer a strong canonical ID if enrichment discovered one for a generic URL
  let id = resolved.id;
  if (id.startsWith("bm:")) {
    const strongKey = [...canonicalKeys].find(
      (k) =>
        k.startsWith("github:") ||
        k.startsWith("arxiv:") ||
        k.startsWith("hf:") ||
        k.startsWith("openreview:") ||
        k.startsWith("doi:"),
    );
    if (strongKey) id = strongKey;
  }

  const store = await loadBookmarkStore(storePath);
  const nowIso = new Date().toISOString();
  const { bookmark, created } = upsertBookmarkInStore(
    store,
    {
      id,
      url,
      canonicalKeys: [...canonicalKeys],
      title,
      summary,
      kind,
      source,
      note: options.note,
      tags,
      project: options.project,
      linkedArtifacts,
      origin,
    },
    nowIso,
  );

  await saveBookmarkStore(store, storePath);
  return { bookmark, created, enriched, warning };
}

export async function removeBookmark(
  idOrUrl: string,
  storePath = defaultBookmarksPath(),
): Promise<SavedBookmark | undefined> {
  const trimmed = idOrUrl.trim();
  if (!trimmed) return undefined;

  const store = await loadBookmarkStore(storePath);
  const resolved = resolveBookmarkTarget(trimmed);
  const needleLower = trimmed.toLowerCase();

  let idx = store.bookmarks.findIndex(
    (b) => b.id.toLowerCase() === needleLower || b.url.toLowerCase() === needleLower,
  );
  if (idx === -1) {
    idx = findMatchingBookmarkIndex(store.bookmarks, resolved);
  }
  if (idx === -1) return undefined;

  const [removed] = store.bookmarks.splice(idx, 1);
  await saveBookmarkStore(store, storePath);
  return removed;
}

function scoreBookmarkQuery(
  bookmark: SavedBookmark,
  query: string,
  conceptGroups: Array<Set<string>>,
): { relevance: number; matchedConcepts: number; totalConcepts: number } {
  const rawNeedle = query.trim().toLowerCase();
  if (!rawNeedle) {
    return { relevance: 1, matchedConcepts: 0, totalConcepts: 0 };
  }

  // Exact ID / canonical key / URL substring match (e.g., searching "2511.15755" or "owner/repo")
  const directFields = [
    bookmark.id.toLowerCase(),
    bookmark.url.toLowerCase(),
    ...bookmark.canonicalKeys.map((k) => k.toLowerCase()),
    ...bookmark.linkedArtifacts.map((l) => l.url.toLowerCase()),
  ];
  const hasDirectIdMatch =
    rawNeedle.length >= 4 &&
    !rawNeedle.includes(" ") &&
    directFields.some((f) => f.includes(rawNeedle));

  if (conceptGroups.length === 0) {
    const fallbackHay = `${bookmark.title} ${bookmark.summary} ${bookmark.note ?? ""} ${bookmark.tags.join(" ")} ${bookmark.project ?? ""} ${bookmark.url}`.toLowerCase();
    return fallbackHay.includes(rawNeedle)
      ? { relevance: 0.9, matchedConcepts: 1, totalConcepts: 1 }
      : { relevance: 0, matchedConcepts: 0, totalConcepts: 1 };
  }

  const titleTokens = tokenizeStemmed(bookmark.title);
  const tagProjectTokens = tokenizeStemmed(`${bookmark.tags.join(" ")} ${bookmark.project ?? ""}`);
  const noteTokens = tokenizeStemmed(bookmark.note ?? "");
  const summaryTokens = tokenizeStemmed(bookmark.summary);
  const linkTokens = tokenizeStemmed(
    [
      bookmark.url,
      bookmark.id,
      ...bookmark.canonicalKeys,
      ...bookmark.linkedArtifacts.map((l) => `${l.url} ${l.label ?? ""} ${l.canonicalKey ?? ""}`),
    ].join(" "),
  );

  let weightedScore = 0;
  let matchedConcepts = 0;

  for (const group of conceptGroups) {
    let bestWeight = 0;
    for (const variant of group) {
      if (titleTokens.has(variant)) {
        bestWeight = Math.max(bestWeight, 1.0);
        break;
      }
      if (tagProjectTokens.has(variant)) {
        bestWeight = Math.max(bestWeight, 0.95);
      }
      if (noteTokens.has(variant)) {
        bestWeight = Math.max(bestWeight, 0.9);
      }
      if (summaryTokens.has(variant)) {
        bestWeight = Math.max(bestWeight, 0.65);
      }
      if (linkTokens.has(variant)) {
        bestWeight = Math.max(bestWeight, 0.55);
      }
    }
    if (bestWeight > 0) {
      matchedConcepts += 1;
      weightedScore += bestWeight;
    }
  }

  let relevance = weightedScore / conceptGroups.length;
  if (hasDirectIdMatch) {
    relevance = Math.max(relevance, 0.95);
    matchedConcepts = Math.max(matchedConcepts, conceptGroups.length);
  }

  return {
    relevance: Math.min(1, Math.round(relevance * 100) / 100),
    matchedConcepts,
    totalConcepts: conceptGroups.length,
  };
}

export async function searchBookmarks(
  options: SearchBookmarksOptions = {},
): Promise<SearchBookmarksResult> {
  const storePath = options.storePath ?? defaultBookmarksPath();
  const store = await loadBookmarkStore(storePath);
  const limit = Math.min(Math.max(options.limit ?? 20, 1), 100);
  const query = options.query?.trim() || undefined;

  const filterTags = normalizeTagList([
    ...(options.tag ? [options.tag] : []),
    ...(options.tags ?? []),
  ]).map((t) => t.toLowerCase());
  const filterProject = options.project?.trim().toLowerCase();
  const filterOrigin = options.origin;

  const filtered = store.bookmarks.filter((b) => {
    if (filterOrigin && b.origin !== filterOrigin) return false;
    if (filterProject && (b.project ?? "").toLowerCase() !== filterProject) return false;
    if (filterTags.length > 0) {
      const bTags = new Set(b.tags.map((t) => t.toLowerCase()));
      for (const reqTag of filterTags) {
        if (!bTags.has(reqTag)) return false;
      }
    }
    return true;
  });

  if (!query) {
    const sorted = [...filtered].sort(
      (a, b) => (Date.parse(b.updatedAt || b.savedAt) || 0) - (Date.parse(a.updatedAt || a.savedAt) || 0),
    );
    return {
      totalStored: store.bookmarks.length,
      matches: sorted.slice(0, limit).map((bookmark) => ({
        bookmark,
        relevance: 1,
        matchedConcepts: 0,
        totalConcepts: 0,
      })),
    };
  }

  const conceptGroups = expandQueryConcepts(query);
  const minRel = options.minRelevance ?? 0.2;
  const scored: BookmarkMatch[] = [];

  for (const bookmark of filtered) {
    const { relevance, matchedConcepts, totalConcepts } = scoreBookmarkQuery(
      bookmark,
      query,
      conceptGroups,
    );
    if (relevance >= minRel) {
      scored.push({ bookmark, relevance, matchedConcepts, totalConcepts });
    }
  }

  scored.sort((a, b) => {
    if (b.relevance !== a.relevance) return b.relevance - a.relevance;
    return (
      (Date.parse(b.bookmark.updatedAt || b.bookmark.savedAt) || 0) -
      (Date.parse(a.bookmark.updatedAt || a.bookmark.savedAt) || 0)
    );
  });

  return {
    query,
    totalStored: store.bookmarks.length,
    matches: scored.slice(0, limit),
  };
}

/**
 * Strictly relevance-gated lookup for surfacing matching saved bookmarks
 * inside `research search` / `research brief`. Designed for zero noise:
 * off-topic bookmarks must never leak into unrelated research queries.
 */
export async function findRelevantBookmarks(
  query: string,
  options: { limit?: number; storePath?: string } = {},
): Promise<BookmarkMatch[]> {
  const trimmed = query.trim();
  if (!trimmed) return [];

  const limit = Math.min(Math.max(options.limit ?? 3, 1), 5);
  const conceptGroups = expandQueryConcepts(trimmed);
  const minRelevance = conceptGroups.length >= 2 ? 0.62 : 0.78;

  const res = await searchBookmarks({
    query: trimmed,
    limit: limit * 2,
    minRelevance,
    storePath: options.storePath,
  });

  return res.matches
    .filter((m) => {
      if (m.totalConcepts >= 2) {
        return m.matchedConcepts >= 2 && m.relevance >= 0.62;
      }
      return m.relevance >= 0.78;
    })
    .slice(0, limit);
}

async function fetchGithubStarredRepos(limit: number): Promise<GithubStarredRepo[]> {
  const { token } = await resolveGithubToken();
  if (!token) {
    throw new Error(
      "GitHub stars sync requires authentication. Set GITHUB_TOKEN or run `gh auth login`.",
    );
  }
  const headers = await githubHeaders();
  const collected: GithubStarredRepo[] = [];
  const perPage = Math.min(100, Math.max(limit, 1));
  const maxPages = Math.ceil(limit / perPage);

  for (let page = 1; page <= maxPages && collected.length < limit; page++) {
    const url = `https://api.github.com/user/starred?per_page=${perPage}&page=${page}`;
    const batch = await fetchJson<GithubStarredRepo[]>(url, {
      headers,
      timeoutMs: 15_000,
    });
    if (!Array.isArray(batch) || batch.length === 0) break;
    collected.push(...batch);
    if (batch.length < perPage) break;
  }

  return collected.slice(0, limit);
}

function unwrapArdiaJson<T>(stdout: string): T {
  const cleaned = stdout
    .replace(/^<<<UNTRUSTED_PAGE_CONTENT[^>]*>>>.*$/gm, "")
    .replace(/^<<<END_UNTRUSTED_PAGE_CONTENT>>>.*$/gm, "")
    .trim();
  const parsed = JSON.parse(cleaned) as T | { result?: T };
  if (
    parsed &&
    typeof parsed === "object" &&
    "result" in parsed &&
    (parsed as { result?: T }).result !== undefined
  ) {
    return (parsed as { result: T }).result;
  }
  return parsed as T;
}

async function hasArdiaBinary(): Promise<boolean> {
  try {
    await execFileAsync("which", ["ardia"], { timeout: 2000 });
    return true;
  } catch {
    return false;
  }
}

async function fetchXBookmarksViaArdia(
  limit: number,
): Promise<{ rows: XBookmarkRow[]; warning?: string }> {
  const enabled =
    process.env.RESEARCH_MCP_ENABLE_ARDIA === "1" ||
    process.env.RESEARCH_MCP_ENABLE_ARDIA?.toLowerCase() === "true";
  if (!enabled) {
    return {
      rows: [],
      warning:
        "X bookmarks sync is opt-in. Set RESEARCH_MCP_ENABLE_ARDIA=1 to read https://x.com/i/bookmarks in an isolated background Ardia tab.",
    };
  }

  if (!(await hasArdiaBinary())) {
    return {
      rows: [],
      warning: "Ardia CLI not found on PATH; skipping X bookmarks sync.",
    };
  }

  const sessionDir = await mkdtemp(join(tmpdir(), "research-mcp-x-bookmarks-"));
  const maxItems = Math.min(Math.max(limit, 1), 100);

  const script = `
await page.goto('https://x.com/i/bookmarks', { waitUntil: 'domcontentloaded' });
await new Promise(r => setTimeout(r, 1500));
const gate = await page.evaluate(() => {
  const url = location.href;
  const text = (document.body?.innerText || '').slice(0, 1000);
  if (/\\/login|\\/i\\/flow\\/login|onboarding/i.test(url)) {
    return { blocked: 'X bookmarks require login in Ardia (' + url + '). Sign in to x.com in Ardia first.' };
  }
  if (/verify you are human|captcha|turnstile|cloudflare|suspicious login|confirm your identity/i.test(text)) {
    return { blocked: 'X presented a verification/CAPTCHA gate; stopped without bypassing.' };
  }
  return { blocked: null };
});
if (gate.blocked) return { blocked: gate.blocked, rows: [] };

try {
  await page.waitForSelector('article[data-testid="tweet"]', { timeout: 10000 });
} catch {
  return { blocked: null, rows: [] };
}

const collected = new Map();
const maxItems = ${maxItems};
for (let step = 0; step < 6 && collected.size < maxItems; step++) {
  const batch = await page.$$eval('article[data-testid="tweet"]', (articles) => {
    const out = [];
    for (const art of articles) {
      const timeEl = art.querySelector('time');
      const statusLink = timeEl?.closest('a')?.getAttribute('href') || '';
      const textEl = art.querySelector('[data-testid="tweetText"]');
      const text = textEl ? textEl.innerText.trim() : '';
      const userNameEl = art.querySelector('[data-testid="User-Name"]');
      const userSpans = userNameEl
        ? Array.from(userNameEl.querySelectorAll('span')).map(s => s.innerText.trim()).filter(Boolean)
        : [];
      const handle = userSpans.find(s => s.startsWith('@')) || '';
      const author = userSpans.find(s => !s.startsWith('@') && s !== '·') || handle;
      const links = Array.from(art.querySelectorAll('a[href]'))
        .map(a => a.getAttribute('href') || '')
        .filter(h => h.startsWith('http://') || h.startsWith('https://'));
      const url = statusLink ? ('https://x.com' + statusLink) : '';
      if (url && (text || links.length > 0)) {
        out.push({
          url,
          handle: handle.replace(/^@/, ''),
          author,
          text,
          publishedAt: timeEl?.getAttribute('datetime') || undefined,
          links,
        });
      }
    }
    return out;
  });
  const before = collected.size;
  for (const row of batch) {
    if (!collected.has(row.url)) {
      collected.set(row.url, row);
      if (collected.size >= maxItems) break;
    }
  }
  if (collected.size >= maxItems || (step > 0 && collected.size === before)) break;
  await page.evaluate(() => window.scrollBy(0, window.innerHeight * 2));
  await new Promise(r => setTimeout(r, 900));
}
return { blocked: null, rows: Array.from(collected.values()).slice(0, maxItems) };
`;

  try {
    // Open isolated background tab (NEVER --show, NEVER --here)
    await execFileAsync("ardia", ["browse", "open", "about:blank", "--no-changes"], {
      cwd: sessionDir,
      timeout: 12_000,
    });
    await execFileAsync(
      "ardia",
      ["browse", "cdp", "Emulation.setFocusEmulationEnabled", "--param", "enabled:=true"],
      { cwd: sessionDir, timeout: 5_000 },
    ).catch(() => undefined);

    const { stdout } = await execFileAsync("ardia", ["browse", "script", "--json", script], {
      cwd: sessionDir,
      timeout: 45_000,
    });

    const parsed = unwrapArdiaJson<{ blocked?: string | null; rows?: XBookmarkRow[] }>(stdout);
    if (parsed?.blocked) {
      return { rows: [], warning: parsed.blocked };
    }
    return { rows: Array.isArray(parsed?.rows) ? parsed.rows : [] };
  } catch (err) {
    return {
      rows: [],
      warning: `X bookmarks sync failed: ${formatError(err)}`,
    };
  } finally {
    await execFileAsync("ardia", ["browse", "close"], { cwd: sessionDir, timeout: 5_000 }).catch(
      () => undefined,
    );
    await rm(sessionDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function syncBookmarks(
  options: SyncBookmarksOptions = {},
): Promise<SyncBookmarksResult> {
  const storePath = options.storePath ?? defaultBookmarksPath();
  const limit = Math.min(Math.max(options.limit ?? 100, 1), 500);
  const runGithub = options.github ?? (!options.x ? true : false);
  const runX = Boolean(options.x);

  const store = await loadBookmarkStore(storePath);
  const nowIso = new Date().toISOString();
  const sources: SyncSourceSummary[] = [];
  const warnings: string[] = [];
  let totalAdded = 0;
  let totalUpdated = 0;

  if (runGithub) {
    const summary: SyncSourceSummary = { source: "github", fetched: 0, added: 0, updated: 0 };
    try {
      const repos = options.fetchGithubStarsFn
        ? await options.fetchGithubStarsFn(limit)
        : await fetchGithubStarredRepos(limit);
      summary.fetched = repos.length;

      for (const repo of repos) {
        const slug = normalizeGithubRepo(repo.full_name) ?? repo.full_name.toLowerCase();
        const canonicalKeys = new Set<string>([`github:${slug}`]);
        const normUrl = normalizeUrl(repo.html_url);
        if (normUrl) canonicalKeys.add(`url:${normUrl}`);

        const linkedArtifacts: ArtifactLink[] = [];
        if (repo.homepage && /^https?:\/\//i.test(repo.homepage)) {
          const classified = classifyUrl(repo.homepage);
          linkedArtifacts.push({
            ...classified.link,
            type: classified.link.type === "other" ? "homepage" : classified.link.type,
          });
          for (const k of classified.canonicalKeys) canonicalKeys.add(k);
        }
        if (repo.description) {
          const extracted = extractLinksAndKeysFromText(repo.description);
          linkedArtifacts.push(...extracted.links);
          for (const k of extracted.canonicalKeys) canonicalKeys.add(k);
        }

        const tags = normalizeTagList([
          ...(repo.language ? [repo.language] : []),
          ...(repo.topics ?? []).slice(0, 8),
        ]);

        const { created } = upsertBookmarkInStore(
          store,
          {
            id: `github:${slug}`,
            url: repo.html_url,
            canonicalKeys: [...canonicalKeys],
            title: repo.full_name,
            summary: truncateText(repo.description ?? "", 500),
            kind: "repo",
            source: "github",
            tags,
            linkedArtifacts,
            origin: "github_star",
          },
          nowIso,
        );
        if (created) {
          summary.added += 1;
          totalAdded += 1;
        } else {
          summary.updated += 1;
          totalUpdated += 1;
        }
      }
    } catch (err) {
      const msg = formatError(err);
      summary.warning = msg;
      warnings.push(`github: ${msg}`);
    }
    sources.push(summary);
  }

  if (runX) {
    const summary: SyncSourceSummary = { source: "x", fetched: 0, added: 0, updated: 0 };
    try {
      const res = options.fetchXBookmarksFn
        ? await options.fetchXBookmarksFn(limit)
        : await fetchXBookmarksViaArdia(limit);
      if (res.warning) {
        summary.warning = res.warning;
        warnings.push(`x: ${res.warning}`);
      }
      summary.fetched = res.rows.length;

      for (const row of res.rows) {
        const handle = row.handle.replace(/^@/, "").trim() || "unknown";
        const statusId = extractXStatusId(row.url);
        const id = statusId ? `x:${statusId}` : hashStableId(normalizeUrl(row.url) ?? row.url);
        const canonicalKeys = new Set<string>([id]);
        const normUrl = normalizeUrl(row.url);
        if (normUrl) canonicalKeys.add(`url:${normUrl}`);

        const linkedArtifacts: ArtifactLink[] = [];
        for (const rawLink of row.links ?? []) {
          if (!/^https?:\/\/(?:x|twitter|t\.co)\b/i.test(rawLink)) {
            const classified = classifyUrl(rawLink);
            linkedArtifacts.push(classified.link);
            for (const k of classified.canonicalKeys) canonicalKeys.add(k);
          }
        }
        const extracted = extractLinksAndKeysFromText(row.text);
        linkedArtifacts.push(...extracted.links);
        for (const k of extracted.canonicalKeys) canonicalKeys.add(k);

        const firstLine = row.text.split("\n")[0]?.trim() || row.url;
        const title = `${truncateText(firstLine, 95)} — @${handle}`;

        const { created } = upsertBookmarkInStore(
          store,
          {
            id,
            url: row.url,
            canonicalKeys: [...canonicalKeys],
            title,
            summary: truncateText(row.text, 550),
            kind: "post",
            source: "x",
            tags: ["x"],
            linkedArtifacts,
            origin: "x_bookmark",
          },
          nowIso,
        );
        if (created) {
          summary.added += 1;
          totalAdded += 1;
        } else {
          summary.updated += 1;
          totalUpdated += 1;
        }
      }
    } catch (err) {
      const msg = formatError(err);
      summary.warning = msg;
      warnings.push(`x: ${msg}`);
    }
    sources.push(summary);
  }

  if (totalAdded > 0 || totalUpdated > 0) {
    await saveBookmarkStore(store, storePath);
  }

  return {
    syncedAt: nowIso,
    sources,
    totalAdded,
    totalUpdated,
    totalStored: store.bookmarks.length,
    warnings,
  };
}

import { execFile } from "node:child_process";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type {
  AdapterStatus,
  ArtifactLink,
  InspectionResult,
  ResearchArtifact,
  SearchQuery,
  SourceAdapter,
  SourceSearchResult,
} from "../types.js";
import { formatError, truncateText } from "../utils/http.js";
import { dedupeLinks, extractLinksAndKeysFromText } from "../utils/identifiers.js";
import { toLexicalQuery } from "../utils/query.js";

const execFileAsync = promisify(execFile);

const BROWSER_UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

interface YtVideoItem {
  videoId: string;
  title: string;
  channel: string;
  views?: number;
  lengthText?: string;
  publishedText?: string;
  snippet: string;
}

function parseViewCount(raw?: string): number | undefined {
  if (!raw) return undefined;
  const cleaned = raw.replace(/,/g, "").trim();
  const numMatch = cleaned.match(/(\d+(?:\.\d+)?)\s*([KMB])?/i);
  if (!numMatch?.[1]) return undefined;
  const base = Number(numMatch[1]);
  if (!Number.isFinite(base)) return undefined;
  const mult =
    numMatch[2]?.toUpperCase() === "B"
      ? 1_000_000_000
      : numMatch[2]?.toUpperCase() === "M"
        ? 1_000_000
        : numMatch[2]?.toUpperCase() === "K"
          ? 1_000
          : 1;
  return Math.round(base * mult);
}

function extractTextRuns(node: unknown): string {
  if (!node || typeof node !== "object") return "";
  const obj = node as { simpleText?: string; runs?: Array<{ text?: string }> };
  if (typeof obj.simpleText === "string") return obj.simpleText;
  if (Array.isArray(obj.runs)) {
    return obj.runs.map((r) => r.text ?? "").join("");
  }
  return "";
}

/**
 * Pure parser for YouTube search HTML (`ytInitialData`), exported for deterministic unit tests.
 */
export function parseYouTubeSearchHtml(html: string, limit = 10): YtVideoItem[] {
  const match =
    html.match(/var\s+ytInitialData\s*=\s*(\{[\s\S]*?\});\s*<\/script>/) ??
    html.match(/window\["ytInitialData"\]\s*=\s*(\{[\s\S]*?\});/);
  if (!match?.[1]) return [];

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(match[1]) as Record<string, unknown>;
  } catch {
    return [];
  }

  const contents = parsed as {
    contents?: {
      twoColumnSearchResultsRenderer?: {
        primaryContents?: {
          sectionListRenderer?: {
            contents?: Array<{
              itemSectionRenderer?: {
                contents?: Array<{ videoRenderer?: Record<string, unknown> }>;
              };
            }>;
          };
        };
      };
    };
  };

  const sections =
    contents.contents?.twoColumnSearchResultsRenderer?.primaryContents?.sectionListRenderer
      ?.contents ?? [];
  const items: YtVideoItem[] = [];
  const seen = new Set<string>();

  for (const section of sections) {
    for (const entry of section.itemSectionRenderer?.contents ?? []) {
      const vr = entry.videoRenderer;
      if (!vr || typeof vr.videoId !== "string") continue;
      if (seen.has(vr.videoId)) continue;
      seen.add(vr.videoId);

      const title = extractTextRuns(vr.title).trim();
      if (!title) continue;
      const channel = extractTextRuns(vr.ownerText || vr.longBylineText).trim();
      const lengthText = extractTextRuns(vr.lengthText).trim() || undefined;
      const publishedText = extractTextRuns(vr.publishedTimeText).trim() || undefined;
      const viewText = extractTextRuns(vr.viewCountText).trim();
      const snippets = Array.isArray(vr.detailedMetadataSnippets)
        ? (vr.detailedMetadataSnippets as Array<{ snippetText?: unknown }>)
            .map((s) => extractTextRuns(s.snippetText))
            .join(" ")
            .trim()
        : extractTextRuns(vr.descriptionSnippet).trim();

      items.push({
        videoId: vr.videoId,
        title,
        channel,
        views: parseViewCount(viewText),
        lengthText,
        publishedText,
        snippet: snippets,
      });
      if (items.length >= limit) return items;
    }
  }
  return items;
}

/**
 * Cleans WebVTT subtitle text into readable deduplicated prose (removing timestamps
 * and overlapping rolling-caption repeats).
 */
export function parseVttTranscript(vtt: string): string {
  const lines = vtt.split(/\r?\n/);
  const out: string[] = [];
  let prev = "";

  for (const raw of lines) {
    const line = raw
      .replace(/<[^>]+>/g, "")
      .replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/\s+/g, " ")
      .trim();

    if (
      !line ||
      line === "WEBVTT" ||
      /^Kind:|^Language:|^NOTE\b/i.test(line) ||
      /^\d{2}:\d{2}(?::\d{2})?\.\d{3}\s+-->/.test(line) ||
      /^\d+$/.test(line)
    ) {
      continue;
    }
    if (line === prev || prev.endsWith(line)) continue;
    if (line.startsWith(prev) && prev.length > 10) {
      out[out.length - 1] = line;
      prev = line;
      continue;
    }
    out.push(line);
    prev = line;
  }

  return out.join(" ").replace(/\s+/g, " ").trim();
}

async function fetchTranscriptViaYtDlp(videoId: string): Promise<string | undefined> {
  let tmpDir: string | undefined;
  try {
    tmpDir = await mkdtemp(join(tmpdir(), "research-mcp-yt-"));
    await execFileAsync(
      "yt-dlp",
      [
        "--quiet",
        "--no-warnings",
        "--skip-download",
        "--write-sub",
        "--write-auto-sub",
        "--sub-lang",
        "en",
        "--sub-format",
        "vtt",
        "-o",
        join(tmpDir, "sub"),
        `https://www.youtube.com/watch?v=${videoId}`,
      ],
      { timeout: 10_000 },
    );
    const files = await readdir(tmpDir);
    const vttFile = files.find((f) => f.endsWith(".vtt"));
    if (!vttFile) return undefined;
    const raw = await readFile(join(tmpDir, vttFile), "utf8");
    const cleaned = parseVttTranscript(raw);
    return cleaned.length > 40 ? cleaned : undefined;
  } catch {
    return undefined;
  } finally {
    if (tmpDir) {
      await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

export async function inspectYouTubeVideo(
  videoId: string,
  maxChars: number,
): Promise<InspectionResult> {
  const url = `https://www.youtube.com/watch?v=${videoId}`;
  const [watchRes, transcriptRes] = await Promise.allSettled([
    fetch(url, {
      headers: { "user-agent": BROWSER_UA, "accept-language": "en-US,en;q=0.9" },
      signal: AbortSignal.timeout(8_000),
    }).then(async (r) => {
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r.text();
    }),
    fetchTranscriptViaYtDlp(videoId),
  ]);

  if (watchRes.status === "rejected") {
    throw new Error(`Could not load YouTube video ${videoId}: ${formatError(watchRes.reason)}`);
  }

  const html = watchRes.value;
  const playerMatch = html.match(/var\s+ytInitialPlayerResponse\s*=\s*(\{[\s\S]*?\});/);
  let title = `YouTube ${videoId}`;
  let channel = "";
  let description = "";
  let publishDate: string | undefined;
  let views: number | undefined;
  let lengthSeconds: number | undefined;
  let keywords: string[] = [];

  if (playerMatch?.[1]) {
    try {
      const player = JSON.parse(playerMatch[1]) as {
        videoDetails?: {
          title?: string;
          author?: string;
          shortDescription?: string;
          viewCount?: string;
          lengthSeconds?: string;
          keywords?: string[];
        };
        microformat?: {
          playerMicroformatRenderer?: {
            publishDate?: string;
            uploadDate?: string;
          };
        };
      };
      const vd = player.videoDetails;
      if (vd?.title) title = vd.title;
      if (vd?.author) channel = vd.author;
      if (vd?.shortDescription) description = vd.shortDescription;
      if (vd?.viewCount) views = Number(vd.viewCount) || undefined;
      if (vd?.lengthSeconds) lengthSeconds = Number(vd.lengthSeconds) || undefined;
      if (Array.isArray(vd?.keywords)) keywords = vd.keywords.slice(0, 8);
      publishDate =
        player.microformat?.playerMicroformatRenderer?.publishDate ??
        player.microformat?.playerMicroformatRenderer?.uploadDate;
    } catch {
      // ignore malformed JSON
    }
  }

  const canonicalKeys = new Set<string>([`youtube:${videoId}`]);
  const links: ArtifactLink[] = [
    { type: "other", url, label: "YouTube Video", canonicalKey: `youtube:${videoId}` },
  ];

  const extracted = extractLinksAndKeysFromText(description);
  links.push(...extracted.links);
  for (const k of extracted.canonicalKeys) canonicalKeys.add(k);

  const sections: Array<{ heading: string; content: string }> = [];
  const durationLabel =
    lengthSeconds !== undefined
      ? `${Math.floor(lengthSeconds / 60)}m ${lengthSeconds % 60}s`
      : undefined;

  if (description.trim()) {
    sections.push({
      heading: durationLabel ? `Video Description & Chapters (${durationLabel})` : "Video Description & Chapters",
      content: truncateText(description.trim(), Math.min(maxChars, 4500)),
    });
  }

  const transcript = transcriptRes.status === "fulfilled" ? transcriptRes.value : undefined;
  if (transcript) {
    sections.push({
      heading: "Spoken Transcript",
      content: truncateText(transcript, maxChars),
    });
  } else {
    sections.push({
      heading: "Transcript Note",
      content:
        "YouTube captions were unavailable or rate-limited for this video; showing full description, chapters, and linked resources above.",
    });
  }

  return {
    target: `youtube:${videoId}`,
    kind: "video",
    source: "youtube",
    title,
    url,
    summary: truncateText(description || title, 400),
    authors: channel ? [channel] : [],
    publishedAt: publishDate,
    metrics: {
      downloads: views,
    },
    tags: ["youtube", "talk", ...keywords].slice(0, 8),
    links: dedupeLinks(links),
    canonicalKeys: [...canonicalKeys],
    sections,
    meta: {
      videoId,
      durationSeconds: lengthSeconds,
      hasTranscript: Boolean(transcript),
    },
  };
}

function parseRelativePublishedDate(raw?: string, nowMs = Date.now()): string | undefined {
  if (!raw) return undefined;
  const match = raw.match(/(\d+)\s+(second|minute|hour|day|week|month|year)s?\s+ago/i);
  if (!match?.[1] || !match[2]) return undefined;
  const amount = Number(match[1]);
  if (!Number.isFinite(amount)) return undefined;
  const unit = match[2].toLowerCase();
  const unitMs: Record<string, number> = {
    second: 1000,
    minute: 60_000,
    hour: 3_600_000,
    day: 86_400_000,
    week: 7 * 86_400_000,
    month: 30 * 86_400_000,
    year: 365 * 86_400_000,
  };
  const delta = unitMs[unit];
  return delta ? new Date(nowMs - amount * delta).toISOString() : undefined;
}

export class YouTubeAdapter implements SourceAdapter {
  readonly id = "youtube" as const;
  readonly name = "YouTube (Talks, Demos & Transcripts)";
  readonly description = "Conference talks, technical walkthroughs, demos, and podcasts with transcript inspection";
  readonly domains = ["ai", "software", "science", "general"] as const satisfies Array<
    "ai" | "software" | "science" | "general"
  >;

  async getStatus(): Promise<AdapterStatus> {
    return {
      id: this.id,
      name: this.name,
      available: true,
      configured: true,
      backend: "YouTube public search + watch metadata/transcripts",
      domains: [...this.domains],
    };
  }

  async search(query: SearchQuery): Promise<SourceSearchResult> {
    const started = Date.now();
    try {
      const lexical = toLexicalQuery(query.query, 6) || query.query.trim();
      const params = new URLSearchParams({ search_query: lexical });
      // YouTube recency upload filter params (sp): day=EgIIAg==, week=EgIIAw==, month=EgIIBA==, year=EgIIBQ==
      if (query.recency === "day") params.set("sp", "EgIIAg==");
      else if (query.recency === "week") params.set("sp", "EgIIAw==");
      else if (query.recency === "month") params.set("sp", "EgIIBA==");
      else if (query.recency === "year") params.set("sp", "EgIIBQ==");

      const timeoutMs =
        query.deadlineMs !== undefined
          ? Math.max(400, Math.min(5_000, query.deadlineMs - 100))
          : 5_000;
      const res = await fetch(`https://www.youtube.com/results?${params.toString()}`, {
        headers: { "user-agent": BROWSER_UA, "accept-language": "en-US,en;q=0.9" },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const html = await res.text();
      const videos = parseYouTubeSearchHtml(html, Math.min(Math.max(query.limit, 3), 8));

      const artifacts: ResearchArtifact[] = videos.map((v, idx) => {
        const url = `https://www.youtube.com/watch?v=${v.videoId}`;
        const metaBits = [
          v.channel ? `Channel: ${v.channel}` : null,
          v.lengthText ? `Length: ${v.lengthText}` : null,
          v.publishedText ?? null,
        ].filter(Boolean);
        const summary = [metaBits.join(" · "), v.snippet].filter(Boolean).join(" — ");

        return {
          id: `youtube:${v.videoId}`,
          kind: "video",
          source: this.id,
          title: v.title,
          url,
          summary: truncateText(summary || v.title, 450),
          authors: v.channel ? [v.channel] : [],
          publishedAt: parseRelativePublishedDate(v.publishedText),
          metrics: {
            // Store views in downloads slot? Better: keep metrics clean using likes/points only if relevant;
            // store views in meta and use a scaled points proxy so popular talks rank cleanly without inflating stars
            points: v.views !== undefined ? Math.min(Math.round(Math.sqrt(v.views)), 500) : undefined,
          },
          tags: ["youtube", "video", ...(v.lengthText ? [v.lengthText] : [])],
          links: [{ type: "other", url, label: "YouTube", canonicalKey: `youtube:${v.videoId}` }],
          canonicalKeys: [`youtube:${v.videoId}`],
          sourceRank: idx,
          meta: {
            videoId: v.videoId,
            views: v.views,
            lengthText: v.lengthText,
            publishedText: v.publishedText,
          },
        };
      });

      return {
        source: this.id,
        artifacts,
        durationMs: Date.now() - started,
      };
    } catch (err) {
      return {
        source: this.id,
        artifacts: [],
        durationMs: Date.now() - started,
        warning: `YouTube search failed: ${formatError(err)}`,
      };
    }
  }
}

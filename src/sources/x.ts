import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type {
  AdapterStatus,
  ArtifactLink,
  ResearchArtifact,
  SearchQuery,
  SourceAdapter,
  SourceSearchResult,
} from "../types.js";
import { fetchJson, formatError, truncateText } from "../utils/http.js";
import {
  classifyUrl,
  dedupeLinks,
  extractLinksAndKeysFromText,
  recencyToCutoffDate,
  toIsoDate,
} from "../utils/identifiers.js";

const execFileAsync = promisify(execFile);

export type XBackend = "xai" | "xapi" | "ardia-grok" | "ardia" | "none";

let ardiaBinaryAvailable: boolean | undefined;

async function hasArdiaBinary(): Promise<boolean> {
  if (ardiaBinaryAvailable !== undefined) return ardiaBinaryAvailable;
  try {
    await execFileAsync("which", ["ardia"], { timeout: 2000 });
    ardiaBinaryAvailable = true;
  } catch {
    ardiaBinaryAvailable = false;
  }
  return ardiaBinaryAvailable;
}

export async function resolveXBackend(): Promise<XBackend> {
  const explicit = process.env.RESEARCH_MCP_X_PROVIDER?.trim().toLowerCase();
  if (explicit === "off" || explicit === "none") return "none";
  if (explicit === "xai") return process.env.XAI_API_KEY?.trim() ? "xai" : "none";
  if (explicit === "xapi") return process.env.X_BEARER_TOKEN?.trim() ? "xapi" : "none";
  if (explicit === "ardia-grok" || explicit === "grok-web") {
    return (await hasArdiaBinary()) ? "ardia-grok" : "none";
  }
  if (explicit === "ardia") return (await hasArdiaBinary()) ? "ardia" : "none";

  // Auto priority: xAI x_search -> official X API v2 -> local Ardia Grok (if ardia is installed)
  if (process.env.XAI_API_KEY?.trim()) return "xai";
  if (process.env.X_BEARER_TOKEN?.trim()) return "xapi";
  if (await hasArdiaBinary()) {
    return "ardia-grok";
  }
  return "none";
}

export function unwrapArdiaJson<T>(stdout: string): T {
  const cleaned = stdout
    .replace(/^<<<UNTRUSTED_PAGE_CONTENT[^>]*>>>.*$/gm, "")
    .replace(/^<<<END_UNTRUSTED_PAGE_CONTENT[^>]*>>>.*$/gm, "")
    .trim();
  const parsed = JSON.parse(cleaned) as unknown;

  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const obj = parsed as Record<string, unknown>;
    // Ardia CLI 0.2.x envelope: { success: boolean, data: { value, logs }, error: ... }
    if ("success" in obj) {
      if (obj.success === false) {
        const errDetail =
          typeof obj.error === "string"
            ? obj.error
            : obj.error && typeof obj.error === "object" && "message" in obj.error
              ? String((obj.error as { message: unknown }).message)
              : JSON.stringify(obj.error ?? "Ardia command failed");
        throw new Error(errDetail);
      }
      if (obj.data && typeof obj.data === "object" && "value" in (obj.data as Record<string, unknown>)) {
        return (obj.data as { value: T }).value;
      }
      if ("data" in obj && obj.data !== undefined) {
        return obj.data as T;
      }
    }
    if ("result" in obj && obj.result !== undefined) {
      return obj.result as T;
    }
  }
  return parsed as T;
}

interface XaiResponsePayload {
  output_text?: string;
  output?: Array<{
    type?: string;
    content?: Array<{
      type?: string;
      text?: string;
      annotations?: Array<{
        type?: string;
        url?: string;
        title?: string;
      }>;
    }>;
  }>;
  citations?: string[];
}

interface ParsedXItem {
  handle?: string;
  author?: string;
  url?: string;
  text?: string;
  summary?: string;
  date?: string;
  links?: string[];
}

function extractTextAndCitationsFromXai(payload: XaiResponsePayload): {
  text: string;
  citationUrls: string[];
} {
  const textParts: string[] = [];
  const citationUrls = new Set<string>(payload.citations ?? []);

  if (payload.output_text) {
    textParts.push(payload.output_text);
  }
  for (const item of payload.output ?? []) {
    for (const part of item.content ?? []) {
      if (part.text) textParts.push(part.text);
      for (const ann of part.annotations ?? []) {
        if (ann.url) citationUrls.add(ann.url);
      }
    }
  }
  return { text: textParts.join("\n").trim(), citationUrls: [...citationUrls] };
}

function parseJsonArrayLoose(text: string): ParsedXItem[] {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced?.[1]?.trim() ?? text.trim();
  const start = candidate.indexOf("[");
  const end = candidate.lastIndexOf("]");
  if (start === -1 || end === -1 || end <= start) return [];
  try {
    const parsed = JSON.parse(candidate.slice(start, end + 1));
    return Array.isArray(parsed) ? (parsed as ParsedXItem[]) : [];
  } catch {
    return [];
  }
}

async function searchViaXai(query: SearchQuery): Promise<ResearchArtifact[]> {
  const apiKey = process.env.XAI_API_KEY!.trim();
  const baseUrl = (process.env.XAI_BASE_URL?.trim() || "https://api.x.ai/v1").replace(/\/+$/, "");
  const model = process.env.XAI_MODEL?.trim() || "grok-4.7";
  const maxItems = Math.min(Math.max(query.limit, 1), 15);

  const toolConfig: Record<string, unknown> = { type: "x_search" };
  const cutoff = recencyToCutoffDate(query.recency);
  if (cutoff) {
    toolConfig.from_date = toIsoDate(cutoff);
  }
  if (query.filters?.xHandles && query.filters.xHandles.length > 0) {
    toolConfig.allowed_x_handles = query.filters.xHandles
      .map((h) => h.replace(/^@/, "").trim())
      .filter(Boolean)
      .slice(0, 10);
  }

  const prompt = [
    `Search X (Twitter) for the highest-signal technical posts, threads, benchmarks, repos, papers, or experiments about: "${query.query}".`,
    `Return up to ${maxItems} concrete posts as a JSON array ONLY (no prose before or after).`,
    `Each item must have: {"handle":"@user","author":"Name","url":"https://x.com/...","date":"YYYY-MM-DD","summary":"concise technical takeaway","links":["https://github.com/...","https://arxiv.org/..."]}.`,
    `Prioritize original builders, researchers, evals, code drops, and substantive technical threads over hype or spam.`,
  ].join("\n");

  const payload = await fetchJson<XaiResponsePayload>(`${baseUrl}/responses`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${apiKey}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model,
      input: prompt,
      tools: [toolConfig],
    }),
    timeoutMs: 30_000,
  });

  const { text, citationUrls } = extractTextAndCitationsFromXai(payload);
  const items = parseJsonArrayLoose(text);

  if (items.length === 0 && text) {
    // Fallback if model returned prose instead of JSON array
    const extracted = extractLinksAndKeysFromText(`${text}\n${citationUrls.join("\n")}`);
    const links: ArtifactLink[] = [
      ...extracted.links,
      ...citationUrls.map((u) => classifyUrl(u).link),
    ];
    return [
      {
        id: `x:xai:${Date.now()}`,
        kind: "post",
        source: "x",
        title: `X search synthesis: ${query.query}`,
        url: citationUrls[0] || `https://x.com/search?q=${encodeURIComponent(query.query)}`,
        summary: truncateText(text, 900),
        authors: [],
        metrics: {},
        tags: ["x", "xai_x_search"],
        links: dedupeLinks(links),
        canonicalKeys: extracted.canonicalKeys,
        sourceRank: 0,
      },
    ];
  }

  return items.map((item, idx) => {
    const handle = (item.handle || "").replace(/^@/, "").trim();
    const postUrl = item.url || (handle ? `https://x.com/${handle}` : `https://x.com/search?q=${encodeURIComponent(query.query)}`);
    const summaryText = item.summary || item.text || "";
    const canonicalKeys = new Set<string>([`x:${postUrl}`]);
    const links: ArtifactLink[] = [{ type: "discussion", url: postUrl, label: handle ? `X @${handle}` : "X post" }];

    for (const rawLink of item.links ?? []) {
      if (/^https?:\/\//i.test(rawLink)) {
        const classified = classifyUrl(rawLink);
        links.push(classified.link);
        for (const k of classified.canonicalKeys) canonicalKeys.add(k);
      }
    }
    const extracted = extractLinksAndKeysFromText(summaryText);
    links.push(...extracted.links);
    for (const k of extracted.canonicalKeys) canonicalKeys.add(k);

    const authorLabel = item.author
      ? handle
        ? `${item.author} (@${handle})`
        : item.author
      : handle
        ? `@${handle}`
        : "X user";

    return {
      id: `x:${handle || idx}:${postUrl}`,
      kind: "post",
      source: "x",
      title: `${truncateText(summaryText.split("\n")[0] || query.query, 95)} — ${authorLabel}`,
      url: postUrl,
      summary: truncateText(summaryText, 550),
      authors: [authorLabel],
      publishedAt: item.date,
      metrics: {},
      tags: ["x"],
      links: dedupeLinks(links),
      canonicalKeys: [...canonicalKeys],
      sourceRank: idx,
      meta: { backend: "xai", handle: handle || undefined },
    };
  });
}

interface XApiV2Response {
  data?: Array<{
    id: string;
    text: string;
    author_id?: string;
    created_at?: string;
    public_metrics?: {
      like_count?: number;
      retweet_count?: number;
      reply_count?: number;
      quote_count?: number;
    };
    entities?: {
      urls?: Array<{ expanded_url?: string; unwound_url?: string }>;
    };
  }>;
  includes?: {
    users?: Array<{ id: string; username: string; name?: string }>;
  };
}

async function searchViaXApiV2(query: SearchQuery): Promise<ResearchArtifact[]> {
  const token = process.env.X_BEARER_TOKEN!.trim();
  const qParts = [query.query.trim(), "-is:retweet"];
  if (query.filters?.xHandles && query.filters.xHandles.length > 0) {
    const fromClause = query.filters.xHandles
      .map((h) => `from:${h.replace(/^@/, "").trim()}`)
      .join(" OR ");
    qParts.push(`(${fromClause})`);
  }

  const params = new URLSearchParams({
    query: qParts.join(" "),
    max_results: String(Math.min(Math.max(query.limit, 10), 25)),
    "tweet.fields": "created_at,public_metrics,entities,author_id",
    expansions: "author_id",
    "user.fields": "username,name",
    sort_order: query.sort === "recent" ? "recency" : "relevancy",
  });

  const data = await fetchJson<XApiV2Response>(
    `https://api.x.com/2/tweets/search/recent?${params.toString()}`,
    {
      headers: { authorization: `Bearer ${token}` },
      timeoutMs: 12_000,
    },
  );

  const usersById = new Map((data.includes?.users ?? []).map((u) => [u.id, u]));

  return (data.data ?? []).map((tweet, idx) => {
    const user = tweet.author_id ? usersById.get(tweet.author_id) : undefined;
    const handle = user?.username ?? "i";
    const postUrl = `https://x.com/${handle}/status/${tweet.id}`;
    const canonicalKeys = new Set<string>([`x:${tweet.id}`]);
    const links: ArtifactLink[] = [{ type: "discussion", url: postUrl, label: `X @${handle}` }];

    for (const u of tweet.entities?.urls ?? []) {
      const target = u.unwound_url || u.expanded_url;
      if (target && /^https?:\/\//i.test(target) && !/^https?:\/\/(?:x|twitter)\.com\//i.test(target)) {
        const classified = classifyUrl(target);
        links.push(classified.link);
        for (const k of classified.canonicalKeys) canonicalKeys.add(k);
      }
    }

    const extracted = extractLinksAndKeysFromText(tweet.text);
    links.push(...extracted.links);
    for (const k of extracted.canonicalKeys) canonicalKeys.add(k);

    const authorLabel = user?.name ? `${user.name} (@${handle})` : `@${handle}`;

    return {
      id: `x:${tweet.id}`,
      kind: "post",
      source: "x",
      title: `${truncateText(tweet.text.split("\n")[0] ?? tweet.text, 95)} — @${handle}`,
      url: postUrl,
      summary: truncateText(tweet.text, 550),
      authors: [authorLabel],
      publishedAt: tweet.created_at,
      metrics: {
        likes: tweet.public_metrics?.like_count,
        reposts: (tweet.public_metrics?.retweet_count ?? 0) + (tweet.public_metrics?.quote_count ?? 0),
        comments: tweet.public_metrics?.reply_count,
      },
      tags: ["x"],
      links: dedupeLinks(links),
      canonicalKeys: [...canonicalKeys],
      sourceRank: idx,
      meta: { backend: "xapi", handle },
    };
  });
}

interface ArdiaTweetRow {
  url: string;
  handle: string;
  author: string;
  text: string;
  publishedAt?: string;
  links: string[];
}

async function searchViaArdia(query: SearchQuery): Promise<ResearchArtifact[]> {
  // Isolate Ardia session in a dedicated temp cwd so we NEVER affect the user's own Ardia tabs or cwd session.
  const sessionDir = await mkdtemp(join(tmpdir(), "research-mcp-ardia-"));
  const mode = query.sort === "recent" ? "live" : "top";
  const qParts = [query.query.trim()];
  if (query.filters?.xHandles && query.filters.xHandles.length > 0) {
    qParts.push(`(${query.filters.xHandles.map((h) => `from:${h.replace(/^@/, "")}`).join(" OR ")})`);
  }
  const cutoff = recencyToCutoffDate(query.recency);
  if (cutoff) {
    qParts.push(`since:${toIsoDate(cutoff)}`);
  }

  const searchUrl = `https://x.com/search?q=${encodeURIComponent(qParts.join(" "))}&src=typed_query&f=${mode}`;
  const maxItems = Math.min(Math.max(query.limit, 1), 15);

  const script = `
try {
  await page.waitForSelector('article[data-testid="tweet"]', { timeout: 10000 });
} catch {}
const rows = await page.$$eval('article[data-testid="tweet"]', (articles, max) => {
  const out = [];
  for (const art of articles.slice(0, max)) {
    const timeEl = art.querySelector('time');
    const statusLink = timeEl?.closest('a')?.getAttribute('href') || '';
    const textEl = art.querySelector('[data-testid="tweetText"]');
    const text = textEl ? textEl.innerText.trim() : '';
    const userNameEl = art.querySelector('[data-testid="User-Name"]');
    const userSpans = userNameEl ? Array.from(userNameEl.querySelectorAll('span')).map(s => s.innerText.trim()).filter(Boolean) : [];
    const handle = userSpans.find(s => s.startsWith('@')) || '';
    const author = userSpans.find(s => !s.startsWith('@') && s !== '·') || handle;
    const links = Array.from(art.querySelectorAll('a[href]'))
      .map(a => a.getAttribute('href') || '')
      .filter(h => h.startsWith('http://') || h.startsWith('https://'));
    if (text) {
      out.push({
        url: statusLink ? ('https://x.com' + statusLink) : '',
        handle: handle.replace(/^@/, ''),
        author,
        text,
        publishedAt: timeEl?.getAttribute('datetime') || undefined,
        links,
      });
    }
  }
  return out;
}, ${maxItems});
return rows;
`;

  try {
    // Open search URL directly in a background tab (never --show, never --here)
    await execFileAsync("ardia", ["browse", "open", searchUrl, "--no-changes"], {
      cwd: sessionDir,
      timeout: 20_000,
    });
    await execFileAsync(
      "ardia",
      ["browse", "cdp", "Emulation.setFocusEmulationEnabled", "--param", "enabled:=true"],
      { cwd: sessionDir, timeout: 5_000 },
    ).catch(() => undefined);
    const { stdout } = await execFileAsync("ardia", ["browse", "script", "--json", script], {
      cwd: sessionDir,
      timeout: 25_000,
    });

    const rawRows = unwrapArdiaJson<unknown>(stdout);
    const rows = Array.isArray(rawRows) ? (rawRows as ArdiaTweetRow[]) : [];

    return rows.map((row, idx) => {
      const handle = row.handle || "unknown";
      const postUrl = row.url || searchUrl;
      const canonicalKeys = new Set<string>([`x:${postUrl}`]);
      const links: ArtifactLink[] = [
        { type: "discussion", url: postUrl, label: `X @${handle}` },
      ];

      for (const rawLink of row.links) {
        if (!/^https?:\/\/(?:x|twitter|t\.co)\b/i.test(rawLink)) {
          const classified = classifyUrl(rawLink);
          links.push(classified.link);
          for (const k of classified.canonicalKeys) canonicalKeys.add(k);
        }
      }
      const extracted = extractLinksAndKeysFromText(row.text);
      links.push(...extracted.links);
      for (const k of extracted.canonicalKeys) canonicalKeys.add(k);

      const authorLabel = row.author && row.author !== handle ? `${row.author} (@${handle})` : `@${handle}`;

      return {
        id: `x:ardia:${postUrl}`,
        kind: "post",
        source: "x",
        title: `${truncateText(row.text.split("\n")[0] ?? row.text, 95)} — @${handle}`,
        url: postUrl,
        summary: truncateText(row.text, 550),
        authors: [authorLabel],
        publishedAt: row.publishedAt,
        metrics: {},
        tags: ["x"],
        links: dedupeLinks(links),
        canonicalKeys: [...canonicalKeys],
        sourceRank: idx,
        meta: { backend: "ardia", handle },
      };
    });
  } finally {
    await execFileAsync("ardia", ["browse", "close"], { cwd: sessionDir, timeout: 5_000 }).catch(
      () => undefined,
    );
    await rm(sessionDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

interface ArdiaGrokOutput {
  blocked?: string;
  answer: string;
  urls: string[];
}

async function searchViaArdiaGrok(query: SearchQuery): Promise<ResearchArtifact[]> {
  const sessionDir = await mkdtemp(join(tmpdir(), "research-mcp-grok-"));
  const grokUrl = process.env.RESEARCH_MCP_GROK_URL?.trim() || "https://x.com/i/grok";
  const handleHint =
    query.filters?.xHandles && query.filters.xHandles.length > 0
      ? ` Focus especially on posts from: ${query.filters.xHandles.join(", ")}.`
      : "";
  const recencyHint =
    query.recency !== "any" ? ` Prioritize posts from the past ${query.recency}.` : "";

  const prompt = [
    `Search X (Twitter) for the highest-signal technical posts, threads, benchmarks, open-source repos, datasets, and papers about: "${query.query}".${handleHint}${recencyHint}`,
    `List up to ${Math.min(Math.max(query.limit, 1), 10)} concrete findings. For each item include the author @handle, a 1-2 sentence technical takeaway, and direct links to the X post and any GitHub/arXiv/Hugging Face URLs mentioned.`,
  ].join(" ");
  // Anchor on the END of the prompt so we never mistake the echoed prompt itself for Grok's answer
  const promptTailAnchor = prompt.slice(-44);

  const script = `
await new Promise(r => setTimeout(r, 1200));
const check = await page.evaluate(() => {
  const url = location.href;
  const text = (document.body?.innerText || '').slice(0, 800);
  if (/onboarding|login|i\\/flow\\/login/i.test(url)) {
    return { blocked: 'Grok/X requires login in Ardia (' + url + '). Sign in to grok.com or x.com in Ardia first.' };
  }
  if (/verify you are human|captcha|turnstile|cloudflare/i.test(text)) {
    return { blocked: 'Grok/X presented a human verification challenge; stopped without bypassing.' };
  }
  return { blocked: null };
});
if (check.blocked) return { blocked: check.blocked, answer: '', urls: [] };

// x.com/i/grok uses div[role="textbox"][aria-label="Ask anything"]; grok.com uses ProseMirror contenteditable
const inputSel = '[role="textbox"][aria-label="Ask anything"], [contenteditable="true"][role="textbox"], div.ProseMirror[contenteditable="true"], [aria-label*="Grok"][contenteditable="true"], textarea';
try {
  await page.waitForSelector(inputSel, { timeout: 10000 });
} catch {
  return { blocked: 'Could not find Grok chat input on ' + ${JSON.stringify(grokUrl)}, answer: '', urls: [] };
}

await page.click(inputSel);
await page.fill(inputSel, ${JSON.stringify(prompt)});
await new Promise(r => setTimeout(r, 400));
await page.press(inputSel, 'Enter');

const extractResponse = (tailAnchor) => {
  const resolveUrl = (h) => {
    if (!h) return '';
    if (h.startsWith('/')) {
      // Keep X status / profile links found inside Grok citations, ignore app chrome
      if (/^\\/[A-Za-z0-9_]+\\/status\\/\\d+/i.test(h)) return 'https://x.com' + h;
      return '';
    }
    if (!/^https?:\\/\\//i.test(h)) return '';
    if (/grok\\.com\\/(?:$|\\?|sign|login|privacy|terms)|x\\.com\\/(?:home|explore|i\\/|tos|privacy|notifications|messages|settings|compose)/i.test(h)) {
      return '';
    }
    return h;
  };

  const body = document.body?.innerText || '';
  if (/verify you are human|captcha|turnstile|cloudflare/i.test(body.slice(0, 1200))) {
    return { blocked: 'Grok presented a human verification challenge; stopped without bypassing.', stillSearching: false, after: '', urls: [] };
  }
  if (/sign up to continue|sign in to continue|create your account/i.test(body.slice(0, 1800))) {
    return {
      blocked: 'Grok requires a signed-in account in Ardia. Sign in once at x.com (or set RESEARCH_MCP_GROK_URL=https://grok.com) in Ardia, then re-run --with-x.',
      stillSearching: false,
      after: '',
      urls: [],
    };
  }

  const cleanText = (raw) =>
    raw
      .replace(/\\n+Ask anything[\\s\\S]*$/i, '')
      .replace(/^(?:Searched?\\s+(?:X|the web|for)[^\\n]*|Searching\\s+(?:X|the web|for)[^\\n]*|Thought for [^\\n]*|Thinking[^\\n]*|x\\.com|\\d+\\s+posts?|\\s)+/gim, '')
      .trim();

  // Prefer explicit markdown / response container elements if present
  const respNodes = Array.from(
    document.querySelectorAll('.response-content-markdown, [data-testid*="assistant"], [class*="message-bubble"]')
  ).filter((el) => {
    const t = (el.innerText || '').trim();
    return t.length > 0 && !t.includes(tailAnchor);
  });

  if (respNodes.length > 0) {
    const lastNode = respNodes[respNodes.length - 1];
    const raw = (lastNode.innerText || '').trim();
    const stillSearching = /^Searching\\s+/im.test(raw);
    const text = cleanText(raw);
    const urls = Array.from(lastNode.querySelectorAll('a[href]'))
      .map((a) => resolveUrl(a.getAttribute('href') || ''))
      .filter(Boolean);
    return { blocked: null, stillSearching, after: text, urls: Array.from(new Set(urls)) };
  }

  // Fallback: take only text strictly AFTER the END of the submitted prompt
  const idx = body.lastIndexOf(tailAnchor);
  if (idx < 0) return { blocked: null, stillSearching: true, after: '', urls: [] };
  const rawAfter = body.slice(idx + tailAnchor.length).replace(/\\n+Ask anything[\\s\\S]*$/i, '');
  const stillSearching = /Searching\\s+(?:X|the web|for)/i.test(rawAfter);
  const after = cleanText(rawAfter);
  const urls = Array.from(document.querySelectorAll('main a[href], article a[href]'))
    .map((a) => resolveUrl(a.getAttribute('href') || ''))
    .filter(Boolean);
  return { blocked: null, stillSearching, after, urls: Array.from(new Set(urls)) };
};

let lastText = '';
let stableTicks = 0;
const start = Date.now();
while (Date.now() - start < 45000) {
  await new Promise(r => setTimeout(r, 2000));
  const snap = await page.evaluate(extractResponse, ${JSON.stringify(promptTailAnchor)});
  if (snap.blocked) return { blocked: snap.blocked, answer: '', urls: [] };
  if (!snap.stillSearching && snap.after.length > 100) {
    if (snap.after === lastText) {
      stableTicks += 1;
      if (stableTicks >= 2) {
        return { answer: snap.after, urls: snap.urls };
      }
    } else {
      lastText = snap.after;
      stableTicks = 0;
    }
  }
}

const finalSnap = await page.evaluate(extractResponse, ${JSON.stringify(promptTailAnchor)});
if (finalSnap.blocked) return { blocked: finalSnap.blocked, answer: '', urls: [] };
return { answer: finalSnap.after, urls: finalSnap.urls };
`;

  try {
    await execFileAsync("ardia", ["browse", "open", grokUrl, "--no-changes"], {
      cwd: sessionDir,
      timeout: 20_000,
    });
    await execFileAsync(
      "ardia",
      ["browse", "cdp", "Emulation.setFocusEmulationEnabled", "--param", "enabled:=true"],
      { cwd: sessionDir, timeout: 5_000 },
    ).catch(() => undefined);

    const { stdout } = await execFileAsync("ardia", ["browse", "script", "--json", script], {
      cwd: sessionDir,
      timeout: 75_000,
    });

    const out = unwrapArdiaJson<ArdiaGrokOutput>(stdout);
    if (!out || typeof out !== "object") {
      throw new Error("Unexpected response envelope from Ardia Grok script");
    }
    if (out.blocked) {
      throw new Error(out.blocked);
    }

    const answer = (out.answer || "").trim();
    const extracted = extractLinksAndKeysFromText(`${answer}\n${(out.urls ?? []).join("\n")}`);
    const links: ArtifactLink[] = [
      ...extracted.links,
      ...(out.urls ?? []).slice(0, 12).map((u) => classifyUrl(u).link),
    ];

    if (!answer && links.length === 0) {
      return [];
    }

    const id = `x:ardia-grok:${Date.now()}`;
    return [
      {
        id,
        kind: "post",
        source: "x",
        title: `Grok X-search synthesis: ${query.query}`,
        url: out.urls?.[0] || grokUrl,
        summary: truncateText(answer || "Grok X synthesis", 2800),
        authors: ["Grok (via Ardia)"],
        metrics: {},
        tags: ["x", "grok"],
        links: dedupeLinks(links),
        // Keep extracted URLs in `links` only so a multi-finding Grok synthesis doesn't fuse unrelated papers into one cluster
        canonicalKeys: [id],
        sourceRank: 0,
        meta: { backend: "ardia-grok", grokUrl },
      },
    ];
  } finally {
    await execFileAsync("ardia", ["browse", "close"], { cwd: sessionDir, timeout: 5_000 }).catch(
      () => undefined,
    );
    await rm(sessionDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export class XAdapter implements SourceAdapter {
  readonly id = "x" as const;
  readonly name = "X (Twitter)";
  readonly description =
    "Real-time builder & researcher posts/threads on X via pluggable backend (xAI x_search, X API v2, or opt-in local Ardia Grok / X search)";
  readonly domains = ["ai", "science", "math", "software", "general"] as const satisfies Array<
    "ai" | "science" | "math" | "software" | "general"
  >;

  async getStatus(): Promise<AdapterStatus> {
    const backend = await resolveXBackend();
    if (backend === "xai") {
      return {
        id: this.id,
        name: this.name,
        available: true,
        configured: true,
        backend: `xAI Responses API x_search (model: ${process.env.XAI_MODEL?.trim() || "grok-4.7"})`,
        domains: [...this.domains],
      };
    }
    if (backend === "xapi") {
      return {
        id: this.id,
        name: this.name,
        available: true,
        configured: true,
        backend: "Official X API v2 (recent search)",
        domains: [...this.domains],
      };
    }
    if (backend === "ardia-grok") {
      const alwaysOn =
        process.env.RESEARCH_MCP_ENABLE_ARDIA === "1" ||
        process.env.RESEARCH_MCP_ENABLE_ARDIA?.toLowerCase() === "true" ||
        process.env.RESEARCH_MCP_X_PROVIDER?.toLowerCase() === "ardia-grok";
      return {
        id: this.id,
        name: this.name,
        available: true,
        // Opt-in via --with-x / --sources x by default so routine searches stay ~1s fast
        configured: alwaysOn,
        backend: `Local Ardia Grok (${process.env.RESEARCH_MCP_GROK_URL?.trim() || "https://x.com/i/grok"}, background tab)`,
        setupHint: alwaysOn
          ? undefined
          : "Ready at $0 via Ardia Grok — pass `--with-x` or `--sources x` (or set RESEARCH_MCP_ENABLE_ARDIA=1 to include in every search).",
        domains: [...this.domains],
      };
    }
    if (backend === "ardia") {
      return {
        id: this.id,
        name: this.name,
        available: true,
        configured: true,
        backend: "Local Ardia X search (background tab)",
        domains: [...this.domains],
      };
    }
    return {
      id: this.id,
      name: this.name,
      available: false,
      configured: false,
      reason: "No X/Twitter backend configured",
      setupHint:
        "Configure one of: XAI_API_KEY (xAI Grok x_search), X_BEARER_TOKEN (X API v2), or RESEARCH_MCP_ENABLE_ARDIA=1 (uses your local Ardia Grok/X session at $0; set RESEARCH_MCP_X_PROVIDER=ardia-grok or ardia).",
      domains: [...this.domains],
    };
  }

  async search(query: SearchQuery): Promise<SourceSearchResult> {
    const started = Date.now();
    const backend = await resolveXBackend();
    if (backend === "none") {
      return {
        source: this.id,
        artifacts: [],
        durationMs: Date.now() - started,
        warning:
          "X/Twitter source is not configured. Set XAI_API_KEY (xAI x_search), X_BEARER_TOKEN (X API v2), or RESEARCH_MCP_ENABLE_ARDIA=1 (local Ardia Grok/X).",
      };
    }

    try {
      const artifacts =
        backend === "xai"
          ? await searchViaXai(query)
          : backend === "xapi"
            ? await searchViaXApiV2(query)
            : backend === "ardia-grok"
              ? await searchViaArdiaGrok(query)
              : await searchViaArdia(query);

      return {
        source: this.id,
        artifacts,
        durationMs: Date.now() - started,
        backend,
      };
    } catch (err) {
      return {
        source: this.id,
        artifacts: [],
        durationMs: Date.now() - started,
        backend,
        warning: `X (${backend}) search failed: ${formatError(err)}`,
      };
    }
  }
}

import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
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
import { fetchJson, formatError, truncateText } from "../utils/http.js";
import { classifyUrl, dedupeLinks, extractLinksAndKeysFromText } from "../utils/identifiers.js";
import { toLexicalQuery } from "../utils/query.js";
import { unwrapArdiaJson } from "./x.js";

const execFileAsync = promisify(execFile);

let cachedOAuthToken: { token: string; expiresAt: number } | undefined;
let cachedArdiaAvailable: boolean | undefined;

async function hasArdiaBinary(): Promise<boolean> {
  if (cachedArdiaAvailable !== undefined) return cachedArdiaAvailable;
  try {
    await execFileAsync("which", ["ardia"], { timeout: 2000 });
    cachedArdiaAvailable = true;
  } catch {
    cachedArdiaAvailable = false;
  }
  return cachedArdiaAvailable;
}

function hasRedditOAuthEnv(): boolean {
  return Boolean(process.env.REDDIT_CLIENT_ID?.trim() && process.env.REDDIT_CLIENT_SECRET?.trim());
}

async function getRedditOAuthToken(): Promise<string> {
  if (cachedOAuthToken && Date.now() < cachedOAuthToken.expiresAt - 30_000) {
    return cachedOAuthToken.token;
  }
  const id = process.env.REDDIT_CLIENT_ID!.trim();
  const secret = process.env.REDDIT_CLIENT_SECRET!.trim();
  const basic = Buffer.from(`${id}:${secret}`).toString("base64");
  const res = await fetchJson<{ access_token?: string; expires_in?: number }>(
    "https://www.reddit.com/api/v1/access_token",
    {
      method: "POST",
      headers: {
        authorization: `Basic ${basic}`,
        "content-type": "application/x-www-form-urlencoded",
        "user-agent": "linux:research-mcp:0.1 (by /u/research_mcp)",
      },
      body: "grant_type=client_credentials",
      timeoutMs: 8_000,
    },
  );
  if (!res.access_token) {
    throw new Error("Reddit OAuth did not return an access_token");
  }
  cachedOAuthToken = {
    token: res.access_token,
    expiresAt: Date.now() + (res.expires_in ?? 3600) * 1000,
  };
  return res.access_token;
}

interface RedditListingChild {
  data?: {
    id?: string;
    title?: string;
    selftext?: string;
    subreddit?: string;
    author?: string;
    score?: number;
    num_comments?: number;
    permalink?: string;
    url?: string;
    created_utc?: number;
  };
}

export function normalizeRedditPost(
  d: NonNullable<RedditListingChild["data"]>,
  rank: number,
): ResearchArtifact | undefined {
  if (!d.id || !d.title) return undefined;
  const permalink = d.permalink
    ? `https://www.reddit.com${d.permalink.startsWith("/") ? d.permalink : `/${d.permalink}`}`
    : `https://www.reddit.com/comments/${d.id}/`;
  const canonicalKeys = new Set<string>([`reddit:${d.id}`]);
  const links: ArtifactLink[] = [
    {
      type: "discussion",
      url: permalink,
      label: d.subreddit ? `r/${d.subreddit}` : "Reddit",
      canonicalKey: `reddit:${d.id}`,
    },
  ];

  if (d.url && /^https?:\/\//i.test(d.url) && !/reddit\.com|redd\.it/i.test(d.url)) {
    const c = classifyUrl(d.url);
    links.push(c.link);
    for (const k of c.canonicalKeys) canonicalKeys.add(k);
  }
  if (d.selftext) {
    const ext = extractLinksAndKeysFromText(d.selftext.slice(0, 6000));
    links.push(...ext.links);
    for (const k of ext.canonicalKeys) canonicalKeys.add(k);
  }

  const subPrefix = d.subreddit ? `[r/${d.subreddit}] ` : "";
  return {
    id: `reddit:${d.id}`,
    kind: "discussion",
    source: "reddit",
    title: `${subPrefix}${d.title}`,
    url: permalink,
    summary: truncateText(
      d.selftext?.trim() ||
        (d.url && !/reddit\.com/i.test(d.url) ? `Discussion of ${d.url}` : d.title),
      450,
    ),
    authors: d.author ? [`u/${d.author}`] : [],
    publishedAt: d.created_utc ? new Date(d.created_utc * 1000).toISOString() : undefined,
    metrics: {
      points: d.score,
      comments: d.num_comments,
    },
    tags: ["reddit", ...(d.subreddit ? [`r/${d.subreddit}`] : [])],
    links: dedupeLinks(links),
    canonicalKeys: [...canonicalKeys],
    sourceRank: rank,
  };
}

async function searchRedditOAuth(query: SearchQuery): Promise<ResearchArtifact[]> {
  const token = await getRedditOAuthToken();
  const q = toLexicalQuery(query.query, 6) || query.query.trim();
  const sort = query.sort === "recent" ? "new" : query.sort === "popular" ? "top" : "relevance";
  const t =
    query.recency === "day"
      ? "day"
      : query.recency === "week"
        ? "week"
        : query.recency === "month"
          ? "month"
          : query.recency === "year"
            ? "year"
            : "all";
  const params = new URLSearchParams({
    q,
    sort,
    t,
    limit: String(Math.min(Math.max(query.limit, 3), 12)),
    raw_json: "1",
  });
  const data = await fetchJson<{ data?: { children?: RedditListingChild[] } }>(
    `https://oauth.reddit.com/search?${params.toString()}`,
    {
      headers: {
        authorization: `Bearer ${token}`,
        "user-agent": "linux:research-mcp:0.1 (by /u/research_mcp)",
      },
      timeoutMs: 8_000,
    },
  );
  const out: ResearchArtifact[] = [];
  for (const [idx, child] of (data.data?.children ?? []).entries()) {
    if (!child.data) continue;
    const norm = normalizeRedditPost(child.data, idx);
    if (norm) out.push(norm);
  }
  return out;
}

async function searchRedditViaArdia(query: SearchQuery): Promise<{
  artifacts: ResearchArtifact[];
  warning?: string;
}> {
  const sessionDir = await mkdtemp(join(tmpdir(), "research-mcp-reddit-"));
  const q = toLexicalQuery(query.query, 6) || query.query.trim();
  const sort = query.sort === "recent" ? "new" : query.sort === "popular" ? "top" : "relevance";
  const t =
    query.recency === "day" ||
    query.recency === "week" ||
    query.recency === "month" ||
    query.recency === "year"
      ? query.recency
      : "all";
  const searchUrl = `https://old.reddit.com/search?q=${encodeURIComponent(q)}&sort=${sort}&t=${t}`;
  const limit = Math.min(Math.max(query.limit, 3), 10);

  const script = `
await new Promise(r => setTimeout(r, 1400));
const gate = await page.evaluate(() => {
  const txt = (document.body?.innerText || '').slice(0, 1000);
  if (/verify you are human|captcha|whoa there, pardner|blocked by network security/i.test(txt)) {
    return { blocked: 'Reddit presented an anti-bot/verification wall in Ardia; stopped without bypassing.' };
  }
  return { blocked: null };
});
if (gate.blocked) return { blocked: gate.blocked, rows: [] };
const rows = await page.evaluate((maxItems) => {
  const out = [];
  const items = document.querySelectorAll('.search-result-link');
  for (const el of items) {
    const titleEl = el.querySelector('a.search-title');
    const title = titleEl?.textContent?.trim() || '';
    const href = titleEl?.getAttribute('href') || '';
    const commentsEl = el.querySelector('a.search-comments');
    const commentsHref = commentsEl?.getAttribute('href') || href;
    const subEl = el.querySelector('a.search-subreddit-link');
    const sub = (subEl?.textContent || '').replace(/^r\\//i, '').trim();
    const scoreText = el.querySelector('.search-score')?.textContent || '';
    const scoreMatch = scoreText.match(/(-?\\d+)/);
    const commentsText = commentsEl?.textContent || '';
    const commentsMatch = commentsText.match(/(\\d+)/);
    const timeEl = el.querySelector('time');
    const author = el.querySelector('a.author')?.textContent?.trim() || '';
    const idMatch = commentsHref.match(/\\/comments\\/([a-z0-9]+)/i);
    if (title && idMatch) {
      out.push({
        id: idMatch[1],
        title,
        subreddit: sub || undefined,
        permalink: commentsHref.startsWith('http') ? new URL(commentsHref).pathname : commentsHref,
        url: href.startsWith('http') ? href : undefined,
        score: scoreMatch ? Number(scoreMatch[1]) : undefined,
        num_comments: commentsMatch ? Number(commentsMatch[1]) : undefined,
        author: author || undefined,
        created_utc: timeEl?.getAttribute('datetime') ? Math.floor(Date.parse(timeEl.getAttribute('datetime')) / 1000) : undefined,
      });
    }
    if (out.length >= maxItems) break;
  }
  return out;
}, ${limit});
return { blocked: null, rows };
`;

  try {
    await execFileAsync("ardia", ["browse", "open", searchUrl, "--no-changes"], {
      cwd: sessionDir,
      timeout: 15_000,
    });
    const { stdout } = await execFileAsync("ardia", ["browse", "script", "--json", script], {
      cwd: sessionDir,
      timeout: 20_000,
    });
    const parsed = unwrapArdiaJson<{
      blocked?: string | null;
      rows?: Array<NonNullable<RedditListingChild["data"]>>;
    }>(stdout);
    if (parsed?.blocked) return { artifacts: [], warning: parsed.blocked };
    const artifacts = (parsed?.rows ?? [])
      .map((row, idx) => normalizeRedditPost(row, idx))
      .filter((a): a is ResearchArtifact => Boolean(a));
    return { artifacts };
  } catch (err) {
    return { artifacts: [], warning: `Reddit Ardia search failed: ${formatError(err)}` };
  } finally {
    await execFileAsync("ardia", ["browse", "close"], { cwd: sessionDir, timeout: 5_000 }).catch(
      () => undefined,
    );
    await rm(sessionDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export interface RedditThreadData {
  id?: string;
  title: string;
  selftext?: string;
  subreddit?: string;
  author?: string;
  score?: number;
  num_comments?: number;
  permalink?: string;
  url?: string;
  created_utc?: number;
  comments: Array<{
    author?: string;
    score?: number;
    body: string;
  }>;
}

export function buildRedditThreadInspection(
  postId: string,
  post: RedditThreadData,
  maxChars: number,
  backend?: string,
): InspectionResult {
  const permalink = post.permalink
    ? post.permalink.startsWith("http")
      ? post.permalink
      : `https://www.reddit.com${post.permalink.startsWith("/") ? post.permalink : `/${post.permalink}`}`
    : `https://www.reddit.com/comments/${postId}/`;
  const canonicalKeys = new Set<string>([`reddit:${postId}`]);
  const links: ArtifactLink[] = [
    { type: "discussion", url: permalink, label: "Reddit", canonicalKey: `reddit:${postId}` },
  ];
  if (post.url && /^https?:\/\//i.test(post.url) && !/reddit\.com|redd\.it/i.test(post.url)) {
    const c = classifyUrl(post.url);
    links.push(c.link);
    for (const k of c.canonicalKeys) canonicalKeys.add(k);
  }

  const sections: Array<{ heading: string; content: string }> = [];
  if (post.selftext?.trim()) {
    const ext = extractLinksAndKeysFromText(post.selftext);
    links.push(...ext.links);
    for (const k of ext.canonicalKeys) canonicalKeys.add(k);
    sections.push({
      heading: "Post Body",
      content: truncateText(post.selftext.trim(), Math.floor(maxChars * 0.5)),
    });
  }
  const comments = post.comments
    .filter((c) => {
      const body = c.body?.trim();
      if (!body || body === "[deleted]" || body === "[removed]") return false;
      if (c.author?.toLowerCase() === "automoderator") return false;
      return true;
    })
    .slice(0, 12)
    .map((c) => {
      const ext = extractLinksAndKeysFromText(c.body.slice(0, 1500));
      links.push(...ext.links);
      for (const k of ext.canonicalKeys) canonicalKeys.add(k);
      const pts = c.score !== undefined ? ` (${c.score} pts)` : "";
      return `- **u/${c.author ?? "anon"}**${pts}: ${truncateText(c.body.trim(), 500)}`;
    });
  if (comments.length > 0) {
    sections.push({
      heading: `Top Comments (${comments.length} shown)`,
      content: truncateText(comments.join("\n"), Math.floor(maxChars * 0.6)),
    });
  }

  return {
    target: `reddit:${postId}`,
    kind: "discussion",
    source: "reddit",
    title: post.subreddit ? `[r/${post.subreddit}] ${post.title}` : post.title,
    url: permalink,
    summary: truncateText(post.selftext || post.title, 350),
    authors: post.author ? [`u/${post.author}`] : [],
    publishedAt: post.created_utc ? new Date(post.created_utc * 1000).toISOString() : undefined,
    metrics: { points: post.score, comments: post.num_comments },
    tags: ["reddit", ...(post.subreddit ? [`r/${post.subreddit}`] : [])],
    links: dedupeLinks(links),
    canonicalKeys: [...canonicalKeys],
    sections,
    meta: backend ? { backend } : undefined,
  };
}

async function inspectRedditThreadViaArdia(
  postId: string,
  maxChars: number,
): Promise<InspectionResult> {
  const sessionDir = await mkdtemp(join(tmpdir(), "research-mcp-reddit-inspect-"));
  const threadUrl = `https://old.reddit.com/comments/${encodeURIComponent(postId)}/?sort=top`;

  const script = `
await new Promise(r => setTimeout(r, 800));
const result = await page.evaluate(() => {
  const txt = (document.body?.innerText || '').slice(0, 1200);
  if (/verify you are human|captcha|whoa there, pardner|blocked by network security/i.test(txt)) {
    return { blocked: 'Reddit presented an anti-bot/verification wall in Ardia; stopped without bypassing.' };
  }
  const titleEl = document.querySelector('#siteTable .top-matter a.title') || document.querySelector('.top-matter a.title');
  const title = titleEl?.textContent?.trim() || '';
  if (!title) {
    if (/\\blog in\\b/i.test(document.title || '') || /continue with phone number|enter the 6-digit code/i.test(txt)) {
      return { blocked: 'Reddit redirected to a login screen in Ardia; sign in to Reddit in Ardia to inspect threads.' };
    }
    return { blocked: 'Could not extract Reddit thread content from page.' };
  }
  const rawHref = titleEl?.getAttribute('href') || '';
  const url = rawHref.startsWith('http') ? rawHref : undefined;
  const sub = document.querySelector('.pagename a')?.textContent?.trim() || undefined;
  const author = document.querySelector('#siteTable .tagline a.author')?.textContent?.trim() || undefined;
  const scoreRaw =
    document.querySelector('#siteTable .score.unvoted')?.getAttribute('title') ||
    document.querySelector('#siteTable .score.unvoted')?.textContent?.trim() || '';
  const scoreMatch = scoreRaw.match(/(-?\\d+)/);
  const commentsText = document.querySelector('#siteTable a.comments')?.textContent?.trim() || '';
  const commentsMatch = commentsText.match(/(\\d+)/);
  const timeAttr = document.querySelector('#siteTable .tagline time')?.getAttribute('datetime') || '';
  const created_utc = timeAttr && Number.isFinite(Date.parse(timeAttr)) ? Math.floor(Date.parse(timeAttr) / 1000) : undefined;
  const selftext = document.querySelector('#siteTable .usertext-body .md')?.innerText?.trim() || undefined;

  const comments = [];
  const commentEls = document.querySelectorAll('.commentarea > .sitetable > .thing.comment');
  for (const el of commentEls) {
    const cAuthor = el.querySelector(':scope > .entry .tagline a.author')?.textContent?.trim() || undefined;
    const cScoreRaw =
      el.querySelector(':scope > .entry .tagline .score.unvoted')?.getAttribute('title') ||
      el.querySelector(':scope > .entry .tagline .score.unvoted')?.textContent?.trim() || '';
    const cScoreMatch = cScoreRaw.match(/(-?\\d+)/);
    const cBody = el.querySelector(':scope > .entry .usertext-body .md')?.innerText?.trim() || '';
    if (cBody) {
      comments.push({
        author: cAuthor,
        score: cScoreMatch ? Number(cScoreMatch[1]) : undefined,
        body: cBody,
      });
    }
    if (comments.length >= 15) break;
  }

  return {
    blocked: null,
    post: {
      title,
      selftext,
      subreddit: sub,
      author,
      score: scoreMatch ? Number(scoreMatch[1]) : undefined,
      num_comments: commentsMatch ? Number(commentsMatch[1]) : undefined,
      permalink: location.pathname || undefined,
      url,
      created_utc,
      comments,
    },
  };
});
return result;
`;

  try {
    await execFileAsync("ardia", ["browse", "open", threadUrl, "--no-changes"], {
      cwd: sessionDir,
      timeout: 15_000,
    });
    const { stdout } = await execFileAsync("ardia", ["browse", "script", "--json", script], {
      cwd: sessionDir,
      timeout: 20_000,
    });
    const parsed = unwrapArdiaJson<{
      blocked?: string | null;
      post?: RedditThreadData;
    }>(stdout);
    if (parsed?.blocked) {
      throw new Error(parsed.blocked);
    }
    if (!parsed?.post?.title) {
      throw new Error(`Could not load Reddit thread ${postId} via Ardia.`);
    }
    return buildRedditThreadInspection(postId, parsed.post, maxChars, "ardia-reddit");
  } finally {
    await execFileAsync("ardia", ["browse", "close"], { cwd: sessionDir, timeout: 5_000 }).catch(
      () => undefined,
    );
    await rm(sessionDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function inspectRedditThread(
  postId: string,
  maxChars: number,
): Promise<InspectionResult> {
  if (hasRedditOAuthEnv()) {
    const token = await getRedditOAuthToken();
    const data = await fetchJson<
      Array<{
        data?: {
          children?: Array<{
            data?: {
              id?: string;
              title?: string;
              selftext?: string;
              subreddit?: string;
              author?: string;
              score?: number;
              num_comments?: number;
              permalink?: string;
              url?: string;
              created_utc?: number;
              body?: string;
            };
          }>;
        };
      }>
    >(`https://oauth.reddit.com/comments/${encodeURIComponent(postId)}?limit=15&sort=top&raw_json=1`, {
      headers: {
        authorization: `Bearer ${token}`,
        "user-agent": "linux:research-mcp:0.1 (by /u/research_mcp)",
      },
      timeoutMs: 10_000,
    });

    const post = data[0]?.data?.children?.[0]?.data;
    if (!post?.title) throw new Error(`Could not load Reddit thread ${postId}`);
    const comments = (data[1]?.data?.children ?? [])
      .map((c) => c.data)
      .filter((c): c is NonNullable<typeof c> & { body: string } => Boolean(c?.body?.trim()))
      .map((c) => ({ author: c.author, score: c.score, body: c.body }));

    return buildRedditThreadInspection(
      postId,
      {
        id: post.id,
        title: post.title,
        selftext: post.selftext,
        subreddit: post.subreddit,
        author: post.author,
        score: post.score,
        num_comments: post.num_comments,
        permalink: post.permalink,
        url: post.url,
        created_utc: post.created_utc,
        comments,
      },
      maxChars,
      "reddit-oauth",
    );
  }

  if (await hasArdiaBinary()) {
    return inspectRedditThreadViaArdia(postId, maxChars);
  }

  throw new Error(
    `Inspecting Reddit thread ${postId} requires REDDIT_CLIENT_ID and REDDIT_CLIENT_SECRET, or a local Ardia browser signed in to Reddit.`,
  );
}

export class RedditAdapter implements SourceAdapter {
  readonly id = "reddit" as const;
  readonly name = "Reddit (Technical & Builder Communities)";
  readonly description = "Practitioner discussions across subreddits via official Reddit OAuth or opt-in Ardia browser";
  readonly domains = ["ai", "software", "science", "general"] as const satisfies Array<
    "ai" | "software" | "science" | "general"
  >;

  async getStatus(): Promise<AdapterStatus> {
    if (hasRedditOAuthEnv()) {
      return {
        id: this.id,
        name: this.name,
        available: true,
        configured: true,
        backend: "Reddit OAuth API (REDDIT_CLIENT_ID)",
        domains: [...this.domains],
      };
    }
    const hasArdia = await hasArdiaBinary();
    if (hasArdia) {
      return {
        id: this.id,
        name: this.name,
        available: true,
        configured: false,
        backend: "ardia (opt-in via --sources reddit + inspect)",
        reason:
          "Opt-in via --sources reddit and research inspect (or set REDDIT_CLIENT_ID + REDDIT_CLIENT_SECRET for automatic API search).",
        domains: [...this.domains],
      };
    }
    return {
      id: this.id,
      name: this.name,
      available: false,
      configured: false,
      reason: "Reddit blocks unauthenticated scraping.",
      setupHint: "Set free REDDIT_CLIENT_ID + REDDIT_CLIENT_SECRET (https://www.reddit.com/prefs/apps) to enable Reddit.",
      domains: [...this.domains],
    };
  }

  async search(query: SearchQuery): Promise<SourceSearchResult> {
    const started = Date.now();
    if (hasRedditOAuthEnv()) {
      try {
        const artifacts = await searchRedditOAuth(query);
        return {
          source: this.id,
          artifacts,
          durationMs: Date.now() - started,
          backend: "reddit-oauth",
        };
      } catch (err) {
        return {
          source: this.id,
          artifacts: [],
          durationMs: Date.now() - started,
          warning: `Reddit OAuth failed: ${formatError(err)}`,
        };
      }
    }

    if (await hasArdiaBinary()) {
      const res = await searchRedditViaArdia(query);
      return {
        source: this.id,
        artifacts: res.artifacts,
        durationMs: Date.now() - started,
        backend: "ardia-reddit",
        warning: res.warning,
      };
    }

    return {
      source: this.id,
      artifacts: [],
      durationMs: Date.now() - started,
      warning: "Reddit requires REDDIT_CLIENT_ID + REDDIT_CLIENT_SECRET (or local Ardia browser).",
    };
  }
}

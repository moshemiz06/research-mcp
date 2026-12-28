export const USER_AGENT = "research-mcp/0.1 (+https://github.com/research-mcp)";

export class HttpError extends Error {
  readonly status: number;
  readonly url: string;
  readonly bodySnippet: string;

  constructor(url: string, status: number, bodySnippet: string) {
    super(`HTTP ${status} for ${url}`);
    this.name = "HttpError";
    this.status = status;
    this.url = url;
    this.bodySnippet = bodySnippet;
  }
}

export interface FetchOptions {
  method?: "GET" | "POST";
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
}

export async function fetchText(url: string, options: FetchOptions = {}): Promise<string> {
  const timeoutMs = options.timeoutMs ?? 12_000;
  const response = await fetch(url, {
    method: options.method ?? "GET",
    headers: {
      "user-agent": USER_AGENT,
      accept: "application/json, application/xml, text/plain, text/html;q=0.8, */*;q=0.5",
      ...options.headers,
    },
    body: options.body,
    signal: AbortSignal.timeout(timeoutMs),
  });

  const text = await response.text();
  if (!response.ok) {
    throw new HttpError(url, response.status, text.slice(0, 300));
  }
  return text;
}

export async function fetchJson<T>(url: string, options: FetchOptions = {}): Promise<T> {
  const text = await fetchText(url, {
    ...options,
    headers: {
      accept: "application/json",
      ...options.headers,
    },
  });
  return JSON.parse(text) as T;
}

export function stripHtml(html: string): string {
  return html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<\/(p|div|h[1-6]|li|tr|br|section|article)>/gi, "\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;|&apos;/g, "'")
    .replace(/&#x2F;/g, "/")
    .replace(/&nbsp;/g, " ")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

export function truncateText(text: string, maxChars: number): string {
  const cleaned = text.trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

/**
 * Removes noisy README/doc boilerplate (badge walls, HTML logo banners,
 * star-history images, empty HTML comments) while preserving real headings,
 * prose, tables, and code snippets.
 */
export function stripMarkdownBoilerplate(markdown: string): string {
  return markdown
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(?:div|p)[^>]*align=["']center["'][^>]*>[\s\S]*?<\/(?:div|p)>/gi, (block) => {
      // Keep plain heading text inside centered blocks, drop images/badges/links-only chrome
      const inner = block
        .replace(/<img\b[^>]*>/gi, "")
        .replace(/\[!\[[^\]]*\]\([^)]*\)\]\([^)]*\)/g, "")
        .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
        .replace(/<[^>]+>/g, " ")
        .replace(/\s+/g, " ")
        .trim();
      return inner.length > 20 ? `${inner}\n` : "";
    })
    .replace(/\[!\[[^\]]*\]\([^)]*\)\]\([^)]*\)/g, "")
    .replace(/!\[[^\]]*\]\([^)]*(?:shields\.io|badge|star-history|visitor-badge|codecov|coveralls|github\.com\/[^)]*\/workflows)[^)]*\)/gi, "")
    .replace(/<img\b[^>]*>/gi, "")
    .replace(/^\s*[-*_]{3,}\s*$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function formatError(err: unknown): string {
  if (err instanceof HttpError) {
    if (err.status === 429) return "rate limited (HTTP 429)";
    if (err.status === 401 || err.status === 403) return `auth/access denied (HTTP ${err.status})`;
    return `HTTP ${err.status}`;
  }
  if (err instanceof Error) {
    if (err.name === "TimeoutError" || err.name === "AbortError") {
      return "request timed out";
    }
    return err.message;
  }
  return String(err);
}

import type { ArtifactLink, RecencyWindow } from "../types.js";

const ARXIV_ID_NEW = /\b(\d{4}\.\d{4,5})(?:v\d+)?\b/;
const ARXIV_URL_REGEX =
  /https?:\/\/(?:www\.)?(?:export\.)?arxiv\.org\/(?:abs|pdf|html)\/(\d{4}\.\d{4,5}|[a-z-]+\/\d{7})(?:v\d+)?(?:\.pdf)?/gi;
const GITHUB_URL_REGEX =
  /https?:\/\/(?:www\.)?github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)(?:[/?#][^\s"'<>)]*)?/gi;
const HF_PAPER_URL_REGEX =
  /https?:\/\/(?:www\.)?huggingface\.co\/papers\/(\d{4}\.\d{4,5})(?:v\d+)?/gi;
const HF_ENTITY_URL_REGEX =
  /https?:\/\/(?:www\.)?huggingface\.co\/(datasets|spaces)\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)/gi;
const HF_MODEL_URL_REGEX =
  /https?:\/\/(?:www\.)?huggingface\.co\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)(?:[/?#][^\s"'<>)]*)?/gi;
const DOI_URL_REGEX = /https?:\/\/(?:dx\.)?doi\.org\/(10\.\d{4,9}\/[^\s"'<>)]+)/gi;
const GENERIC_URL_REGEX = /https?:\/\/[^\s"'<>)\]]+/gi;

const GITHUB_RESERVED_OWNERS = new Set([
  "topics",
  "search",
  "explore",
  "marketplace",
  "sponsors",
  "settings",
  "notifications",
  "issues",
  "pulls",
  "orgs",
  "features",
  "about",
  "pricing",
  "login",
  "signup",
]);

const HF_RESERVED_PREFIXES = new Set([
  "papers",
  "datasets",
  "spaces",
  "models",
  "collections",
  "blog",
  "docs",
  "posts",
  "tasks",
  "organizations",
  "settings",
  "api",
]);

export function normalizeArxivId(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;

  // Explicit arXiv DOI namespace (10.48550/arXiv.XXXX.XXXXX)
  const doiArxiv = trimmed.match(/10\.48550\/arxiv\.(\d{4}\.\d{4,5})(?:v\d+)?\b/i);
  if (doiArxiv?.[1]) return doiArxiv[1].toLowerCase();

  // Reject other DOI strings so arbitrary IEEE/Springer DOIs never manufacture arXiv IDs
  if (/^(?:doi:|https?:\/\/(?:dx\.)?doi\.org\/|10\.\d{4,9}\/)/i.test(trimmed)) {
    return undefined;
  }

  const cleaned = trimmed
    .replace(/^arxiv:/i, "")
    .replace(/^https?:\/\/(?:www\.)?(?:export\.)?arxiv\.org\/(?:abs|pdf|html)\//i, "")
    .replace(/[?#].*$/, "")
    .replace(/\.pdf$/i, "")
    .replace(/v\d+$/i, "");
  if (/^\d{4}\.\d{4,5}$/.test(cleaned) || /^[a-z-]+\/\d{7}$/i.test(cleaned)) {
    return cleaned.toLowerCase();
  }
  return undefined;
}

export function normalizeGithubRepo(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;

  let pathPart: string;
  if (/^github:/i.test(trimmed)) {
    pathPart = trimmed.replace(/^github:/i, "");
  } else if (/^git@github\.com:/i.test(trimmed)) {
    pathPart = trimmed.replace(/^git@github\.com:/i, "");
  } else if (/^(?:git\+)?(?:https?|ssh|git):\/\//i.test(trimmed)) {
    const normalizedScheme = trimmed.replace(/^git\+/i, "").replace(/^ssh:\/\//i, "https://").replace(/^git:\/\//i, "https://");
    let parsed: URL;
    try {
      parsed = new URL(normalizedScheme);
    } catch {
      return undefined;
    }
    const host = parsed.hostname.replace(/^www\./i, "").toLowerCase();
    if (host !== "github.com") return undefined;
    pathPart = parsed.pathname;
  } else if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\.git)?$/.test(trimmed)) {
    pathPart = trimmed;
  } else {
    return undefined;
  }

  const parts = pathPart.split(/[/?#]/).filter(Boolean);
  const owner = parts[0];
  const repo = parts[1];
  if (!owner || !repo) return undefined;
  const ownerLower = owner.toLowerCase();
  if (GITHUB_RESERVED_OWNERS.has(ownerLower)) return undefined;
  if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(owner)) return undefined;
  const cleanRepo = repo.replace(/\.git$/i, "").replace(/[.,;:!?]+$/, "");
  if (!cleanRepo || !/^[A-Za-z0-9_.-]+$/.test(cleanRepo)) return undefined;
  return `${ownerLower}/${cleanRepo.toLowerCase()}`;
}

export function normalizeDoi(raw: string): string | undefined {
  const cleaned = raw
    .trim()
    .replace(/^doi:/i, "")
    .replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, "")
    .replace(/[.,;:!?)]+$/, "")
    .toLowerCase();
  if (/^10\.\d{4,9}\/\S+$/.test(cleaned)) {
    return cleaned;
  }
  return undefined;
}

export function normalizeUrl(raw: string): string | undefined {
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== "http:" && u.protocol !== "https:") return undefined;
    u.hash = "";
    // Strip common tracking query params
    for (const key of [...u.searchParams.keys()]) {
      if (key.startsWith("utm_") || key === "ref" || key === "s" || key === "t") {
        u.searchParams.delete(key);
      }
    }
    const host = u.hostname.replace(/^www\./, "").toLowerCase();
    const path = u.pathname.replace(/\/+$/, "") || "/";
    const search = u.searchParams.toString();
    return `${host}${path}${search ? `?${search}` : ""}`;
  } catch {
    return undefined;
  }
}

export function classifyUrl(rawUrl: string): {
  link: ArtifactLink;
  canonicalKeys: string[];
} {
  const cleanedUrl = rawUrl.trim().replace(/[.,;:!?)>\]]+$/, "");
  const keys: string[] = [];

  const ghRepo = /github\.com\//i.test(cleanedUrl) ? normalizeGithubRepo(cleanedUrl) : undefined;
  if (ghRepo) {
    const key = `github:${ghRepo}`;
    keys.push(key);
    return {
      link: { type: "github", url: `https://github.com/${ghRepo}`, canonicalKey: key },
      canonicalKeys: keys,
    };
  }

  if (/arxiv\.org\//i.test(cleanedUrl)) {
    const arxivId = normalizeArxivId(cleanedUrl);
    if (arxivId) {
      const key = `arxiv:${arxivId}`;
      keys.push(key);
      const isPdf = /\/pdf\//i.test(cleanedUrl);
      return {
        link: {
          type: isPdf ? "pdf" : "arxiv",
          url: isPdf ? `https://arxiv.org/pdf/${arxivId}.pdf` : `https://arxiv.org/abs/${arxivId}`,
          canonicalKey: key,
        },
        canonicalKeys: keys,
      };
    }
  }

  if (/huggingface\.co\/papers\//i.test(cleanedUrl)) {
    const arxivId = normalizeArxivId(cleanedUrl.replace(/.*\/papers\//i, ""));
    if (arxivId) {
      const key = `arxiv:${arxivId}`;
      keys.push(key);
      return {
        link: {
          type: "huggingface",
          url: `https://huggingface.co/papers/${arxivId}`,
          canonicalKey: key,
        },
        canonicalKeys: keys,
      };
    }
  }

  if (/huggingface\.co\//i.test(cleanedUrl)) {
    const entityMatch = cleanedUrl.match(
      /huggingface\.co\/(datasets|spaces)\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)/i,
    );
    if (entityMatch?.[1] && entityMatch[2]) {
      const kind = entityMatch[1].toLowerCase() === "datasets" ? "dataset" : "space";
      const slug = entityMatch[2].toLowerCase();
      const key = `hf:${kind}:${slug}`;
      keys.push(key);
      return {
        link: { type: "huggingface", url: cleanedUrl, canonicalKey: key },
        canonicalKeys: keys,
      };
    }
    const modelMatch = cleanedUrl.match(/huggingface\.co\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)/i);
    if (modelMatch?.[1] && modelMatch[2] && !HF_RESERVED_PREFIXES.has(modelMatch[1].toLowerCase())) {
      const slug = `${modelMatch[1].toLowerCase()}/${modelMatch[2].toLowerCase()}`;
      const key = `hf:model:${slug}`;
      keys.push(key);
      return {
        link: { type: "huggingface", url: `https://huggingface.co/${slug}`, canonicalKey: key },
        canonicalKeys: keys,
      };
    }
  }

  if (/openreview\.net\/forum\?id=/i.test(cleanedUrl)) {
    const m = cleanedUrl.match(/openreview\.net\/forum\?id=([A-Za-z0-9_-]+)/i);
    if (m?.[1]) {
      const key = `openreview:${m[1]}`;
      keys.push(key);
      return {
        link: {
          type: "openreview",
          url: `https://openreview.net/forum?id=${m[1]}`,
          canonicalKey: key,
        },
        canonicalKeys: keys,
      };
    }
  }

  if (/doi\.org\//i.test(cleanedUrl)) {
    const doi = normalizeDoi(cleanedUrl);
    if (doi) {
      const key = `doi:${doi}`;
      keys.push(key);
      const arxivFromDoi = normalizeArxivId(doi);
      if (arxivFromDoi) keys.push(`arxiv:${arxivFromDoi}`);
      return {
        link: { type: "doi", url: `https://doi.org/${doi}`, canonicalKey: key },
        canonicalKeys: keys,
      };
    }
  }

  const normUrl = normalizeUrl(cleanedUrl);
  if (normUrl) keys.push(`url:${normUrl}`);
  return {
    link: { type: "other", url: cleanedUrl, canonicalKey: normUrl ? `url:${normUrl}` : undefined },
    canonicalKeys: keys,
  };
}

export function extractLinksAndKeysFromText(text: string): {
  links: ArtifactLink[];
  canonicalKeys: string[];
} {
  if (!text) return { links: [], canonicalKeys: [] };

  const seenUrls = new Set<string>();
  const links: ArtifactLink[] = [];
  const keySet = new Set<string>();

  const addRawUrl = (rawUrl: string) => {
    const cleaned = rawUrl.trim().replace(/[.,;:!?)>\]]+$/, "");
    if (!cleaned || seenUrls.has(cleaned)) return;
    seenUrls.add(cleaned);
    const classified = classifyUrl(cleaned);
    links.push(classified.link);
    for (const k of classified.canonicalKeys) keySet.add(k);
  };

  for (const regex of [
    GITHUB_URL_REGEX,
    ARXIV_URL_REGEX,
    HF_PAPER_URL_REGEX,
    HF_ENTITY_URL_REGEX,
    HF_MODEL_URL_REGEX,
    DOI_URL_REGEX,
  ]) {
    regex.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(text)) !== null) {
      addRawUrl(match[0]);
    }
  }

  // Also capture explicit "arXiv:2501.12345" mentions even without full URL
  const arxivMention = /\barXiv:\s*(\d{4}\.\d{4,5})(?:v\d+)?\b/gi;
  let m: RegExpExecArray | null;
  while ((m = arxivMention.exec(text)) !== null) {
    if (m[1]) {
      const id = m[1].toLowerCase();
      keySet.add(`arxiv:${id}`);
      const url = `https://arxiv.org/abs/${id}`;
      if (!seenUrls.has(url)) {
        seenUrls.add(url);
        links.push({ type: "arxiv", url, canonicalKey: `arxiv:${id}` });
      }
    }
  }

  return { links, canonicalKeys: [...keySet] };
}

export function extractAllUrls(text: string): string[] {
  if (!text) return [];
  GENERIC_URL_REGEX.lastIndex = 0;
  const out = new Set<string>();
  let match: RegExpExecArray | null;
  while ((match = GENERIC_URL_REGEX.exec(text)) !== null) {
    const cleaned = match[0].replace(/[.,;:!?)>\]]+$/, "");
    if (cleaned) out.add(cleaned);
  }
  return [...out];
}

export function dedupeLinks(links: ArtifactLink[]): ArtifactLink[] {
  const seen = new Set<string>();
  const result: ArtifactLink[] = [];
  for (const link of links) {
    // Dedupe by destination URL so distinct destinations for the same paper (abs, pdf, HF) are all preserved
    const key = normalizeUrl(link.url) ?? link.url;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(link);
  }
  return result;
}

export function recencyToCutoffDate(recency: RecencyWindow, now = new Date()): Date | undefined {
  if (recency === "any") return undefined;
  const days: Record<Exclude<RecencyWindow, "any">, number> = {
    day: 2, // 48h buffer for timezones & indexing lag
    week: 7,
    month: 30,
    year: 365,
  };
  return new Date(now.getTime() - days[recency] * 24 * 60 * 60 * 1000);
}

export function toIsoDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

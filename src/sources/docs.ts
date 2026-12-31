import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type {
  AdapterStatus,
  ResearchArtifact,
  SearchQuery,
  SourceAdapter,
  SourceSearchResult,
} from "../types.js";
import { fetchText, formatError, truncateText } from "../utils/http.js";
import { classifyUrl } from "../utils/identifiers.js";
import { expandQueryConcepts, tokenizeStemmed } from "../utils/query.js";

export interface DocsSourceConfig {
  name: string;
  llmsTxtUrl: string;
  aliases: string[];
  tags: string[];
}

export const DEFAULT_DOCS_SOURCES: DocsSourceConfig[] = [
  {
    name: "Anthropic Docs",
    llmsTxtUrl: "https://docs.anthropic.com/llms.txt",
    aliases: ["anthropic", "claude", "claude code", "messages api", "prompt caching"],
    tags: ["ai", "docs", "anthropic"],
  },
  {
    name: "OpenAI Platform Docs",
    llmsTxtUrl: "https://platform.openai.com/llms.txt",
    aliases: ["openai", "codex", "gpt", "responses api", "chatgpt api"],
    tags: ["ai", "docs", "openai"],
  },
  {
    name: "Hugging Face Transformers Docs",
    llmsTxtUrl: "https://huggingface.co/docs/transformers/llms.txt",
    aliases: ["transformers", "huggingface", "hugging face", "hf"],
    tags: ["ai", "docs", "huggingface"],
  },
  {
    name: "GitHub Docs",
    llmsTxtUrl: "https://docs.github.com/llms.txt",
    aliases: ["github", "github actions", "gh cli", "copilot"],
    tags: ["software", "docs", "github"],
  },
  {
    name: "Cloudflare Developers",
    llmsTxtUrl: "https://developers.cloudflare.com/llms.txt",
    aliases: ["cloudflare", "workers", "wrangler", "d1", "r2", "durable objects"],
    tags: ["software", "docs", "cloudflare"],
  },
  {
    name: "Cursor Docs",
    llmsTxtUrl: "https://docs.cursor.com/llms.txt",
    aliases: ["cursor"],
    tags: ["ai", "software", "docs"],
  },
  {
    name: "Modal Docs",
    llmsTxtUrl: "https://modal.com/docs/llms.txt",
    aliases: ["modal"],
    tags: ["ai", "software", "docs"],
  },
  {
    name: "DuckDB Docs",
    llmsTxtUrl: "https://duckdb.org/llms.txt",
    aliases: ["duckdb"],
    tags: ["software", "data", "docs"],
  },
  {
    name: "Pydantic Docs",
    llmsTxtUrl: "https://docs.pydantic.dev/latest/llms.txt",
    aliases: ["pydantic", "pydantic-ai"],
    tags: ["software", "python", "docs"],
  },
  {
    name: "Svelte Docs",
    llmsTxtUrl: "https://svelte.dev/llms.txt",
    aliases: ["svelte", "sveltekit"],
    tags: ["software", "web", "docs"],
  },
  {
    name: "Vite Docs",
    llmsTxtUrl: "https://vite.dev/llms.txt",
    aliases: ["vite", "vitest"],
    tags: ["software", "web", "docs"],
  },
  {
    name: "Bun Docs",
    llmsTxtUrl: "https://bun.sh/llms.txt",
    aliases: ["bun"],
    tags: ["software", "runtime", "docs"],
  },
  {
    name: "Deno Docs",
    llmsTxtUrl: "https://docs.deno.com/llms.txt",
    aliases: ["deno"],
    tags: ["software", "runtime", "docs"],
  },
  {
    name: "Next.js Docs",
    llmsTxtUrl: "https://nextjs.org/docs/llms.txt",
    aliases: ["nextjs", "next.js"],
    tags: ["software", "web", "docs"],
  },
  {
    name: "Vercel Docs",
    llmsTxtUrl: "https://vercel.com/docs/llms.txt",
    aliases: ["vercel", "ai sdk"],
    tags: ["software", "web", "docs"],
  },
  {
    name: "Supabase Docs",
    llmsTxtUrl: "https://supabase.com/llms.txt",
    aliases: ["supabase"],
    tags: ["software", "database", "docs"],
  },
  {
    name: "Drizzle ORM Docs",
    llmsTxtUrl: "https://orm.drizzle.team/llms.txt",
    aliases: ["drizzle"],
    tags: ["software", "database", "docs"],
  },
  {
    name: "Stripe Docs",
    llmsTxtUrl: "https://docs.stripe.com/llms.txt",
    aliases: ["stripe"],
    tags: ["software", "api", "docs"],
  },
];

export interface ParsedLlmsEntry {
  title: string;
  url: string;
  description: string;
  section?: string;
}

/**
 * Parses standard llms.txt markdown entries (`- [Title](https://...): Optional description`)
 * while preserving the nearest markdown `## Section` heading as context.
 */
export function parseLlmsTxt(raw: string, baseUrl: string): ParsedLlmsEntry[] {
  const entries: ParsedLlmsEntry[] = [];
  const seen = new Set<string>();
  let currentSection: string | undefined;

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const headingMatch = trimmed.match(/^#{1,3}\s+(.+)$/);
    if (headingMatch?.[1]) {
      currentSection = headingMatch[1].trim();
      continue;
    }

    const linkMatch = trimmed.match(/\[([^\]]{2,160})\]\(([^)\s]+)\)(?:\s*[:—–-]\s*(.*))?/);
    if (!linkMatch?.[1] || !linkMatch[2]) continue;

    let resolvedUrl = linkMatch[2].trim();
    if (!/^https?:\/\//i.test(resolvedUrl)) {
      try {
        resolvedUrl = new URL(resolvedUrl, baseUrl).toString();
      } catch {
        continue;
      }
    }
    if (seen.has(resolvedUrl)) continue;
    seen.add(resolvedUrl);

    entries.push({
      title: linkMatch[1].trim(),
      url: resolvedUrl,
      description: (linkMatch[3] ?? "").trim(),
      section: currentSection,
    });
  }
  return entries;
}

const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const memoryDocCache = new Map<string, { updatedAt: number; entries: ParsedLlmsEntry[] }>();

function userDocsPath(): string {
  const xdgConfig = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
  return join(xdgConfig, "research-mcp", "docs.json");
}

function docDiskCachePath(name: string): string {
  const xdgCache = process.env.XDG_CACHE_HOME || join(homedir(), ".cache");
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  return join(xdgCache, "research-mcp", "docs-cache", `${slug}.json`);
}

async function loadAllDocsSources(): Promise<DocsSourceConfig[]> {
  try {
    const raw = await readFile(userDocsPath(), "utf8");
    const parsed = JSON.parse(raw) as unknown[];
    if (Array.isArray(parsed)) {
      const extra: DocsSourceConfig[] = [];
      for (const item of parsed) {
        if (!item || typeof item !== "object") continue;
        const obj = item as Record<string, unknown>;
        if (typeof obj.name !== "string" || typeof obj.llmsTxtUrl !== "string") continue;
        const aliases = Array.isArray(obj.aliases)
          ? obj.aliases.filter((a): a is string => typeof a === "string")
          : [obj.name.toLowerCase()];
        const tags = Array.isArray(obj.tags)
          ? obj.tags.filter((t): t is string => typeof t === "string")
          : ["docs"];
        extra.push({ name: obj.name, llmsTxtUrl: obj.llmsTxtUrl, aliases, tags });
      }
      return [...DEFAULT_DOCS_SOURCES, ...extra];
    }
  } catch {
    // No custom docs.json
  }
  return DEFAULT_DOCS_SOURCES;
}

export function matchDocsVendors(query: string, sources: DocsSourceConfig[]): DocsSourceConfig[] {
  const lower = query.toLowerCase();
  const matched: DocsSourceConfig[] = [];
  for (const src of sources) {
    const hits = src.aliases.some((alias) => {
      const escaped = alias.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return new RegExp(`\\b${escaped}\\b`, "i").test(lower);
    });
    if (hits) matched.push(src);
  }
  return matched.slice(0, 3);
}

async function fetchVendorEntries(
  src: DocsSourceConfig,
  timeoutMs: number,
): Promise<ParsedLlmsEntry[]> {
  const now = Date.now();
  const mem = memoryDocCache.get(src.llmsTxtUrl);
  if (mem && now - mem.updatedAt < CACHE_TTL_MS) return mem.entries;

  const diskPath = docDiskCachePath(src.name);
  try {
    const raw = await readFile(diskPath, "utf8");
    const cached = JSON.parse(raw) as { updatedAt: number; entries: ParsedLlmsEntry[] };
    if (cached.updatedAt && Array.isArray(cached.entries) && now - cached.updatedAt < CACHE_TTL_MS) {
      memoryDocCache.set(src.llmsTxtUrl, cached);
      return cached.entries;
    }
  } catch {
    // Cache miss
  }

  const text = await fetchText(src.llmsTxtUrl, {
    headers: { accept: "text/plain, text/markdown, */*" },
    timeoutMs,
  });
  const entries = parseLlmsTxt(text, src.llmsTxtUrl);
  if (entries.length > 0) {
    const snapshot = { updatedAt: now, entries };
    memoryDocCache.set(src.llmsTxtUrl, snapshot);
    await mkdir(dirname(diskPath), { recursive: true }).catch(() => undefined);
    await writeFile(diskPath, JSON.stringify(snapshot), "utf8").catch(() => undefined);
  }
  return entries;
}

export class DocsAdapter implements SourceAdapter {
  readonly id = "docs" as const;
  readonly name = "Official Tech & AI Docs (llms.txt)";
  readonly description =
    "Official vendor documentation and changelogs via llms.txt (Anthropic, OpenAI, HF Transformers, GitHub, Cloudflare, DuckDB, Pydantic, Svelte, Vite, Bun, Deno, Next.js, Vercel, Supabase, Drizzle, Modal, Cursor, Stripe)";
  readonly domains = ["ai", "software", "general"] as const satisfies Array<
    "ai" | "software" | "general"
  >;

  async getStatus(): Promise<AdapterStatus> {
    const all = await loadAllDocsSources();
    return {
      id: this.id,
      name: this.name,
      available: true,
      configured: true,
      backend: `${all.length} official llms.txt indexes (6h disk cache, vendor-matched)`,
      setupHint: `Add custom llms.txt indexes in ${userDocsPath()} as [{"name":"...","llmsTxtUrl":"...","aliases":["..."],"tags":["docs"]}].`,
      domains: [...this.domains],
    };
  }

  async search(query: SearchQuery): Promise<SourceSearchResult> {
    const started = Date.now();
    try {
      const allSources = await loadAllDocsSources();
      const matchedVendors = matchDocsVendors(query.query, allSources);
      if (matchedVendors.length === 0) {
        return {
          source: this.id,
          artifacts: [],
          durationMs: Date.now() - started,
          backend: "no vendor match (zero network)",
        };
      }

      const timeoutMs = query.deadlineMs
        ? Math.max(1_000, Math.min(5_000, query.deadlineMs - 200))
        : 5_000;

      const settled = await Promise.allSettled(
        matchedVendors.map(async (vendor) => ({
          vendor,
          entries: await fetchVendorEntries(vendor, timeoutMs),
        })),
      );

      const concepts = expandQueryConcepts(query.query);
      const scored: Array<{ vendor: DocsSourceConfig; entry: ParsedLlmsEntry; score: number }> = [];
      const warnings: string[] = [];

      for (let i = 0; i < matchedVendors.length; i++) {
        const res = settled[i]!;
        if (res.status === "rejected") {
          warnings.push(`${matchedVendors[i]!.name}: ${formatError(res.reason)}`);
          continue;
        }
        const { vendor, entries } = res.value;
        for (const entry of entries) {
          const titleToks = tokenizeStemmed(`${entry.title} ${entry.section ?? ""}`);
          const bodyToks = tokenizeStemmed(`${entry.description} ${entry.url} ${vendor.name}`);
          let hits = 0;
          for (const group of concepts) {
            let tHit = false;
            let bHit = false;
            for (const v of group) {
              if (titleToks.has(v)) {
                tHit = true;
                break;
              }
              if (!bHit && bodyToks.has(v)) bHit = true;
            }
            if (tHit) hits += 1.0;
            else if (bHit) hits += 0.55;
          }
          const ratio = concepts.length > 0 ? hits / concepts.length : 0.5;
          if (ratio >= 0.35) {
            scored.push({ vendor, entry, score: ratio });
          }
        }
      }

      scored.sort((a, b) => b.score - a.score);

      const artifacts: ResearchArtifact[] = scored
        .slice(0, query.limit)
        .map(({ vendor, entry }, idx) => {
          const classified = classifyUrl(entry.url);
          const sectionSuffix = entry.section ? ` [${entry.section}]` : "";
          return {
            id: `doc:${classified.canonicalKeys[0] ?? entry.url}`,
            kind: "webpage",
            source: "docs",
            title: `${entry.title} (${vendor.name}${sectionSuffix})`,
            url: entry.url,
            summary: truncateText(
              entry.description || `Official documentation page from ${vendor.name}`,
              450,
            ),
            authors: [vendor.name],
            metrics: {},
            tags: ["official-docs", ...vendor.tags].slice(0, 6),
            links: [{ ...classified.link, label: vendor.name }],
            canonicalKeys: classified.canonicalKeys,
            sourceRank: idx,
          };
        });

      return {
        source: this.id,
        artifacts,
        durationMs: Date.now() - started,
        backend: matchedVendors.map((v) => v.name).join(", "),
        warning: warnings.length > 0 ? warnings.join("; ") : undefined,
      };
    } catch (err) {
      return {
        source: this.id,
        artifacts: [],
        durationMs: Date.now() - started,
        warning: `Official docs search failed: ${formatError(err)}`,
      };
    }
  }
}

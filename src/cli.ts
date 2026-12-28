#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ResearchEngine } from "./core/engine.js";
import { addWatch, loadRadarState, removeWatch, runRadar } from "./core/radar.js";
import {
  formatBriefOutput,
  formatInspectionOutput,
  formatRadarOutput,
  formatRelatedOutput,
  formatSearchOutput,
  formatSourcesOutput,
  formatTrendingOutput,
  formatWatchList,
} from "./format.js";
import { createResearchServer } from "./server.js";
import type { DomainCategory, RecencyWindow, SortMode, SourceId } from "./types.js";

interface ParsedArgs {
  positionals: string[];
  values: Map<string, string>;
  flags: Set<string>;
}

const VALUE_FLAGS = new Set([
  "--domain",
  "-d",
  "--sources",
  "-s",
  "--recency",
  "-r",
  "--sort",
  "--limit",
  "-n",
  "--lang",
  "--language",
  "--cat",
  "--arxiv-category",
  "--x-handles",
  "--max-chars",
  "--path",
  "-p",
  "--inspect-top",
]);

const VALID_DOMAINS = new Set<DomainCategory>(["auto", "ai", "science", "math", "software", "general"]);
const VALID_RECENCY = new Set<RecencyWindow>(["day", "week", "month", "year", "any"]);
const VALID_SORT = new Set<SortMode>(["relevance", "recent", "popular"]);
const VALID_SOURCES = new Set<SourceId>([
  "github",
  "github_issues",
  "huggingface",
  "arxiv",
  "openreview",
  "openalex",
  "europepmc",
  "semanticscholar",
  "lesswrong",
  "datasets",
  "stackexchange",
  "blogs",
  "hackernews",
  "bluesky",
  "packages",
  "x",
  "exa",
]);

function parseArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = [];
  const values = new Map<string, string>();
  const flags = new Set<string>();

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    const eqIdx = arg.indexOf("=");
    if (arg.startsWith("--") && eqIdx !== -1) {
      const k = arg.slice(0, eqIdx);
      const v = arg.slice(eqIdx + 1);
      if (!v) throw new Error(`Flag "${k}" requires a non-empty value.`);
      values.set(k, v);
      continue;
    }
    if (VALUE_FLAGS.has(arg)) {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("-")) {
        throw new Error(`Flag "${arg}" requires a value.`);
      }
      values.set(arg, next);
      i += 1;
      continue;
    }
    if (arg.startsWith("-")) {
      flags.add(arg);
      continue;
    }
    positionals.push(arg);
  }
  return { positionals, values, flags };
}

function parseDomain(raw?: string): DomainCategory {
  if (!raw) return "auto";
  if (!VALID_DOMAINS.has(raw as DomainCategory)) {
    throw new Error(`Invalid --domain "${raw}". Valid values: ${[...VALID_DOMAINS].join(", ")}.`);
  }
  return raw as DomainCategory;
}

function parseRecency(raw?: string, fallback: RecencyWindow = "any"): RecencyWindow {
  if (!raw) return fallback;
  if (!VALID_RECENCY.has(raw as RecencyWindow)) {
    throw new Error(`Invalid --recency "${raw}". Valid values: ${[...VALID_RECENCY].join(", ")}.`);
  }
  return raw as RecencyWindow;
}

function parseSort(raw?: string): SortMode {
  if (!raw) return "relevance";
  if (!VALID_SORT.has(raw as SortMode)) {
    throw new Error(`Invalid --sort "${raw}". Valid values: ${[...VALID_SORT].join(", ")}.`);
  }
  return raw as SortMode;
}

function parseSources(raw?: string): SourceId[] | undefined {
  if (!raw) return undefined;
  const ids = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (ids.length === 0) throw new Error("--sources requires at least one source ID.");
  for (const id of ids) {
    if (!VALID_SOURCES.has(id as SourceId)) {
      throw new Error(`Unknown source "${id}". Valid sources: ${[...VALID_SOURCES].join(", ")}.`);
    }
  }
  return ids as SourceId[];
}

function parsePositiveInt(raw: string | undefined, flagName: string, fallback: number): number {
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) {
    throw new Error(`${flagName} must be a positive integer (got "${raw}").`);
  }
  return n;
}

function getVal(parsed: ParsedArgs, ...keys: string[]): string | undefined {
  for (const k of keys) {
    const v = parsed.values.get(k);
    if (v !== undefined) return v;
  }
  return undefined;
}

const HELP_TEXT = `research — Autonomous multi-source research CLI & MCP server

Commands:
  research brief "<query>" [options]     Single-call dossier: search + auto-inspect top 3 hits
                                         (boilerplate-stripped, token-budgeted)
  research search "<query>" [options]    Fan-out search across GitHub, HF, arXiv, OpenReview,
                                         OpenAlex, Europe PMC, Blogs (RSS), LessWrong, Kaggle/Zenodo,
                                         StackExchange, HN, Bluesky, npm/crates (+ optional X)
  research trending [topic] [options]    Fresh HF Daily Papers, fast-moving GitHub repos, HN & Bluesky
  research inspect <id-or-url> [options] Deep-read a repo README or --path file/dir, paper (+ PDF/HTML),
                                         HF model/dataset/collection, LessWrong post, PyPI pkg, or HN thread
  research related <id-or-url> [options] Citation/reference graph, linked code, discussions & similar repos
  research watch <add|list|rm> [...]     Manage saved topic watches for incremental radar sweeps
  research radar [topic] [--peek]        Show ONLY new unseen items since your last check
  research sources [--json]              List all sources, auth/backend status, and setup hints
  research mcp                           Start the MCP server over stdio (same as \`research-mcp\`)

Common options:
  -d, --domain <auto|ai|science|math|software|general>
  -s, --sources <a,b,...>                Explicit source IDs (e.g. github,blogs,openreview,datasets,x)
  --with-x                               Include X/Twitter (via local Ardia Grok or XAI_API_KEY)
  -r, --recency <day|week|month|year|any>
  --sort <relevance|recent|popular>
  -n, --limit <1-30>
  --inspect-top <1-5>                    (brief) Number of top clusters to deep-inspect (default: 3)
  -p, --path <repo/subpath>              (inspect) Specific file or directory inside a GitHub repo
  --full                                 (inspect) Fetch arXiv HTML or PDF full-text excerpt
  --max-chars <N>                        Max chars budget (inspect default: 8000; brief default: 12000)
  --peek                                 (radar) Preview unseen items without marking them as seen
  --lang <language>                      GitHub language filter (e.g. python, rust, typescript)
  --cat <arxivCategory>                  arXiv category filter (e.g. cs.AI, math.NT)
  --x-handles <@a,@b>                    Focus X search on specific handles
  --json                                 Emit machine-readable JSON instead of Markdown`;

export async function runCli(argv: string[]): Promise<void> {
  const [rawCmd, ...rest] = argv;
  if (!rawCmd || rawCmd === "--help" || rawCmd === "-h" || rawCmd === "help") {
    console.log(HELP_TEXT);
    return;
  }

  const cmd = rawCmd.replace(/^--/, "");

  if (cmd === "mcp") {
    const server = createResearchServer();
    const transport = new StdioServerTransport();
    await server.connect(transport);
    return;
  }

  const parsed = parseArgs(rest);
  const asJson = parsed.flags.has("--json");
  const engine = new ResearchEngine();

  if (cmd === "sources") {
    const statuses = await engine.listSources();
    console.log(asJson ? JSON.stringify(statuses, null, 2) : formatSourcesOutput(statuses));
    return;
  }

  if (cmd === "brief") {
    const query = parsed.positionals.join(" ").trim();
    if (!query) {
      console.error('Usage: research brief "<query>" [--domain ...] [--inspect-top 3] [--max-chars 12000] [--with-x] [--json]');
      process.exit(1);
    }
    const rawHandles = getVal(parsed, "--x-handles");
    const result = await engine.brief({
      query,
      domain: parseDomain(getVal(parsed, "--domain", "-d")),
      sources: parseSources(getVal(parsed, "--sources", "-s")),
      includeX: parsed.flags.has("--with-x"),
      recency: parseRecency(getVal(parsed, "--recency", "-r"), "any"),
      sort: parseSort(getVal(parsed, "--sort")),
      limit: parsePositiveInt(getVal(parsed, "--limit", "-n"), "--limit", 10),
      inspectTop: parsePositiveInt(getVal(parsed, "--inspect-top"), "--inspect-top", 3),
      maxChars: getVal(parsed, "--max-chars")
        ? parsePositiveInt(getVal(parsed, "--max-chars"), "--max-chars", 12_000)
        : undefined,
      filters: {
        language: getVal(parsed, "--lang", "--language"),
        arxivCategory: getVal(parsed, "--cat", "--arxiv-category"),
        xHandles: rawHandles
          ? rawHandles.split(",").map((h) => h.trim()).filter(Boolean)
          : undefined,
      },
    });
    console.log(asJson ? JSON.stringify(result, null, 2) : formatBriefOutput(result));
    return;
  }

  if (cmd === "search") {
    const query = parsed.positionals.join(" ").trim();
    if (!query) {
      console.error('Usage: research search "<query>" [--domain auto|ai|science|math|software|general] [--with-x] [--json]');
      process.exit(1);
    }
    const rawHandles = getVal(parsed, "--x-handles");
    const result = await engine.search({
      query,
      domain: parseDomain(getVal(parsed, "--domain", "-d")),
      sources: parseSources(getVal(parsed, "--sources", "-s")),
      includeX: parsed.flags.has("--with-x"),
      recency: parseRecency(getVal(parsed, "--recency", "-r"), "any"),
      sort: parseSort(getVal(parsed, "--sort")),
      limit: parsePositiveInt(getVal(parsed, "--limit", "-n"), "--limit", 12),
      filters: {
        language: getVal(parsed, "--lang", "--language"),
        arxivCategory: getVal(parsed, "--cat", "--arxiv-category"),
        xHandles: rawHandles
          ? rawHandles.split(",").map((h) => h.trim()).filter(Boolean)
          : undefined,
      },
    });
    console.log(asJson ? JSON.stringify(result, null, 2) : formatSearchOutput(result));
    return;
  }

  if (cmd === "trending") {
    const topic = parsed.positionals.join(" ").trim() || undefined;
    const result = await engine.trending({
      topic,
      domain: parseDomain(getVal(parsed, "--domain", "-d")),
      limit: parsePositiveInt(getVal(parsed, "--limit", "-n"), "--limit", 12),
    });
    console.log(asJson ? JSON.stringify(result, null, 2) : formatTrendingOutput(result));
    return;
  }

  if (cmd === "inspect") {
    const target = parsed.positionals[0];
    if (!target) {
      console.error("Usage: research inspect <id-or-url> [--path dir/file] [--full] [--max-chars N] [--json]");
      process.exit(1);
    }
    const result = await engine.inspect(target, {
      includeFullText: parsed.flags.has("--full"),
      path: getVal(parsed, "--path", "-p"),
      maxChars: getVal(parsed, "--max-chars") ? Number(getVal(parsed, "--max-chars")) : undefined,
    });
    console.log(asJson ? JSON.stringify(result, null, 2) : formatInspectionOutput(result));
    return;
  }

  if (cmd === "related") {
    const target = parsed.positionals[0];
    if (!target) {
      console.error("Usage: research related <id-or-url> [--limit N] [--json]");
      process.exit(1);
    }
    const result = await engine.findRelated(target, Number(getVal(parsed, "--limit", "-n") ?? 8));
    console.log(asJson ? JSON.stringify(result, null, 2) : formatRelatedOutput(result));
    return;
  }

  if (cmd === "watch") {
    const sub = parsed.positionals[0] || "list";
    if (sub === "list" || sub === "ls") {
      const state = await loadRadarState();
      console.log(asJson ? JSON.stringify(state.watches, null, 2) : formatWatchList(state.watches));
      return;
    }
    if (sub === "add") {
      const query = parsed.positionals.slice(1).join(" ").trim();
      if (!query) {
        console.error('Usage: research watch add "<query>" [--domain auto|ai|science|math|software] [--recency week|month] [--with-x]');
        process.exit(1);
      }
      const watch = await addWatch(query, {
        domain: parseDomain(getVal(parsed, "--domain", "-d")),
        recency: parseRecency(getVal(parsed, "--recency", "-r"), "month"),
        includeX: parsed.flags.has("--with-x"),
      });
      console.log(
        asJson
          ? JSON.stringify(watch, null, 2)
          : `Watching "${watch.query}" (\`${watch.id}\`, domain: ${watch.domain}, window: ${watch.recency}). Run \`research radar\` to check for new items.`,
      );
      return;
    }
    if (sub === "rm" || sub === "remove" || sub === "delete") {
      const idOrQuery = parsed.positionals.slice(1).join(" ").trim();
      if (!idOrQuery) {
        console.error("Usage: research watch rm <id-or-query>");
        process.exit(1);
      }
      const removed = await removeWatch(idOrQuery);
      if (!removed) {
        console.error(`No watch matching "${idOrQuery}".`);
        process.exit(1);
      }
      console.log(asJson ? JSON.stringify(removed, null, 2) : `Removed watch "${removed.query}" (\`${removed.id}\`).`);
      return;
    }
    console.error(`Unknown watch subcommand "${sub}". Use: add, list, rm`);
    process.exit(1);
  }

  if (cmd === "radar") {
    const topic = parsed.positionals.join(" ").trim() || undefined;
    const output = await runRadar(engine, {
      topic,
      limit: Number(getVal(parsed, "--limit", "-n") ?? 8),
      markSeen: !parsed.flags.has("--peek"),
    });
    console.log(asJson ? JSON.stringify(output, null, 2) : formatRadarOutput(output));
    return;
  }

  console.error(`Unknown command "${rawCmd}". Run \`research --help\` for usage.`);
  process.exit(1);
}

const isDirect =
  process.argv[1]?.endsWith("/cli.js") ||
  process.argv[1]?.endsWith("/cli.ts") ||
  process.argv[1]?.endsWith("/research");

if (isDirect) {
  runCli(process.argv.slice(2)).catch((err) => {
    console.error("[research] error:", err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}

#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ResearchEngine } from "./core/engine.js";
import {
  formatInspectionOutput,
  formatRelatedOutput,
  formatSearchOutput,
  formatSourcesOutput,
  formatTrendingOutput,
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
      values.set(k, v);
      continue;
    }
    if (VALUE_FLAGS.has(arg) && argv[i + 1] !== undefined) {
      values.set(arg, argv[i + 1]!);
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

function getVal(parsed: ParsedArgs, ...keys: string[]): string | undefined {
  for (const k of keys) {
    const v = parsed.values.get(k);
    if (v !== undefined) return v;
  }
  return undefined;
}

const HELP_TEXT = `research — Autonomous multi-source research CLI & MCP server

Commands:
  research search "<query>" [options]    Fan-out search across GitHub, HF, arXiv, OpenReview,
                                         OpenAlex, Europe PMC, LessWrong, Kaggle/Zenodo,
                                         StackExchange, HN, Bluesky, npm/crates (+ optional X)
  research trending [topic] [options]    Fresh HF Daily Papers, fast-moving GitHub repos, HN & Bluesky
  research inspect <id-or-url> [options] Deep-read a repo README, paper (+ OpenReview peer reviews),
                                         HF model/dataset/collection, LessWrong post, PyPI pkg, or HN thread
  research related <id-or-url> [options] Citation/reference graph, linked code, discussions & similar repos
  research sources [--json]              List all sources, auth/backend status, and setup hints
  research mcp                           Start the MCP server over stdio (same as \`research-mcp\`)

Common options:
  -d, --domain <auto|ai|science|math|software|general>
  -s, --sources <a,b,...>                Explicit source IDs (e.g. github,openreview,datasets,x)
  --with-x                               Include X/Twitter (e.g. via local Ardia Grok or XAI_API_KEY)
  -r, --recency <day|week|month|year|any>
  --sort <relevance|recent|popular>
  -n, --limit <1-30>
  --lang <language>                      GitHub language filter (e.g. python, rust, typescript)
  --cat <arxivCategory>                  arXiv category filter (e.g. cs.AI, math.NT)
  --x-handles <@a,@b>                    Focus X search on specific handles
  --full                                 (inspect) Also fetch arXiv HTML full-text excerpt
  --max-chars <N>                        (inspect) Max chars for long content (default: 8000)
  --json                                 Emit machine-readable JSON instead of Markdown`;

export async function runCli(argv: string[]): Promise<void> {
  const [rawCmd, ...rest] = argv;
  if (!rawCmd || rawCmd === "--help" || rawCmd === "-h" || rawCmd === "help") {
    console.log(HELP_TEXT);
    return;
  }

  // Normalize legacy `--search` style flags to subcommands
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

  if (cmd === "search") {
    const query = parsed.positionals.join(" ").trim();
    if (!query) {
      console.error('Usage: research search "<query>" [--domain auto|ai|science|math|software|general] [--with-x] [--json]');
      process.exit(1);
    }
    const rawSources = getVal(parsed, "--sources", "-s");
    const rawHandles = getVal(parsed, "--x-handles");
    const result = await engine.search({
      query,
      domain: (getVal(parsed, "--domain", "-d") as DomainCategory) ?? "auto",
      sources: rawSources
        ? (rawSources.split(",").map((s) => s.trim()).filter(Boolean) as SourceId[])
        : undefined,
      includeX: parsed.flags.has("--with-x"),
      recency: (getVal(parsed, "--recency", "-r") as RecencyWindow) ?? "any",
      sort: (getVal(parsed, "--sort") as SortMode) ?? "relevance",
      limit: Number(getVal(parsed, "--limit", "-n") ?? 12),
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
      domain: (getVal(parsed, "--domain", "-d") as DomainCategory) ?? "auto",
      limit: Number(getVal(parsed, "--limit", "-n") ?? 12),
    });
    console.log(asJson ? JSON.stringify(result, null, 2) : formatTrendingOutput(result));
    return;
  }

  if (cmd === "inspect") {
    const target = parsed.positionals[0];
    if (!target) {
      console.error("Usage: research inspect <id-or-url> [--full] [--max-chars N] [--json]");
      process.exit(1);
    }
    const result = await engine.inspect(target, {
      includeFullText: parsed.flags.has("--full"),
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

  console.error(`Unknown command "${rawCmd}". Run \`research --help\` for usage.`);
  process.exit(1);
}

// Execute when invoked directly as the `research` CLI binary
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

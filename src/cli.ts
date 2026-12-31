#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ResearchEngine } from "./core/engine.js";
import {
  formatBriefOutput,
  formatInspectionOutput,
  formatPulseOutput,
  formatRelatedOutput,
  formatSearchOutput,
  formatSourcesOutput,
  formatTrendingOutput,
} from "./format.js";
import { createResearchServer } from "./server.js";
import type { DomainCategory, QueryIntent, RecencyWindow, SortMode, SourceId } from "./types.js";
import {
  clearUsageLogs,
  defaultUsageLogPath,
  formatUsageStats,
  readUsageLogs,
  recordUsage,
  summarizeUsageLogs,
  type SourceTelemetryStat,
} from "./utils/telemetry.js";

interface ParsedArgs {
  positionals: string[];
  values: Map<string, string>;
  multiValues: Map<string, string[]>;
  flags: Set<string>;
}

const VALUE_FLAGS = new Set([
  "--domain",
  "-d",
  "--intent",
  "--alt",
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
  "--grep",
  "-g",
  "--inspect-top",
  "--days",
]);

const VALID_DOMAINS = new Set<DomainCategory>(["auto", "ai", "science", "math", "software", "general"]);
const VALID_INTENTS = new Set<QueryIntent>([
  "auto",
  "exploratory",
  "release_bug",
  "benchmark_eval",
  "paper_deep",
  "community_consensus",
]);
const VALID_RECENCY = new Set<RecencyWindow>(["day", "week", "month", "year", "any"]);
const VALID_SORT = new Set<SortMode>(["relevance", "recent", "popular"]);
const VALID_SOURCES = new Set<SourceId>([
  "github",
  "github_issues",
  "github_releases",
  "huggingface",
  "arxiv",
  "openreview",
  "openalex",
  "europepmc",
  "semanticscholar",
  "lesswrong",
  "datasets",
  "benchmarks",
  "stackexchange",
  "blogs",
  "docs",
  "hackernews",
  "lobsters",
  "bluesky",
  "packages",
  "youtube",
  "reddit",
  "x",
  "exa",
]);

function parseArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = [];
  const values = new Map<string, string>();
  const multiValues = new Map<string, string[]>();
  const flags = new Set<string>();

  const recordValue = (k: string, v: string) => {
    values.set(k, v);
    const list = multiValues.get(k);
    if (list) list.push(v);
    else multiValues.set(k, [v]);
  };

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
      recordValue(k, v);
      continue;
    }
    if (VALUE_FLAGS.has(arg)) {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("-")) {
        throw new Error(`Flag "${arg}" requires a value.`);
      }
      recordValue(arg, next);
      i += 1;
      continue;
    }
    if (arg.startsWith("-")) {
      flags.add(arg);
      continue;
    }
    positionals.push(arg);
  }
  return { positionals, values, multiValues, flags };
}

function parseDomain(raw?: string): DomainCategory {
  if (!raw) return "auto";
  if (!VALID_DOMAINS.has(raw as DomainCategory)) {
    throw new Error(`Invalid --domain "${raw}". Valid values: ${[...VALID_DOMAINS].join(", ")}.`);
  }
  return raw as DomainCategory;
}

function parseIntent(raw?: string): QueryIntent {
  if (!raw) return "auto";
  if (!VALID_INTENTS.has(raw as QueryIntent)) {
    throw new Error(`Invalid --intent "${raw}". Valid values: ${[...VALID_INTENTS].join(", ")}.`);
  }
  return raw as QueryIntent;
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

const HELP_TEXT = `sapho — Autonomous multi-source research CLI & MCP server

Commands:
  sapho pulse "<query>" [options]        Fast mode (System 1, ~1s): compact live reality-check snapshot
  sapho brief "<query>" [options]        Slow mode (System 2): categorized landscape map (~20 items) +
                                         deep dives on top 3 hits (boilerplate-stripped, token-budgeted)
  sapho search "<query>" [options]       Fan-out search across GitHub, HF, arXiv, OpenReview,
                                         OpenAlex (+ Crossref fallback), Europe PMC, Blogs (RSS), LessWrong,
                                         Kaggle/Zenodo, StackExchange, YouTube, HN, Bluesky, npm/crates/PyPI
                                         (+ optional Reddit & X)
  sapho trending [topic] [options]       Fresh HF Daily Papers, fast-moving GitHub repos, HN & Bluesky
  sapho inspect <id-or-url> [...]        Deep-read 1-5 targets in parallel: repo README/--path, paper (+ PDF),
                                         HF model (+ config.json)/dataset, crates/npm/PyPI, YouTube (+ transcript),
                                         Zenodo/Kaggle, Reddit, HN
  sapho related <id-or-url> [options]    Citation/reference graph, linked code, discussions & similar repos
  sapho cache clear                      Clear the shared on-disk response cache
  sapho stats [--days 7|30|all] [--clear] Show local usage stats, follow-up rates & source reliability
  sapho sources [--json]                 List all sources, auth/backend status, and setup hints
  sapho mcp                              Start the MCP server over stdio (same as \`sapho-mcp\`)

Common options:
  -d, --domain <auto|ai|science|math|software|general>
  --intent <auto|exploratory|release_bug|benchmark_eval|paper_deep|community_consensus>
  --alt "<alt phrasing>"                 (search/brief) Repeatable alternate phrasing (up to 3)
  -s, --sources <a,b,...>                Explicit source IDs (e.g. github,blogs,openreview,datasets,x)
  --with-x                               Include X/Twitter (via local Ardia Grok or XAI_API_KEY)
  --rerank                               Opt-in local ONNX semantic cross-encoder reranker (Xenova/ms-marco-MiniLM-L-6-v2)
  -r, --recency <day|week|month|year|any>
  --sort <relevance|recent|popular>
  -n, --limit <1-30>
  --inspect-top <1-5>                    (brief) Number of top clusters to deep-inspect (default: 3)
  -p, --path <repo/subpath>              (inspect) Specific file or directory inside a GitHub repo
  -g, --grep <pattern>                   (inspect) Keep only sections/code blocks matching regex/keywords
  --full                                 (inspect) Fetch arXiv HTML or PDF full-text excerpt
  --max-chars <N>                        Max chars budget (inspect default: 8000; brief default: 14000)
  --no-cache                             Bypass the on-disk response cache for fresh live results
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

  if (cmd === "cache") {
    const sub = parsed.positionals[0] || "clear";
    if (sub === "clear") {
      await engine.clearCache();
      console.log(asJson ? JSON.stringify({ cleared: true }) : "Cleared sapho response cache.");
      return;
    }
    console.error("Usage: sapho cache clear");
    process.exit(1);
  }

  if (cmd === "stats") {
    if (parsed.flags.has("--clear")) {
      await clearUsageLogs();
      console.log(asJson ? JSON.stringify({ cleared: true }) : "Cleared local sapho usage log.");
      return;
    }
    const rawDays = getVal(parsed, "--days");
    const sinceDays =
      rawDays && rawDays.toLowerCase() !== "all"
        ? parsePositiveInt(rawDays, "--days", 30)
        : undefined;
    const windowLabel = sinceDays ? `last ${sinceDays} day(s)` : "all time";
    const entries = await readUsageLogs({ sinceDays });
    const summary = summarizeUsageLogs(entries, {
      logPath: defaultUsageLogPath(),
      windowLabel,
    });
    console.log(asJson ? JSON.stringify(summary, null, 2) : formatUsageStats(summary));
    return;
  }

  const toTelemetrySources = (
    stats?: Array<{ source: string; count: number; durationMs: number; warning?: string }>,
  ): SourceTelemetryStat[] | undefined =>
    stats?.map((s) => ({ source: s.source, count: s.count, ms: s.durationMs, warn: s.warning }));

  if (cmd === "pulse") {
    const query = parsed.positionals.join(" ").trim();
    if (!query) {
      console.error('Usage: sapho pulse "<query>" [--domain auto|ai|science|math|software|general] [--recency week|month|any] [--limit 8] [--no-cache] [--json]');
      process.exit(1);
    }
    const started = Date.now();
    try {
      const result = await engine.pulse({
        query,
        domain: parseDomain(getVal(parsed, "--domain", "-d")),
        recency: parseRecency(getVal(parsed, "--recency", "-r"), "any"),
        limit: parsePositiveInt(getVal(parsed, "--limit", "-n"), "--limit", 8),
        noCache: parsed.flags.has("--no-cache"),
      });
      const out = asJson ? JSON.stringify(result, null, 2) : formatPulseOutput(result);
      await recordUsage({
        surface: "cli",
        command: "pulse",
        query,
        domain: result.resolvedDomain,
        durationMs: Date.now() - started,
        cacheHit: result.cacheHit,
        resultCount: result.clusters.length,
        outputChars: out.length,
        topIds: result.clusters.slice(0, 3).map((c) => c.primary.id),
        sourceStats: toTelemetrySources(result.sourceStats),
        warnings: result.warnings,
      });
      console.log(out);
      return;
    } catch (err) {
      await recordUsage({
        surface: "cli",
        command: "pulse",
        query,
        durationMs: Date.now() - started,
        resultCount: 0,
        outputChars: 0,
        topIds: [],
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  }

  if (cmd === "brief") {
    const query = parsed.positionals.join(" ").trim();
    if (!query) {
      console.error('Usage: sapho brief "<query>" [--domain ...] [--inspect-top 3] [--max-chars 14000] [--with-x] [--json]');
      process.exit(1);
    }
    const rawHandles = getVal(parsed, "--x-handles");
    const started = Date.now();
    try {
      const result = await engine.brief({
        query,
        altQueries: parsed.multiValues.get("--alt"),
        domain: parseDomain(getVal(parsed, "--domain", "-d")),
        intent: parseIntent(getVal(parsed, "--intent")),
        sources: parseSources(getVal(parsed, "--sources", "-s")),
        includeX: parsed.flags.has("--with-x"),
        noCache: parsed.flags.has("--no-cache"),
        rerank: parsed.flags.has("--rerank") ? true : undefined,
        recency: parseRecency(getVal(parsed, "--recency", "-r"), "any"),
        sort: parseSort(getVal(parsed, "--sort")),
        limit: parsePositiveInt(getVal(parsed, "--limit", "-n"), "--limit", 20),
        inspectTop: parsePositiveInt(getVal(parsed, "--inspect-top"), "--inspect-top", 3),
        maxChars: getVal(parsed, "--max-chars")
          ? parsePositiveInt(getVal(parsed, "--max-chars"), "--max-chars", 14_000)
          : undefined,
        filters: {
          language: getVal(parsed, "--lang", "--language"),
          arxivCategory: getVal(parsed, "--cat", "--arxiv-category"),
          xHandles: rawHandles
            ? rawHandles.split(",").map((h) => h.trim()).filter(Boolean)
            : undefined,
        },
      });
      const out = asJson ? JSON.stringify(result, null, 2) : formatBriefOutput(result);
      const allIds = [
        ...result.deepDives.map((d) => d.cluster.primary.id),
        ...result.additionalResults.map((c) => c.primary.id),
      ];
      await recordUsage({
        surface: "cli",
        command: "brief",
        query,
        domain: result.resolvedDomain,
        durationMs: Date.now() - started,
        cacheHit: result.cacheHit,
        resultCount: allIds.length,
        totalArtifacts: result.totalArtifacts,
        outputChars: out.length,
        topIds: allIds.slice(0, 3),
        sourceStats: toTelemetrySources(result.sourceStats),
        warnings: result.warnings,
      });
      console.log(out);
      return;
    } catch (err) {
      await recordUsage({
        surface: "cli",
        command: "brief",
        query,
        durationMs: Date.now() - started,
        resultCount: 0,
        outputChars: 0,
        topIds: [],
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  }

  if (cmd === "search") {
    const query = parsed.positionals.join(" ").trim();
    if (!query) {
      console.error('Usage: sapho search "<query>" [--domain auto|ai|science|math|software|general] [--with-x] [--json]');
      process.exit(1);
    }
    const rawHandles = getVal(parsed, "--x-handles");
    const started = Date.now();
    try {
      const result = await engine.search({
        query,
        altQueries: parsed.multiValues.get("--alt"),
        domain: parseDomain(getVal(parsed, "--domain", "-d")),
        intent: parseIntent(getVal(parsed, "--intent")),
        sources: parseSources(getVal(parsed, "--sources", "-s")),
        includeX: parsed.flags.has("--with-x"),
        noCache: parsed.flags.has("--no-cache"),
        rerank: parsed.flags.has("--rerank") ? true : undefined,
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
      const out = asJson ? JSON.stringify(result, null, 2) : formatSearchOutput(result);
      await recordUsage({
        surface: "cli",
        command: "search",
        query,
        domain: result.resolvedDomain,
        durationMs: Date.now() - started,
        cacheHit: result.cacheHit,
        resultCount: result.clusters.length,
        totalArtifacts: result.totalArtifacts,
        outputChars: out.length,
        topIds: result.clusters.slice(0, 3).map((c) => c.primary.id),
        sourceStats: toTelemetrySources(result.sourceStats),
        warnings: result.sourceStats.filter((s) => s.warning).map((s) => `${s.source}: ${s.warning}`),
      });
      console.log(out);
      return;
    } catch (err) {
      await recordUsage({
        surface: "cli",
        command: "search",
        query,
        durationMs: Date.now() - started,
        resultCount: 0,
        outputChars: 0,
        topIds: [],
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  }

  if (cmd === "trending") {
    const topic = parsed.positionals.join(" ").trim() || undefined;
    const started = Date.now();
    const result = await engine.trending({
      topic,
      domain: parseDomain(getVal(parsed, "--domain", "-d")),
      limit: parsePositiveInt(getVal(parsed, "--limit", "-n"), "--limit", 12),
    });
    const out = asJson ? JSON.stringify(result, null, 2) : formatTrendingOutput(result);
    await recordUsage({
      surface: "cli",
      command: "trending",
      query: topic ?? "(all)",
      durationMs: Date.now() - started,
      resultCount: result.clusters.length,
      outputChars: out.length,
      topIds: result.clusters.slice(0, 3).map((c) => c.primary.id),
      warnings: result.warnings,
    });
    console.log(out);
    return;
  }

  if (cmd === "inspect") {
    const targets = parsed.positionals.filter(Boolean);
    if (targets.length === 0) {
      console.error("Usage: sapho inspect <id-or-url> [id2 ...] [--path dir/file] [--grep pattern] [--full] [--max-chars N] [--no-cache] [--json]");
      process.exit(1);
    }
    const inspectOpts = {
      includeFullText: parsed.flags.has("--full"),
      path: getVal(parsed, "--path", "-p"),
      grep: getVal(parsed, "--grep", "-g"),
      noCache: parsed.flags.has("--no-cache"),
      maxChars: getVal(parsed, "--max-chars")
        ? parsePositiveInt(getVal(parsed, "--max-chars"), "--max-chars", 8000)
        : undefined,
    };
    const started = Date.now();
    try {
      if (targets.length === 1) {
        const result = await engine.inspect(targets[0]!, inspectOpts);
        const out = asJson ? JSON.stringify(result, null, 2) : formatInspectionOutput(result);
        await recordUsage({
          surface: "cli",
          command: "inspect",
          query: targets[0]!,
          durationMs: Date.now() - started,
          resultCount: result.sections.length,
          outputChars: out.length,
          topIds: [result.target],
        });
        console.log(out);
        return;
      }
      const batch = await engine.inspectBatch(targets, inspectOpts);
      const out = asJson
        ? JSON.stringify(batch, null, 2)
        : batch
            .map((entry) =>
              entry.inspection
                ? formatInspectionOutput(entry.inspection)
                : `# ${entry.target}\n- **Error**: ${entry.error ?? "Failed to inspect target"}`,
            )
            .join("\n\n---\n\n");
      const batchErrors = batch.filter((b) => b.error).map((b) => `${b.target}: ${b.error}`);
      await recordUsage({
        surface: "cli",
        command: "inspect",
        query: targets.join(" "),
        durationMs: Date.now() - started,
        resultCount: batch.filter((b) => b.inspection).length,
        outputChars: out.length,
        topIds: targets.slice(0, 5),
        warnings: batchErrors.length > 0 ? batchErrors : undefined,
      });
      console.log(out);
      return;
    } catch (err) {
      await recordUsage({
        surface: "cli",
        command: "inspect",
        query: targets.join(" "),
        durationMs: Date.now() - started,
        resultCount: 0,
        outputChars: 0,
        topIds: [],
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  }

  if (cmd === "related") {
    const target = parsed.positionals[0];
    if (!target) {
      console.error("Usage: sapho related <id-or-url> [--limit N] [--json]");
      process.exit(1);
    }
    const started = Date.now();
    const result = await engine.findRelated(target, Number(getVal(parsed, "--limit", "-n") ?? 8));
    const out = asJson ? JSON.stringify(result, null, 2) : formatRelatedOutput(result);
    const totalNeighbors =
      result.citingPapers.length +
      result.referencedPapers.length +
      result.discussions.length +
      result.similarRepos.length;
    await recordUsage({
      surface: "cli",
      command: "related",
      query: target,
      durationMs: Date.now() - started,
      resultCount: totalNeighbors,
      outputChars: out.length,
      topIds: [target],
      warnings: result.warnings,
    });
    console.log(out);
    return;
  }

  console.error(`Unknown command "${rawCmd}". Run \`sapho --help\` for usage.`);
  process.exit(1);
}

const isDirect =
  process.argv[1]?.endsWith("/cli.js") ||
  process.argv[1]?.endsWith("/cli.ts") ||
  process.argv[1]?.endsWith("/sapho") ||
  process.argv[1]?.endsWith("/research");

if (isDirect) {
  const rawCmd = process.argv[2]?.replace(/^--/, "");
  runCli(process.argv.slice(2))
    .then(() => {
      // Exit immediately for one-shot CLI commands so timed-out background sockets never stall exit
      if (rawCmd !== "mcp") {
        process.exit(0);
      }
    })
    .catch((err) => {
      console.error("[research] error:", err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
}

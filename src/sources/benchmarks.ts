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
import { fetchJson, fetchText, formatError } from "../utils/http.js";
import { tokenizeStemmed } from "../utils/query.js";
import { githubHeaders } from "./github.js";

export interface SweBenchEntry {
  name: string;
  model_display?: string;
  model_org?: string;
  agent?: string;
  resolved: number;
  date?: string;
  os_model?: boolean;
  os_system?: boolean;
  instance_cost?: number | null;
  logs?: string;
  site?: string;
}

interface SweBenchPayload {
  leaderboards: Array<{
    name: string;
    results: SweBenchEntry[];
  }>;
}

export interface LiveBenchRow {
  model: string;
  overall: number;
  coding: number;
  math: number;
  reasoning: number;
}

interface BenchmarksCache {
  updatedAt: number;
  sweBench?: Array<{ board: string; entries: SweBenchEntry[] }>;
  liveBench?: { snapshotDate: string; rows: LiveBenchRow[] };
}

const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
let memoryBenchCache: BenchmarksCache | undefined;

function cacheFilePath(): string {
  const xdgCache = process.env.XDG_CACHE_HOME || join(homedir(), ".cache");
  return join(xdgCache, "research-mcp", "benchmarks-cache.json");
}

const CODING_COLS = new Set(["code_completion", "code_generation", "javascript", "python", "typescript"]);
const MATH_COLS = new Set(["amps_hard", "integrals_with_game", "math_comp", "olympiad"]);
const REASONING_COLS = new Set([
  "connections",
  "consecutive_events",
  "logic_with_navigation",
  "spatial",
  "theory_of_mind",
  "zebra_puzzle",
]);

export function parseLiveBenchCsv(csv: string): LiveBenchRow[] {
  const lines = csv.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length < 2) return [];
  const headers = lines[0]!.split(",").map((h) => h.trim().toLowerCase());
  const rows: LiveBenchRow[] = [];

  for (const line of lines.slice(1)) {
    const cols = line.split(",");
    const model = cols[0]?.trim();
    if (!model) continue;

    const allVals: number[] = [];
    const codingVals: number[] = [];
    const mathVals: number[] = [];
    const reasoningVals: number[] = [];

    for (let i = 1; i < headers.length && i < cols.length; i++) {
      const val = Number(cols[i]);
      if (!Number.isFinite(val)) continue;
      const colName = headers[i]!;
      allVals.push(val);
      if (CODING_COLS.has(colName)) codingVals.push(val);
      if (MATH_COLS.has(colName)) mathVals.push(val);
      if (REASONING_COLS.has(colName)) reasoningVals.push(val);
    }
    if (allVals.length === 0) continue;

    const avg = (arr: number[]) =>
      arr.length > 0
        ? Math.round((arr.reduce((a, b) => a + b, 0) / arr.length) * 10) / 10
        : 0;

    rows.push({
      model,
      overall: avg(allVals),
      coding: avg(codingVals),
      math: avg(mathVals),
      reasoning: avg(reasoningVals),
    });
  }

  rows.sort((a, b) => b.overall - a.overall);
  return rows;
}

async function fetchBenchmarksData(timeoutMs: number): Promise<BenchmarksCache> {
  const now = Date.now();
  if (memoryBenchCache && now - memoryBenchCache.updatedAt < CACHE_TTL_MS) {
    return memoryBenchCache;
  }

  const diskPath = cacheFilePath();
  let prior: BenchmarksCache | undefined;
  try {
    const raw = await readFile(diskPath, "utf8");
    const parsed = JSON.parse(raw) as BenchmarksCache;
    if (parsed.updatedAt) {
      prior = parsed;
      if (now - parsed.updatedAt < CACHE_TTL_MS) {
        memoryBenchCache = parsed;
        return parsed;
      }
    }
  } catch {
    // Cache miss
  }

  const ghHeaders = await githubHeaders();
  const [sweRes, liveListRes] = await Promise.allSettled([
    fetchJson<SweBenchPayload>(
      "https://raw.githubusercontent.com/SWE-bench/swe-bench.github.io/master/data/leaderboards.json",
      { timeoutMs },
    ),
    fetchJson<Array<{ name?: string; download_url?: string }>>(
      "https://api.github.com/repos/livebench/livebench.github.io/contents/public",
      { headers: ghHeaders, timeoutMs },
    ),
  ]);

  let sweBench = prior?.sweBench;
  if (sweRes.status === "fulfilled" && Array.isArray(sweRes.value?.leaderboards)) {
    sweBench = sweRes.value.leaderboards
      .filter((b) => Array.isArray(b.results) && b.results.length > 0)
      .map((b) => ({
        board: b.name,
        entries: [...b.results]
          .filter((r) => typeof r.resolved === "number")
          .sort((a, b2) => b2.resolved - a.resolved),
      }));
  }

  let liveBench = prior?.liveBench;
  if (liveListRes.status === "fulfilled" && Array.isArray(liveListRes.value)) {
    const tables = liveListRes.value
      .filter((f) => typeof f.name === "string" && /^table_\d{4}_\d{2}_\d{2}\.csv$/.test(f.name))
      .sort((a, b) => a.name!.localeCompare(b.name!));
    const latest = tables[tables.length - 1];
    if (latest?.name) {
      const csvUrl =
        latest.download_url ||
        `https://raw.githubusercontent.com/livebench/livebench.github.io/main/public/${latest.name}`;
      const csv = await fetchText(csvUrl, { timeoutMs }).catch(() => "");
      const rows = parseLiveBenchCsv(csv);
      if (rows.length > 0) {
        liveBench = {
          snapshotDate: latest.name.replace(/^table_|\.csv$/g, "").replace(/_/g, "-"),
          rows,
        };
      }
    }
  }

  const snapshot: BenchmarksCache = {
    updatedAt: now,
    ...(sweBench ? { sweBench } : {}),
    ...(liveBench ? { liveBench } : {}),
  };

  if (sweBench || liveBench) {
    memoryBenchCache = snapshot;
    await mkdir(dirname(diskPath), { recursive: true }).catch(() => undefined);
    await writeFile(diskPath, JSON.stringify(snapshot), "utf8").catch(() => undefined);
  }
  return snapshot;
}

const BENCHMARK_QUERY_TRIGGER =
  /\b(benchmark|benchmarks|leaderboard|leaderboards|swe-?bench|livebench|sota|best model|strongest model|model ranking|coding model|open-?weights? model|claude|gpt|gemini|deepseek|qwen|llama|mistral|o3|o4)\b/i;

export class BenchmarksAdapter implements SourceAdapter {
  readonly id = "benchmarks" as const;
  readonly name = "Live Model Benchmarks & Leaderboards";
  readonly description =
    "Live public standings from SWE-bench (Verified/Lite/Multilingual) and LiveBench (coding, math, reasoning)";
  readonly domains = ["ai", "software", "math"] as const satisfies Array<"ai" | "software" | "math">;

  async getStatus(): Promise<AdapterStatus> {
    return {
      id: this.id,
      name: this.name,
      available: true,
      configured: true,
      backend: "SWE-bench + LiveBench live public snapshots (6h disk cache)",
      domains: [...this.domains],
    };
  }

  async search(query: SearchQuery): Promise<SourceSearchResult> {
    const started = Date.now();
    try {
      // Only activate for benchmark/leaderboard/model-comparison queries unless explicitly requested
      if (!BENCHMARK_QUERY_TRIGGER.test(query.query) && query.intent !== "benchmark_eval") {
        return {
          source: this.id,
          artifacts: [],
          durationMs: Date.now() - started,
          backend: "skipped (non-benchmark query)",
        };
      }

      const timeoutMs = query.deadlineMs
        ? Math.max(1_500, Math.min(5_000, query.deadlineMs - 200))
        : 5_000;
      const data = await fetchBenchmarksData(timeoutMs);
      const queryToks = tokenizeStemmed(query.query);
      const wantOpenWeights = /\b(open-?weights?|open-?source|local model|oss)\b/i.test(query.query);

      // Extract specific model-family filters if user named models
      const modelHints = [
        "claude",
        "gpt",
        "gemini",
        "deepseek",
        "qwen",
        "llama",
        "mistral",
        "grok",
        "kimi",
        "glm",
        "minimax",
        "o3",
        "o4",
      ].filter((m) => queryToks.has(m));

      const artifacts: ResearchArtifact[] = [];

      // 1. SWE-bench Verified (and Lite / Multilingual if explicitly mentioned)
      if (data.sweBench) {
        const wantBoards = data.sweBench.filter((b) => {
          const lower = b.board.toLowerCase();
          if (lower === "verified") return true;
          return query.query.toLowerCase().includes(lower);
        });

        for (const [bIdx, board] of wantBoards.entries()) {
          let pool = board.entries;
          if (wantOpenWeights) {
            const osOnly = pool.filter((e) => e.os_model);
            if (osOnly.length > 0) pool = osOnly;
          }
          if (modelHints.length > 0) {
            const matched = pool.filter((e) => {
              const hay = `${e.name} ${e.model_display ?? ""} ${e.model_org ?? ""}`.toLowerCase();
              return modelHints.some((h) => hay.includes(h));
            });
            if (matched.length > 0) pool = matched;
          }

          const top = pool.slice(0, 6);
          if (top.length === 0) continue;

          const latestDate = top
            .map((e) => e.date)
            .filter((d): d is string => Boolean(d))
            .sort()
            .pop();

          const summaryLines = top.map(
            (e, i) =>
              `${i + 1}. ${e.model_display || e.name} (${e.resolved.toFixed(1)}% resolved${e.os_model ? ", open-weights" : ""}${e.date ? `, ${e.date}` : ""})`,
          );

          artifacts.push({
            id: `benchmark:swebench-${board.board.toLowerCase()}`,
            kind: "dataset",
            source: "benchmarks",
            title: `SWE-bench ${board.board} Live Leaderboard${modelHints.length > 0 ? ` (${modelHints.join("/")})` : ""}`,
            url: "https://www.swebench.com/",
            summary: summaryLines.join(" | "),
            authors: ["SWE-bench"],
            publishedAt: latestDate,
            metrics: { points: Math.round(top[0]!.resolved) },
            tags: ["benchmark", "leaderboard", "swe-bench", "coding", ...modelHints],
            links: [
              { type: "homepage", url: "https://www.swebench.com/", label: "SWE-bench Leaderboard" },
              {
                type: "github",
                url: "https://github.com/SWE-bench/swe-bench.github.io",
                canonicalKey: "github:swe-bench/swe-bench.github.io",
                label: "SWE-bench data repo",
              },
            ],
            canonicalKeys: [`benchmark:swebench-${board.board.toLowerCase()}`],
            sourceRank: bIdx,
          });
        }
      }

      // 2. LiveBench standings (overall, coding, math, reasoning)
      if (data.liveBench && data.liveBench.rows.length > 0) {
        let rows = data.liveBench.rows;
        if (modelHints.length > 0) {
          const matched = rows.filter((r) =>
            modelHints.some((h) => r.model.toLowerCase().includes(h)),
          );
          if (matched.length > 0) rows = matched;
        }
        const top = rows.slice(0, 6);
        const summaryLines = top.map(
          (r, i) =>
            `${i + 1}. ${r.model}: overall ${r.overall} (code ${r.coding}, math ${r.math}, reason ${r.reasoning})`,
        );

        artifacts.push({
          id: `benchmark:livebench-${data.liveBench.snapshotDate}`,
          kind: "dataset",
          source: "benchmarks",
          title: `LiveBench Live Leaderboard (${data.liveBench.snapshotDate})${modelHints.length > 0 ? ` — ${modelHints.join("/")}` : ""}`,
          url: "https://livebench.ai/",
          summary: summaryLines.join(" | "),
          authors: ["LiveBench"],
          publishedAt: data.liveBench.snapshotDate,
          metrics: { points: Math.round(top[0]!.overall) },
          tags: ["benchmark", "leaderboard", "livebench", "coding", "math", "reasoning", ...modelHints],
          links: [
            { type: "homepage", url: "https://livebench.ai/", label: "LiveBench" },
            {
              type: "github",
              url: "https://github.com/livebench/livebench.github.io",
              canonicalKey: "github:livebench/livebench.github.io",
              label: "LiveBench data repo",
            },
          ],
          canonicalKeys: ["benchmark:livebench"],
          sourceRank: 1,
        });
      }

      return {
        source: this.id,
        artifacts: artifacts.slice(0, query.limit),
        durationMs: Date.now() - started,
        backend: "SWE-bench + LiveBench",
      };
    } catch (err) {
      return {
        source: this.id,
        artifacts: [],
        durationMs: Date.now() - started,
        warning: `Benchmarks lookup failed: ${formatError(err)}`,
      };
    }
  }
}

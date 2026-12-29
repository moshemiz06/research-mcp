import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const QUERIES = [
  "tokio Rust crate latest release",
  "NVIDIA Nemotron Dory2.0-4B GGUF",
  "HAPC History-Aware Probe Correction KV cache compression",
  "EngiAgent multi-agent LLM engineering",
  "binary quantization embeddings negation RAG flip rate",
];

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

async function runCliTiming(
  cliBin: string,
  mode: "pulse" | "brief",
  query: string,
  timeoutMs: number,
): Promise<{ ms: number; ok: boolean; chars: number; timedOut: boolean }> {
  const args =
    mode === "pulse"
      ? ["pulse", query, "--no-cache"]
      : ["brief", query, "--no-saved", "--no-cache"];
  // Isolate XDG_CACHE_HOME per trial so engine cache AND persistent blog RSS index
  // never bleed between pulse and brief runs, while keeping HOME intact for gh auth.
  const isolatedCacheDir = await mkdtemp(join(tmpdir(), "research-probe-cache-"));
  const t0 = Date.now();
  try {
    const { stdout } = await execFileAsync(cliBin, args, {
      timeout: timeoutMs,
      maxBuffer: 5 * 1024 * 1024,
      env: { ...process.env, XDG_CACHE_HOME: isolatedCacheDir, RESEARCH_MCP_NO_LOG: "1" },
    });
    return { ms: Date.now() - t0, ok: true, chars: stdout.length, timedOut: false };
  } catch (err) {
    const e = err as NodeJS.ErrnoException & { killed?: boolean; signal?: string };
    const timedOut =
      e.killed === true ||
      e.signal === "SIGTERM" ||
      e.code === "ETIMEDOUT" ||
      /timed out|ETIMEDOUT|killed/i.test(String(err));
    return { ms: Date.now() - t0, ok: false, chars: 0, timedOut };
  } finally {
    await rm(isolatedCacheDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const getFlag = (name: string): string | undefined => {
    const idx = args.indexOf(name);
    return idx !== -1 ? args[idx + 1] : undefined;
  };
  const cliBin = getFlag("--bin") ?? "/home/moshe/.local/bin/research";
  const repeats = Math.min(Math.max(Number(getFlag("--repeats") ?? 5), 1), 10);
  const outPath = getFlag("--out");

  const pulseResults: Array<{ query: string; ms: number; ok: boolean; chars: number; timedOut: boolean }> = [];
  const briefResults: Array<{ query: string; ms: number; ok: boolean; chars: number; timedOut: boolean }> = [];

  // Interleave and alternate order across repeats, each with isolated cold cache
  for (let r = 0; r < repeats; r++) {
    for (const q of QUERIES) {
      if (r % 2 === 0) {
        pulseResults.push({ query: q, ...(await runCliTiming(cliBin, "pulse", q, 10_000)) });
        briefResults.push({ query: q, ...(await runCliTiming(cliBin, "brief", q, 20_000)) });
      } else {
        briefResults.push({ query: q, ...(await runCliTiming(cliBin, "brief", q, 20_000)) });
        pulseResults.push({ query: q, ...(await runCliTiming(cliBin, "pulse", q, 10_000)) });
      }
    }
  }

  const summarize = (
    name: string,
    rows: Array<{ ms: number; ok: boolean; chars: number; timedOut: boolean }>,
  ) => {
    const okRows = rows.filter((x) => x.ok);
    const allSorted = rows.map((x) => x.ms).sort((a, b) => a - b);
    const under2s = okRows.filter((x) => x.ms <= 2000).length;
    const avgChars =
      okRows.length > 0
        ? Math.round(okRows.reduce((s, x) => s + x.chars, 0) / okRows.length)
        : 0;
    return {
      mode: name,
      trials: rows.length,
      succeeded: okRows.length,
      timeouts: rows.filter((x) => x.timedOut).length,
      medianMs: percentile(allSorted, 50),
      p90Ms: percentile(allSorted, 90),
      maxMs: allSorted[allSorted.length - 1] ?? 0,
      pctWithin2s: rows.length > 0 ? Math.round((under2s / rows.length) * 100) : 0,
      avgOutputChars: avgChars,
    };
  };

  const payload = {
    cliBin,
    repeats,
    queries: QUERIES.length,
    pulse: summarize("pulse", pulseResults),
    brief: summarize("brief", briefResults),
  };
  const json = JSON.stringify(payload, null, 2);
  if (outPath) {
    await mkdir(dirname(outPath), { recursive: true });
    await writeFile(outPath, json + "\n", "utf8");
  }
  console.log(json);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

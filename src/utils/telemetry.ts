import { appendFile, mkdir, readFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export type TelemetrySurface = "cli" | "mcp";
export type TelemetryCommand = "pulse" | "brief" | "search" | "inspect" | "related" | "trending";

export interface SourceTelemetryStat {
  source: string;
  count: number;
  ms: number;
  warn?: string;
}

export interface UsageLogEntry {
  ts: string;
  surface: TelemetrySurface;
  command: TelemetryCommand;
  query: string;
  domain?: string;
  durationMs: number;
  cacheHit?: boolean;
  resultCount: number;
  totalArtifacts?: number;
  outputChars: number;
  topIds: string[];
  sourceStats?: SourceTelemetryStat[];
  warnings?: string[];
  error?: string;
}

export interface CommandSummary {
  command: TelemetryCommand;
  calls: number;
  cacheHits: number;
  zeroResults: number;
  errors: number;
  medianMs: number;
  p90Ms: number;
  pctWithin2s: number;
  avgOutputChars: number;
  estAvgTokens: number;
}

export interface SourceSummary {
  source: string;
  calls: number;
  avgMs: number;
  zeroHits: number;
  warnings: number;
}

export interface PulseFollowUpPair {
  ts: string;
  pulseQuery: string;
  followUpCommand: TelemetryCommand;
  followUpQuery: string;
  gapSeconds: number;
}

export interface UsageStatsSummary {
  logPath: string;
  windowLabel: string;
  totalCalls: number;
  bySurface: Record<TelemetrySurface, number>;
  byCommand: CommandSummary[];
  pulseFollowUps: {
    pulseCalls: number;
    followedUpCount: number;
    followUpRatePct: number;
    recentExamples: PulseFollowUpPair[];
  };
  bySource: SourceSummary[];
  recentIssues: Array<{
    ts: string;
    command: TelemetryCommand;
    query: string;
    durationMs: number;
    resultCount: number;
    reason: string;
  }>;
}

export function defaultUsageLogPath(): string {
  const override = process.env.RESEARCH_MCP_LOG_PATH?.trim();
  if (override) return override;
  const xdgState = process.env.XDG_STATE_HOME?.trim() || join(homedir(), ".local", "state");
  return join(xdgState, "research-mcp", "usage.jsonl");
}

function isTelemetryDisabled(explicitPath?: string): boolean {
  if (process.env.RESEARCH_MCP_NO_LOG === "1" || process.env.RESEARCH_MCP_NO_LOG === "true") {
    return true;
  }
  // Never pollute the real user log from Vitest unless a test explicitly targets a temp log path
  if (process.env.VITEST === "true" && !explicitPath && !process.env.RESEARCH_MCP_LOG_PATH?.trim()) {
    return true;
  }
  return false;
}

export async function recordUsage(
  entry: Omit<UsageLogEntry, "ts"> & { ts?: string },
  logPath?: string,
): Promise<void> {
  if (isTelemetryDisabled(logPath)) return;
  const target = logPath ?? defaultUsageLogPath();
  const payload: UsageLogEntry = {
    ts: entry.ts ?? new Date().toISOString(),
    surface: entry.surface,
    command: entry.command,
    query: entry.query.replace(/\s+/g, " ").trim().slice(0, 300),
    domain: entry.domain,
    durationMs: Math.max(0, Math.round(entry.durationMs)),
    cacheHit: entry.cacheHit,
    resultCount: entry.resultCount,
    totalArtifacts: entry.totalArtifacts,
    outputChars: entry.outputChars,
    topIds: entry.topIds.slice(0, 5),
    sourceStats:
      entry.sourceStats && entry.sourceStats.length > 0
        ? entry.sourceStats.map((s) => ({
            source: s.source,
            count: s.count,
            ms: Math.max(0, Math.round(s.ms)),
            ...(s.warn ? { warn: s.warn.slice(0, 140) } : {}),
          }))
        : undefined,
    warnings:
      entry.warnings && entry.warnings.length > 0
        ? entry.warnings.slice(0, 5).map((w) => w.slice(0, 160))
        : undefined,
    error: entry.error ? entry.error.slice(0, 240) : undefined,
  };
  try {
    await mkdir(dirname(target), { recursive: true });
    await appendFile(target, JSON.stringify(payload) + "\n", "utf8");
  } catch {
    // Telemetry must never break or slow down research commands.
  }
}

export async function readUsageLogs(options: {
  logPath?: string;
  sinceDays?: number;
  nowMs?: number;
} = {}): Promise<UsageLogEntry[]> {
  const target = options.logPath ?? defaultUsageLogPath();
  let raw: string;
  try {
    raw = await readFile(target, "utf8");
  } catch {
    return [];
  }
  const cutoffMs =
    options.sinceDays !== undefined && options.sinceDays > 0
      ? (options.nowMs ?? Date.now()) - options.sinceDays * 24 * 60 * 60 * 1000
      : undefined;

  const entries: UsageLogEntry[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as UsageLogEntry;
      if (!parsed || typeof parsed.command !== "string" || typeof parsed.ts !== "string") continue;
      if (cutoffMs !== undefined) {
        const tsMs = Date.parse(parsed.ts);
        if (!Number.isNaN(tsMs) && tsMs < cutoffMs) continue;
      }
      entries.push(parsed);
    } catch {
      // Skip corrupted lines cleanly
    }
  }
  return entries;
}

export async function clearUsageLogs(logPath?: string): Promise<void> {
  const target = logPath ?? defaultUsageLogPath();
  await rm(target, { force: true });
}

function percentile(nums: number[], p: number): number {
  if (nums.length === 0) return 0;
  const sorted = [...nums].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

export function summarizeUsageLogs(
  entries: UsageLogEntry[],
  options: { logPath?: string; windowLabel?: string } = {},
): UsageStatsSummary {
  const logPath = options.logPath ?? defaultUsageLogPath();
  const windowLabel = options.windowLabel ?? "all time";

  const bySurface: Record<TelemetrySurface, number> = { cli: 0, mcp: 0 };
  const cmdGroups = new Map<TelemetryCommand, UsageLogEntry[]>();
  const sourceAcc = new Map<string, { calls: number; totalMs: number; zeroHits: number; warnings: number }>();

  for (const e of entries) {
    bySurface[e.surface] = (bySurface[e.surface] ?? 0) + 1;
    const list = cmdGroups.get(e.command) ?? [];
    list.push(e);
    cmdGroups.set(e.command, list);

    for (const s of e.sourceStats ?? []) {
      const cur = sourceAcc.get(s.source) ?? { calls: 0, totalMs: 0, zeroHits: 0, warnings: 0 };
      cur.calls += 1;
      cur.totalMs += s.ms;
      if (s.count === 0) cur.zeroHits += 1;
      if (s.warn) cur.warnings += 1;
      sourceAcc.set(s.source, cur);
    }
  }

  const cmdOrder: TelemetryCommand[] = ["pulse", "brief", "search", "inspect", "related", "trending"];
  const byCommand: CommandSummary[] = [];
  for (const cmd of cmdOrder) {
    const group = cmdGroups.get(cmd);
    if (!group || group.length === 0) continue;
    const durations = group.map((g) => g.durationMs);
    const avgChars = Math.round(group.reduce((s, g) => s + g.outputChars, 0) / group.length);
    const within2s = group.filter((g) => g.durationMs <= 2000 && !g.error).length;
    byCommand.push({
      command: cmd,
      calls: group.length,
      cacheHits: group.filter((g) => g.cacheHit).length,
      zeroResults: group.filter((g) => !g.error && g.resultCount === 0).length,
      errors: group.filter((g) => Boolean(g.error)).length,
      medianMs: percentile(durations, 50),
      p90Ms: percentile(durations, 90),
      pctWithin2s: Math.round((within2s / group.length) * 100),
      avgOutputChars: avgChars,
      estAvgTokens: Math.round(avgChars / 4),
    });
  }

  // Detect `pulse` calls followed within 60s by `inspect`, `brief`, or `search`
  const sortedByTime = [...entries].sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
  let pulseCalls = 0;
  const followUps: PulseFollowUpPair[] = [];
  for (let i = 0; i < sortedByTime.length; i++) {
    const cur = sortedByTime[i]!;
    if (cur.command !== "pulse") continue;
    pulseCalls += 1;
    const curMs = Date.parse(cur.ts);
    if (Number.isNaN(curMs)) continue;
    const next = sortedByTime[i + 1];
    if (!next) continue;
    const nextMs = Date.parse(next.ts);
    if (Number.isNaN(nextMs)) continue;
    const gapSec = (nextMs - curMs) / 1000;
    if (
      gapSec >= 0 &&
      gapSec <= 60 &&
      (next.command === "inspect" || next.command === "brief" || next.command === "search")
    ) {
      followUps.push({
        ts: cur.ts,
        pulseQuery: cur.query,
        followUpCommand: next.command,
        followUpQuery: next.query,
        gapSeconds: Math.round(gapSec),
      });
    }
  }

  const bySource: SourceSummary[] = [...sourceAcc.entries()]
    .map(([source, a]) => ({
      source,
      calls: a.calls,
      avgMs: Math.round(a.totalMs / Math.max(1, a.calls)),
      zeroHits: a.zeroHits,
      warnings: a.warnings,
    }))
    .sort((a, b) => b.warnings - a.warnings || b.calls - a.calls);

  const recentIssues: UsageStatsSummary["recentIssues"] = [];
  for (let i = sortedByTime.length - 1; i >= 0 && recentIssues.length < 8; i--) {
    const e = sortedByTime[i]!;
    const reasons: string[] = [];
    if (e.error) reasons.push(`error: ${e.error}`);
    else if (e.resultCount === 0) reasons.push("0 results");
    if (e.command === "pulse" && e.durationMs > 2000) reasons.push(`slow pulse (${(e.durationMs / 1000).toFixed(2)}s)`);
    if (e.warnings && e.warnings.length > 0 && reasons.length === 0) {
      reasons.push(`warning: ${e.warnings[0]}`);
    }
    if (reasons.length > 0) {
      recentIssues.push({
        ts: e.ts,
        command: e.command,
        query: e.query,
        durationMs: e.durationMs,
        resultCount: e.resultCount,
        reason: reasons.join("; "),
      });
    }
  }

  return {
    logPath,
    windowLabel,
    totalCalls: entries.length,
    bySurface,
    byCommand,
    pulseFollowUps: {
      pulseCalls,
      followedUpCount: followUps.length,
      followUpRatePct: pulseCalls > 0 ? Math.round((followUps.length / pulseCalls) * 100) : 0,
      recentExamples: followUps.slice(-5).reverse(),
    },
    bySource,
    recentIssues,
  };
}

export function formatUsageStats(summary: UsageStatsSummary): string {
  const lines: string[] = [
    `# Research Usage Stats (${summary.windowLabel})`,
    `Log: \`${summary.logPath}\` | Total calls: **${summary.totalCalls}** (CLI: ${summary.bySurface.cli}, MCP: ${summary.bySurface.mcp})`,
  ];

  if (summary.totalCalls === 0) {
    lines.push("\nNo usage recorded yet. Every `pulse`, `brief`, `search`, `inspect`, `related`, and `trending` call is logged locally.");
    return lines.join("\n");
  }

  lines.push(
    "\n## Commands",
    "",
    "| Command | Calls | Cache Hits | Median | p90 | ≤2s % | Avg ~Tokens | 0-Result | Errors |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  );
  for (const c of summary.byCommand) {
    lines.push(
      `| \`${c.command}\` | ${c.calls} | ${c.cacheHits} | ${(c.medianMs / 1000).toFixed(2)}s | ${(c.p90Ms / 1000).toFixed(2)}s | ${c.pctWithin2s}% | ~${c.estAvgTokens} | ${c.zeroResults} | ${c.errors} |`,
    );
  }

  if (summary.pulseFollowUps.pulseCalls > 0) {
    lines.push(
      `\n## Fast Mode Follow-Up Rate`,
      `**${summary.pulseFollowUps.followedUpCount}/${summary.pulseFollowUps.pulseCalls}** \`pulse\` calls (**${summary.pulseFollowUps.followUpRatePct}%**) were followed within 60s by \`inspect\`, \`brief\`, or \`search\`.`,
    );
    if (summary.pulseFollowUps.recentExamples.length > 0) {
      for (const f of summary.pulseFollowUps.recentExamples) {
        lines.push(`- "${f.pulseQuery}" → \`${f.followUpCommand}\` "${f.followUpQuery}" (+${f.gapSeconds}s)`);
      }
    }
  }

  if (summary.bySource.length > 0) {
    lines.push(
      "\n## Source Reliability",
      "",
      "| Source | Calls | Avg Latency | 0-Hit % | Warnings/Timeouts |",
      "| --- | ---: | ---: | ---: | ---: |",
    );
    for (const s of summary.bySource) {
      const zeroPct = Math.round((s.zeroHits / Math.max(1, s.calls)) * 100);
      lines.push(`| ${s.source} | ${s.calls} | ${s.avgMs}ms | ${zeroPct}% | ${s.warnings} |`);
    }
  }

  if (summary.recentIssues.length > 0) {
    lines.push("\n## Recent Queries to Investigate");
    for (const item of summary.recentIssues) {
      lines.push(`- [${item.ts.slice(0, 16)}] \`${item.command}\` "${item.query}" — ${item.reason}`);
    }
  }

  return lines.join("\n");
}

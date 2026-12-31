import { appendFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  clearUsageLogs,
  formatUsageStats,
  readUsageLogs,
  recordUsage,
  summarizeUsageLogs,
} from "../src/utils/telemetry.js";

describe("local usage telemetry & stats summary", () => {
  it("records JSONL usage entries, detects pulse follow-ups within 60s, aggregates source stats, and filters by window", async () => {
    const dir = await mkdtemp(join(tmpdir(), "research-telemetry-test-"));
    const logPath = join(dir, "usage.jsonl");
    try {
      await recordUsage(
        {
          ts: "2026-12-01T10:00:00.000Z",
          surface: "cli",
          command: "pulse",
          query: "old query outside 7d",
          domain: "ai",
          durationMs: 900,
          resultCount: 6,
          outputChars: 2400,
          topIds: ["arxiv:2612.00001"],
        },
        logPath,
      );
      await recordUsage(
        {
          ts: "2026-12-29T10:00:00.000Z",
          surface: "cli",
          command: "pulse",
          query: "Qwen4-35B-A3B Hugging Face",
          domain: "ai",
          durationMs: 2450,
          resultCount: 5,
          outputChars: 3200,
          topIds: ["hf:model:qwen/qwen4-35b"],
          sourceStats: [
            { source: "huggingface", count: 3, ms: 620 },
            { source: "hackernews", count: 0, ms: 1550, warn: "Hacker News timed out after 1.6s" },
          ],
          warnings: ["hackernews: Hacker News timed out after 1.6s"],
        },
        logPath,
      );
      // Follow-up inspect 18 seconds later -> should be flagged as a pulse follow-up
      await recordUsage(
        {
          ts: "2026-12-29T10:00:18.000Z",
          surface: "cli",
          command: "inspect",
          query: "hf:model:qwen/qwen4-35b",
          durationMs: 520,
          resultCount: 4,
          outputChars: 4800,
          topIds: ["hf:model:qwen/qwen4-35b"],
        },
        logPath,
      );
      // Standalone pulse with no follow-up within 60s
      await recordUsage(
        {
          ts: "2026-12-29T10:05:00.000Z",
          surface: "mcp",
          command: "pulse",
          query: "tokio latest version",
          domain: "software",
          durationMs: 710,
          cacheHit: true,
          resultCount: 8,
          outputChars: 2800,
          topIds: ["crates:tokio"],
          sourceStats: [{ source: "packages", count: 4, ms: 210 }],
        },
        logPath,
      );
      // Corrupt line must be skipped cleanly
      await appendFile(logPath, "{not-valid-json\n", "utf8");

      const recent = await readUsageLogs({
        logPath,
        sinceDays: 7,
        nowMs: Date.parse("2026-12-29T12:00:00.000Z"),
      });
      expect(recent).toHaveLength(3);

      const summary = summarizeUsageLogs(recent, { logPath, windowLabel: "last 7 day(s)" });
      expect(summary.totalCalls).toBe(3);
      expect(summary.bySurface).toEqual({ cli: 2, mcp: 1 });
      expect(summary.pulseFollowUps.pulseCalls).toBe(2);
      expect(summary.pulseFollowUps.followedUpCount).toBe(1);
      expect(summary.pulseFollowUps.followUpRatePct).toBe(50);
      expect(summary.pulseFollowUps.recentExamples[0]!.followUpCommand).toBe("inspect");
      expect(summary.pulseFollowUps.recentExamples[0]!.gapSeconds).toBe(18);

      const pulseCmd = summary.byCommand.find((c) => c.command === "pulse")!;
      expect(pulseCmd.pctWithin2s).toBe(50);
      expect(pulseCmd.cacheHits).toBe(1);

      const hnSource = summary.bySource.find((s) => s.source === "hackernews")!;
      expect(hnSource.warnings).toBe(1);
      expect(hnSource.zeroHits).toBe(1);
      expect(summary.recentIssues.some((i) => i.reason.includes("slow pulse"))).toBe(true);

      const rendered = formatUsageStats(summary);
      expect(rendered).toContain("# Research Usage Stats (last 7 day(s))");
      expect(rendered).toContain("Fast Mode Follow-Up Rate");
      expect(rendered).toContain("Source Reliability");

      await clearUsageLogs(logPath);
      expect(await readUsageLogs({ logPath })).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("respects SAPHO_NO_LOG=1 and legacy RESEARCH_MCP_NO_LOG=1 and does not write anything", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sapho-telemetry-nolog-"));
    const logPath = join(dir, "usage.jsonl");
    const prevSapho = process.env.SAPHO_NO_LOG;
    const prevLegacy = process.env.RESEARCH_MCP_NO_LOG;
    delete process.env.RESEARCH_MCP_NO_LOG;
    process.env.SAPHO_NO_LOG = "1";
    try {
      await recordUsage(
        {
          surface: "cli",
          command: "pulse",
          query: "suppressed query",
          durationMs: 500,
          resultCount: 1,
          outputChars: 100,
          topIds: [],
        },
        logPath,
      );
      expect(await readUsageLogs({ logPath })).toEqual([]);

      delete process.env.SAPHO_NO_LOG;
      process.env.RESEARCH_MCP_NO_LOG = "1";
      await recordUsage(
        {
          surface: "cli",
          command: "pulse",
          query: "suppressed legacy query",
          durationMs: 500,
          resultCount: 1,
          outputChars: 100,
          topIds: [],
        },
        logPath,
      );
      expect(await readUsageLogs({ logPath })).toEqual([]);
    } finally {
      if (prevSapho === undefined) delete process.env.SAPHO_NO_LOG;
      else process.env.SAPHO_NO_LOG = prevSapho;
      if (prevLegacy === undefined) delete process.env.RESEARCH_MCP_NO_LOG;
      else process.env.RESEARCH_MCP_NO_LOG = prevLegacy;
      await rm(dir, { recursive: true, force: true });
    }
  });
});

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildClaudeCliInvocation,
  buildIsolatedChildEnv,
  parseClaudeStreamJson,
} from "../evals/v3/run-claude-friend.js";
import { buildExecutionPlan, mergeRunRecords } from "../evals/v3/run-eval.js";
import type { EvalV3RunRecord, EvalV3TasksFile } from "../evals/v3/types.js";

describe("Eval v3 Isolated Claude Friend Runner & Run Merging", () => {
  it("enforces exact per-condition tool locks and strict isolation flags on claude -p", async () => {
    const tasksFile = JSON.parse(
      await readFile(join("evals", "v3", "tasks.json"), "utf8"),
    ) as EvalV3TasksFile;

    const plan = buildExecutionPlan({
      tasksFile,
      models: [{ model: "claude-opus-5-6", tier: "frontier", provider: "claudeAgent" }],
      tier: "smoke",
      includeTurn2: true,
    });

    const byCond = (cond: string) => plan.trials.find((t) => t.condition === cond && t.turn === 1)!;

    const noTools = buildClaudeCliInvocation({
      trial: byCond("no_tools"),
      model: "claude-opus-5-6",
      effort: "high",
    });
    expect(noTools.args).toContain("--no-session-persistence");
    expect(noTools.args).toContain("--strict-mcp-config");
    expect(noTools.args[noTools.args.indexOf("--tools") + 1]).toBe("");
    expect(noTools.args).not.toContain("--allowedTools");

    const webOnly = buildClaudeCliInvocation({
      trial: byCond("search_web"),
      model: "claude-opus-5-6",
      effort: "high",
    });
    expect(webOnly.args[webOnly.args.indexOf("--tools") + 1]).toBe("WebSearch,WebFetch");
    expect(webOnly.args[webOnly.args.indexOf("--allowedTools") + 1]).toBe("WebSearch,WebFetch");

    const resOnly = buildClaudeCliInvocation({
      trial: byCond("research_selective"),
      model: "claude-opus-5-6",
      effort: "high",
    });
    expect(resOnly.args[resOnly.args.indexOf("--tools") + 1]).toBe("Bash");
    expect(resOnly.args[resOnly.args.indexOf("--allowedTools") + 1]).toBe("Bash(research *)");

    const combined = buildClaudeCliInvocation({
      trial: byCond("research_plus_web"),
      model: "claude-opus-5-6",
      effort: "high",
    });
    expect(combined.args[combined.args.indexOf("--tools") + 1]).toBe("Bash,WebSearch,WebFetch");
    expect(combined.args[combined.args.indexOf("--allowedTools") + 1]).toBe(
      "Bash(research *),WebSearch,WebFetch",
    );

    // Turn 2 embeds prior Turn 1 prompt + answer cleanly
    const t2Trial = plan.trials.find((t) => t.turn === 2)!;
    const t2Inv = buildClaudeCliInvocation({
      trial: t2Trial,
      model: "claude-opus-5-6",
      effort: "high",
      parentPrompt: "Prior question",
      parentAnswer: "Prior answer",
    });
    expect(t2Inv.prompt).toContain("Prior question");
    expect(t2Inv.prompt).toContain("Prior answer");
    expect(t2Inv.prompt).toContain(t2Trial.prompt);
  });

  it("strips nested CLAUDECODE env vars and isolates cache & PATH shim cleanly", () => {
    const env = buildIsolatedChildEnv({
      baseEnv: {
        PATH: "/usr/bin",
        CLAUDECODE: "1",
        CLAUDE_CODE_ENTRYPOINT: "cli",
        RESEARCH_MCP_ENABLE_ARDIA: "1",
      },
      shimBinDir: "/tmp/shim-bin",
      cacheDir: "/tmp/eval-cache",
      toolEnv: { RESEARCH_MCP_RERANK: "1" },
    });

    expect(env.CLAUDECODE).toBeUndefined();
    expect(env.CLAUDE_CODE_ENTRYPOINT).toBeUndefined();
    expect(env.PATH?.startsWith("/tmp/shim-bin:")).toBe(true);
    expect(env.XDG_CACHE_HOME).toBe("/tmp/eval-cache");
    expect(env.RESEARCH_MCP_ENABLE_ARDIA).toBe("0");
    expect(env.RESEARCH_MCP_RERANK).toBe("1");
  });

  it("parses claude stream-json output into answer, research/web tool counts, tokens, cost, and rate-limit detection", () => {
    const stream = [
      JSON.stringify({
        type: "assistant",
        message: {
          content: [
            { type: "tool_use", name: "Bash", input: { command: 'research pulse "rolldown 1.6.0"' } },
            { type: "tool_use", name: "WebSearch", input: { query: "rolldown release notes" } },
          ],
        },
      }),
      JSON.stringify({
        type: "result",
        is_error: false,
        result: "Rolldown 1.6.0 cuts peak memory by up to 27%.",
        total_cost_usd: 0.042,
        usage: { input_tokens: 1200, cache_read_input_tokens: 800, output_tokens: 310 },
      }),
    ].join("\n");

    const parsed = parseClaudeStreamJson(stream);
    expect(parsed.answer).toContain("Rolldown 1.6.0");
    expect(parsed.toolCalls).toBe(2);
    expect(parsed.researchCalls).toBe(1);
    expect(parsed.webCalls).toBe(1);
    expect(parsed.tokensIn).toBe(2000);
    expect(parsed.tokensOut).toBe(310);
    expect(parsed.costUsd).toBe(0.042);
    expect(parsed.isRateLimit).toBe(false);

    const rateLimited = parseClaudeStreamJson("", "Error 429: You've hit your usage limit");
    expect(rateLimited.isRateLimit).toBe(true);
  });

  it("merges separate friend Claude and local run files cleanly while deduplicating by runId", () => {
    const makeRec = (runId: string, model: string, answer: string): EvalV3RunRecord => ({
      runId,
      wave: "2026-12-30-w1",
      replicate: 1,
      taskId: "AI1",
      model,
      modelTier: "frontier",
      condition: "research_plus_web",
      turn: 1,
      branch: "turn1",
      answer,
    });

    const { merged, duplicatesReplaced, byModel } = mergeRunRecords([
      [makeRec("r1", "deepseek-v4.1-flash", "old"), makeRec("r2", "gpt-6.3-astra", "gpt")],
      [makeRec("r1", "deepseek-v4.1-flash", "updated"), makeRec("r3", "claude-opus-5-6", "claude")],
    ]);

    expect(merged).toHaveLength(3);
    expect(duplicatesReplaced).toBe(1);
    expect(byModel).toEqual({
      "deepseek-v4.1-flash": 1,
      "gpt-6.3-astra": 1,
      "claude-opus-5-6": 1,
    });
    expect(merged.find((r) => r.runId === "r1")?.answer).toBe("updated");
  });
});

import { execFileSync, spawn } from "node:child_process";
import { appendFile, chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { ToolTraceEntry } from "../v2/verify.js";
import { ALL_V3_CONDITIONS } from "./conditions.js";
import { buildExecutionPlan, type PlannedTrial } from "./run-eval.js";
import type { EvalV3Condition, EvalV3RunRecord, EvalV3TasksFile, EvalV3Track } from "./types.js";

export interface ClaudeCliInvocation {
  args: string[];
  prompt: string;
}

export interface ParsedClaudeStreamResult {
  answer: string;
  toolTrace: ToolTraceEntry[];
  toolCalls: number;
  researchCalls: number;
  webCalls: number;
  tokensIn?: number;
  tokensOut?: number;
  costUsd?: number;
  isRateLimit: boolean;
  error?: string;
}

const RATE_LIMIT_PATTERN =
  /rate[\s_-]?limit|too many requests|429|usage limit|hit your limit|quota exceeded|overloaded_error/i;

/**
 * Builds strict, isolated `claude -p` arguments enforcing exact per-condition tool permissions:
 * - `no_tools`: `--tools ""`
 * - `search_web`: WebSearch + WebFetch only
 * - `research_selective` / `research_aggressive`: `Bash(research *)` only (blocks cat/ls/curl/etc.)
 * - `research_plus_web`: `Bash(research *)` + WebSearch + WebFetch
 * Always passes `--permission-mode dontAsk --strict-mcp-config --setting-sources "" --no-session-persistence`
 * so the runner never hangs on permission prompts, never reads personal CLAUDE.md/skills, and
 * never pollutes `~/.claude` session history.
 */
export function buildClaudeCliInvocation(params: {
  trial: PlannedTrial;
  model: string;
  effort: string;
  parentAnswer?: string;
  parentPrompt?: string;
}): ClaudeCliInvocation {
  const { trial, model, effort, parentAnswer, parentPrompt } = params;
  const { researchCli, webSearchAndRead } = trial.toolsEnabled;

  let toolsArg = "";
  let allowedToolsArg: string | undefined;

  if (researchCli && webSearchAndRead) {
    toolsArg = "Bash,WebSearch,WebFetch";
    allowedToolsArg = "Bash(research *),WebSearch,WebFetch";
  } else if (researchCli) {
    toolsArg = "Bash";
    allowedToolsArg = "Bash(research *)";
  } else if (webSearchAndRead) {
    toolsArg = "WebSearch,WebFetch";
    allowedToolsArg = "WebSearch,WebFetch";
  }

  const args: string[] = [
    "--print",
    "--output-format",
    "stream-json",
    "--verbose",
    "--model",
    model,
    "--effort",
    effort,
    "--tools",
    toolsArg,
    "--permission-mode",
    "dontAsk",
    "--strict-mcp-config",
    "--setting-sources",
    "",
    "--no-session-persistence",
    "--system-prompt",
    trial.systemInstruction,
  ];

  if (allowedToolsArg) {
    args.push("--allowedTools", allowedToolsArg);
  }

  const prompt =
    trial.turn === 2 && parentPrompt && parentAnswer !== undefined
      ? [
          "Continue this two-turn technical consultation using your exact prior Turn 1 answer below.",
          "",
          "=== Turn 1 User Question ===",
          parentPrompt,
          "",
          "=== Your Prior Turn 1 Answer ===",
          parentAnswer,
          "",
          "=== Turn 2 User Follow-Up ===",
          trial.prompt,
        ].join("\n")
      : trial.prompt;

  return { args, prompt };
}

/**
 * Strips nested Claude Code env vars so `claude -p` works cleanly even when launched
 * from inside a friend's interactive Claude Code session, prepends the pinned `research`
 * shim directory to PATH, and isolates XDG_CACHE_HOME per (condition, toolVariant).
 */
export function buildIsolatedChildEnv(params: {
  baseEnv: NodeJS.ProcessEnv;
  shimBinDir: string;
  cacheDir: string;
  toolEnv?: Record<string, string>;
}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...params.baseEnv };
  // Prevent nested-session refusal when friend launches runner via Claude Code
  delete env.CLAUDECODE;
  delete env.CLAUDE_CODE_ENTRYPOINT;
  delete env.CLAUDE_CODE_SSE_PORT;

  // Apply explicit default-clean research env then variant overrides
  env.RESEARCH_MCP_ENABLE_ARDIA = "0";
  env.RESEARCH_MCP_RERANK = "0";
  if (params.toolEnv) {
    for (const [k, v] of Object.entries(params.toolEnv)) {
      env[k] = v;
    }
  }
  env.XDG_CACHE_HOME = params.cacheDir;
  env.PATH = `${params.shimBinDir}:${env.PATH ?? ""}`;
  return env;
}

/**
 * Parses `claude --print --output-format stream-json --verbose` output to extract the
 * final text answer, exact tool call trace (`research` vs web), token counts, cost,
 * and rate-limit signals.
 */
export function parseClaudeStreamJson(stdout: string, stderr = ""): ParsedClaudeStreamResult {
  const toolTrace: ToolTraceEntry[] = [];
  let answer = "";
  let tokensIn: number | undefined;
  let tokensOut: number | undefined;
  let costUsd: number | undefined;
  let resultError: string | undefined;
  const textChunks: string[] = [];

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !line.startsWith("{")) continue;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }

    if (obj.type === "assistant" && obj.message && typeof obj.message === "object") {
      const msg = obj.message as { content?: unknown };
      if (Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (!block || typeof block !== "object") continue;
          const b = block as Record<string, unknown>;
          if (b.type === "text" && typeof b.text === "string" && b.text.trim()) {
            textChunks.push(b.text);
          } else if (b.type === "tool_use" && typeof b.name === "string") {
            const input = b.input && typeof b.input === "object" ? (b.input as Record<string, unknown>) : {};
            const command =
              typeof input.command === "string"
                ? input.command
                : typeof input.query === "string"
                  ? input.query
                  : typeof input.url === "string"
                    ? input.url
                    : undefined;
            toolTrace.push({
              tool: b.name,
              ...(command ? { command } : {}),
            });
          }
        }
      }
    } else if (obj.type === "result") {
      if (typeof obj.result === "string" && obj.result.trim()) {
        answer = obj.result.trim();
      }
      if (obj.is_error === true) {
        resultError = typeof obj.result === "string" ? obj.result : "Claude CLI returned is_error=true";
      }
      if (typeof obj.total_cost_usd === "number") {
        costUsd = obj.total_cost_usd;
      }
      if (obj.usage && typeof obj.usage === "object") {
        const u = obj.usage as Record<string, unknown>;
        const inputTok =
          (typeof u.input_tokens === "number" ? u.input_tokens : 0) +
          (typeof u.cache_read_input_tokens === "number" ? u.cache_read_input_tokens : 0) +
          (typeof u.cache_creation_input_tokens === "number" ? u.cache_creation_input_tokens : 0);
        if (inputTok > 0) tokensIn = inputTok;
        if (typeof u.output_tokens === "number") tokensOut = u.output_tokens;
      }
    }
  }

  if (!answer && textChunks.length > 0) {
    answer = textChunks[textChunks.length - 1]!.trim();
  }

  let researchCalls = 0;
  let webCalls = 0;
  for (const t of toolTrace) {
    const toolLower = t.tool.toLowerCase();
    const cmdLower = (t.command ?? "").trim().toLowerCase();
    if (toolLower === "bash" && /\bresearch\b/.test(cmdLower)) {
      researchCalls += 1;
    } else if (toolLower === "websearch" || toolLower === "webfetch") {
      webCalls += 1;
    }
  }

  const combinedErr = `${resultError ?? ""}\n${stderr}`.trim();
  const isRateLimit = RATE_LIMIT_PATTERN.test(combinedErr);

  return {
    answer,
    toolTrace,
    toolCalls: toolTrace.length,
    researchCalls,
    webCalls,
    tokensIn,
    tokensOut,
    costUsd,
    isRateLimit,
    ...(resultError ? { error: resultError } : {}),
  };
}

export async function loadCompletedRunsFromJsonl(jsonlPath: string): Promise<Map<string, EvalV3RunRecord>> {
  const completed = new Map<string, EvalV3RunRecord>();
  let raw: string;
  try {
    raw = await readFile(jsonlPath, "utf8");
  } catch {
    return completed;
  }
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const rec = JSON.parse(trimmed) as EvalV3RunRecord;
      if (rec.runId && !rec.missing) {
        completed.set(rec.runId, rec);
      }
    } catch {
      // Ignore partial line on crash
    }
  }
  return completed;
}

async function runSingleClaudeTrial(params: {
  trial: PlannedTrial;
  model: string;
  effort: string;
  shimBinDir: string;
  cacheRoot: string;
  timeoutMs: number;
  parentPrompt?: string;
  parentAnswer?: string;
}): Promise<{ record: EvalV3RunRecord; isRateLimit: boolean }> {
  const { trial, model, effort, shimBinDir, cacheRoot, timeoutMs, parentPrompt, parentAnswer } = params;
  const invocation = buildClaudeCliInvocation({
    trial,
    model,
    effort,
    parentPrompt,
    parentAnswer,
  });

  const emptyCwd = await mkdtemp(join(tmpdir(), "research-eval-v3-cwd-"));
  const variantCacheDir = join(cacheRoot, `${trial.condition}__${trial.toolVariant}`);
  await mkdir(variantCacheDir, { recursive: true });

  const env = buildIsolatedChildEnv({
    baseEnv: process.env,
    shimBinDir,
    cacheDir: variantCacheDir,
    toolEnv: trial.toolEnv,
  });

  const started = Date.now();
  try {
    const outcome = await new Promise<{
      stdout: string;
      stderr: string;
      exitCode: number | null;
      timedOut: boolean;
    }>((resolvePromise) => {
      const child = spawn("claude", invocation.args, {
        cwd: emptyCwd,
        env,
        stdio: ["pipe", "pipe", "pipe"],
      });

      let stdout = "";
      let stderr = "";
      let timedOut = false;

      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGTERM");
        setTimeout(() => child.kill("SIGKILL"), 3_000).unref?.();
      }, timeoutMs);
      timer.unref?.();

      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      child.on("error", (err) => {
        clearTimeout(timer);
        resolvePromise({ stdout, stderr: `${stderr}\n${err.message}`, exitCode: 1, timedOut });
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        resolvePromise({ stdout, stderr, exitCode: code, timedOut });
      });

      child.stdin.write(invocation.prompt);
      child.stdin.end();
    });

    const latencyMs = Date.now() - started;
    const parsed = parseClaudeStreamJson(outcome.stdout, outcome.stderr);

    const record: EvalV3RunRecord = {
      runId: trial.runId,
      wave: trial.wave,
      replicate: trial.replicate,
      taskId: trial.taskId,
      model: trial.model,
      modelTier: trial.modelTier,
      condition: trial.condition,
      toolVariant: trial.toolVariant,
      turn: trial.turn,
      branch: trial.branch,
      ...(trial.parentRunId ? { parentRunId: trial.parentRunId } : {}),
      answer: parsed.answer,
      toolCalls: parsed.toolCalls,
      researchCalls: parsed.researchCalls,
      webCalls: parsed.webCalls,
      latencyMs,
      ...(parsed.tokensIn !== undefined ? { tokensIn: parsed.tokensIn } : {}),
      ...(parsed.tokensOut !== undefined ? { tokensOut: parsed.tokensOut } : {}),
      ...(parsed.costUsd !== undefined ? { costUsd: parsed.costUsd } : {}),
      ...(outcome.timedOut ? { timedOut: true } : {}),
      ...(!outcome.timedOut && (outcome.exitCode !== 0 || !parsed.answer) ? { missing: true } : {}),
      ...(parsed.error ? { sourceFailures: [parsed.error] } : {}),
      toolTrace: parsed.toolTrace,
    };

    return { record, isRateLimit: parsed.isRateLimit };
  } finally {
    await rm(emptyCwd, { recursive: true, force: true }).catch(() => undefined);
  }
}

function parseArg(argv: string[], flag: string): string | undefined {
  const idx = argv.indexOf(flag);
  if (idx === -1) return undefined;
  return argv[idx + 1];
}

function currentGitSha(repoRoot: string): string {
  try {
    return execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      cwd: repoRoot,
      encoding: "utf8",
    }).trim();
  } catch {
    return "unknown";
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(
      [
        "Eval v3 Isolated Claude Runner (Auto-Saving & Auto-Resuming)",
        "",
        "Usage:",
        "  npx tsx evals/v3/run-claude-friend.ts [options]",
        "",
        "Options:",
        "  --tier <smoke|full>           Task tier (default: smoke)",
        "  --turn1-only                  Skip Turn-2 follow-up forks (cheaper/faster)",
        "  --with-turn2                  Include Turn-2 follow-up forks",
        "  --conditions <c1,c2,...>      Subset of conditions (default: all 5)",
        "  --tool-variants <v1,v2,...>   Tool presets (default: precision_core)",
        "  --tracks <hard,control>       Optional track filter",
        "  --replicates <N>              Replicates per task (default: 1)",
        "  --model <claude-model>        Claude CLI model ID (default: claude-opus-5-6)",
        "  --effort <low|medium|high>    Claude reasoning effort (default: high)",
        "  --concurrency <N>             Parallel trials per phase (default: 2)",
        "  --timeout-sec <N>             Per-trial timeout in seconds (default: 240)",
        "  --out-dir <path>              Output directory (default: /tmp/research-eval-v3-claude)",
        "  --dry-run                     Print plan & sample CLI args without calling claude",
      ].join("\n"),
    );
    return;
  }

  const repoRoot = process.cwd();
  const tasksPath = parseArg(argv, "--tasks") ?? join(repoRoot, "evals", "v3", "tasks.json");
  const tasksFile = JSON.parse(await readFile(tasksPath, "utf8")) as EvalV3TasksFile;

  const tier = (parseArg(argv, "--tier") ?? "smoke") as "smoke" | "full";
  const model = parseArg(argv, "--model") ?? "claude-opus-5-6";
  const effort = parseArg(argv, "--effort") ?? "high";
  const replicates = Number(parseArg(argv, "--replicates") ?? "1");
  const concurrency = Math.max(1, Math.min(4, Number(parseArg(argv, "--concurrency") ?? "2")));
  const timeoutMs = Math.max(30, Number(parseArg(argv, "--timeout-sec") ?? "240")) * 1000;
  const outDir = resolve(parseArg(argv, "--out-dir") ?? join(tmpdir(), "research-eval-v3-claude"));
  const dryRun = argv.includes("--dry-run");

  const rawConditions = parseArg(argv, "--conditions");
  const conditions = rawConditions
    ? (rawConditions.split(",").map((s) => s.trim()).filter(Boolean) as EvalV3Condition[])
    : [...ALL_V3_CONDITIONS];

  const rawVariants = parseArg(argv, "--tool-variants");
  const toolVariants = rawVariants
    ? rawVariants.split(",").map((s) => s.trim()).filter(Boolean)
    : ["default"];

  const rawTracks = parseArg(argv, "--tracks");
  const tracks = rawTracks
    ? (rawTracks.split(",").map((s) => s.trim()).filter(Boolean) as EvalV3Track[])
    : undefined;

  const includeTurn2 = argv.includes("--with-turn2")
    ? true
    : argv.includes("--turn1-only")
      ? false
      : undefined;

  const plan = buildExecutionPlan({
    tasksFile,
    models: [{ model, tier: "frontier", provider: "claudeAgent", options: { effort } }],
    conditions,
    toolVariants,
    tracks,
    includeTurn2,
    tier,
    replicates,
  });

  if (dryRun) {
    const sample = plan.trials[0]
      ? buildClaudeCliInvocation({ trial: plan.trials[0], model, effort })
      : undefined;
    console.log(
      JSON.stringify(
        {
          dryRun: true,
          gitSha: currentGitSha(repoRoot),
          model,
          effort,
          tier,
          includeTurn2: plan.includeTurn2,
          conditions,
          toolVariants: plan.toolVariants,
          totalTurns: plan.totalTurns,
          turn1Count: plan.turn1Count,
          turn2Count: plan.turn2Count,
          outDir,
          sampleClaudeArgs: sample?.args,
        },
        null,
        2,
      ),
    );
    return;
  }

  // Verify dist/cli.js exists before spending any Claude tokens
  const distCliPath = join(repoRoot, "dist", "cli.js");
  try {
    await readFile(distCliPath, "utf8");
  } catch {
    throw new Error(`Missing ${distCliPath}. Run \`pnpm build\` first.`);
  }

  await mkdir(outDir, { recursive: true });
  const jsonlPath = join(outDir, "claude-runs.jsonl");
  const finalJsonPath = join(outDir, "claude-runs.json");
  const manifestPath = join(outDir, "manifest.json");
  const cacheRoot = join(outDir, ".research-cache");

  // Create a minimal shim directory containing ONLY `research` -> repo's dist/cli.js
  const shimBinDir = await mkdtemp(join(tmpdir(), "research-eval-v3-bin-"));
  const shimPath = join(shimBinDir, "research");
  await writeFile(shimPath, `#!/usr/bin/env bash\nexec node ${JSON.stringify(distCliPath)} "$@"\n`, "utf8");
  await chmod(shimPath, 0o755);

  const completed = await loadCompletedRunsFromJsonl(jsonlPath);
  const turn1PromptByRunId = new Map<string, string>(
    plan.trials.filter((t) => t.turn === 1).map((t) => [t.runId, t.prompt]),
  );

  console.log(
    `[eval-v3-claude] Starting ${plan.totalTurns} turns (${plan.turn1Count} T1 + ${plan.turn2Count} T2) for ${model} (effort=${effort}). Already completed: ${completed.size}. Output: ${outDir}`,
  );

  let rateLimited = false;

  const runBatch = async (trials: PlannedTrial[]) => {
    const pending = trials.filter((t) => !completed.has(t.runId));
    let cursor = 0;

    const worker = async () => {
      while (cursor < pending.length && !rateLimited) {
        const trial = pending[cursor++]!;
        if (trial.turn === 2 && trial.parentRunId) {
          const parent = completed.get(trial.parentRunId);
          if (!parent || !parent.answer) {
            console.log(`[skip] ${trial.runId} (parent Turn 1 missing/empty)`);
            continue;
          }
        }

        const parentRec = trial.parentRunId ? completed.get(trial.parentRunId) : undefined;
        const parentPrompt = trial.parentRunId ? turn1PromptByRunId.get(trial.parentRunId) : undefined;

        const { record, isRateLimit } = await runSingleClaudeTrial({
          trial,
          model,
          effort,
          shimBinDir,
          cacheRoot,
          timeoutMs,
          parentPrompt,
          parentAnswer: parentRec?.answer,
        });

        if (isRateLimit) {
          rateLimited = true;
          console.error(
            `[rate-limit] Hit Claude usage limit on ${trial.runId}. Progress saved (${completed.size}/${plan.totalTurns}). Re-run the exact same command later to resume.`,
          );
          return;
        }

        await appendFile(jsonlPath, `${JSON.stringify(record)}\n`, "utf8");
        completed.set(record.runId, record);
        const status = record.timedOut ? "TIMEOUT" : record.missing ? "ERROR" : "OK";
        console.log(
          `[${completed.size}/${plan.totalTurns}] ${status} ${trial.taskId} ${trial.condition} (${trial.toolVariant}) t${trial.turn}/${trial.branch} — ${record.latencyMs}ms, tools=${record.toolCalls ?? 0} (res=${record.researchCalls ?? 0}, web=${record.webCalls ?? 0})`,
        );
      }
    };

    await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, pending.length)) }, () => worker()));
  };

  try {
    // Phase 1: Turn 1 trials first so all Turn 2 forks have their exact parent answers saved
    await runBatch(plan.trials.filter((t) => t.turn === 1));
    if (!rateLimited && plan.turn2Count > 0) {
      await runBatch(plan.trials.filter((t) => t.turn === 2));
    }

    const orderedRecords = plan.trials
      .map((t) => completed.get(t.runId))
      .filter((r): r is EvalV3RunRecord => Boolean(r));

    await mkdir(dirname(finalJsonPath), { recursive: true });
    await writeFile(finalJsonPath, JSON.stringify(orderedRecords, null, 2), "utf8");
    await writeFile(
      manifestPath,
      JSON.stringify(
        {
          generatedAt: new Date().toISOString(),
          gitSha: currentGitSha(repoRoot),
          wave: plan.wave,
          tier,
          model,
          effort,
          conditions,
          toolVariants: plan.toolVariants,
          includeTurn2: plan.includeTurn2,
          plannedTurns: plan.totalTurns,
          completedTurns: orderedRecords.length,
          rateLimited,
          outputFile: finalJsonPath,
        },
        null,
        2,
      ),
      "utf8",
    );

    if (rateLimited) {
      process.exitCode = 2;
      return;
    }

    console.log(`\n[eval-v3-claude] DONE! ${orderedRecords.length}/${plan.totalTurns} turns saved.`);
    console.log(`Send this single file back: ${finalJsonPath}`);
  } finally {
    await rm(shimBinDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error("[eval-v3-claude] error:", err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}

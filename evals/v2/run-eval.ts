import { randomInt } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  computeEvalScore,
  computeFastScore,
  computeLandscapeScore,
  computeRoutingScore,
  EvidenceCache,
  formatVerificationCard,
  verifyAnswer,
  type AnswerVerificationReport,
  type EvalTaskAnswerKey,
  type FastScoreBreakdown,
  type JudgeCandidateV22,
  type LandscapeScoreBreakdown,
  type RoutingScoreBreakdown,
  type ScoreBreakdown,
  type ToolTraceEntry,
} from "./verify.js";

export type FailureStage =
  | "none"
  | "source_unavailable"
  | "retrieval_miss"
  | "ranking_miss"
  | "inspection_miss"
  | "agent_ignored_evidence"
  | "visible_map_omission"
  | "routing_mistake"
  | "unsupported_synthesis";

export type EvalTrack = "fast" | "landscape" | "routing";

export interface EvalTask {
  id: string;
  bucket: string;
  track?: EvalTrack;
  implicitResearch: boolean;
  wordLimit?: number;
  maxCitations?: number;
  expectedRoute?: "no_tool" | "pulse" | "brief" | "search_web";
  prompt: string;
  answerKey: EvalTaskAnswerKey;
}

export interface EvalTasksFile {
  version: string;
  wordLimit: number;
  smokeTaskIds: string[];
  tasks: EvalTask[];
}

export type EvalCondition =
  | "no_tools"
  | "search_web"
  | "research"
  | "research_plus_web"
  | "research_with_x"
  | "research_pulse"
  | "research_brief"
  | "skill_auto";

export interface CandidateRunRecord {
  taskId: string;
  model: string;
  condition: EvalCondition;
  answer: string;
  toolCalls?: number;
  backendRequests?: number;
  /** End-to-end latency in milliseconds. */
  latencyMs?: number;
  /** Tool execution latency in milliseconds (separate from model thinking time). */
  toolLatencyMs?: number;
  tokensIn?: number;
  tokensOut?: number;
  costUsd?: number;
  timedOut?: boolean;
  sourceFailures?: string[];
  /** Optional canonical IDs returned by tools before/after ranking for failure attribution. */
  retrievedCanonicalIds?: string[];
  topRankedCanonicalIds?: string[];
  inspectedCanonicalIds?: string[];
  /** Optional observed tool execution trace for routing & BeyondTop3 attribution. */
  toolTrace?: ToolTraceEntry[];
}

export interface VerifiedRunRecord extends CandidateRunRecord {
  verification: AnswerVerificationReport;
  failureStage: FailureStage;
}

export interface JudgeTaskOutput {
  candidates: Record<string, JudgeCandidateV22>;
}

function classifyFailureStage(
  run: CandidateRunRecord,
  v: AnswerVerificationReport,
  task?: EvalTask,
): FailureStage {
  if (task?.track === "routing" && task.expectedRoute) {
    const r = computeRoutingScore({
      expectedRoute: task.expectedRoute,
      toolTrace: run.toolTrace,
      toolCalls: run.toolCalls,
    });
    return r.disciplinePass ? "none" : "routing_mistake";
  }
  if (v.requiredFactsGroundedCoverage >= 0.8 && !v.capTriggered) return "none";
  if (run.timedOut || (run.sourceFailures && run.sourceFailures.length > 0 && v.totalUrls === 0)) {
    return "source_unavailable";
  }
  if (v.capTriggered) return "unsupported_synthesis";
  const expected = new Set<string>();
  for (const r of v.resolvedUrls) {
    if (r.status === "valid") expected.add(r.canonicalId);
  }
  if (run.retrievedCanonicalIds && run.retrievedCanonicalIds.length > 0) {
    const usedAny = run.retrievedCanonicalIds.some((id) => expected.has(id));
    if (!usedAny) return "agent_ignored_evidence";
    if (run.topRankedCanonicalIds && run.topRankedCanonicalIds.length === 0) return "ranking_miss";
    if (run.inspectedCanonicalIds && run.inspectedCanonicalIds.length === 0) return "inspection_miss";
    return "unsupported_synthesis";
  }
  return run.condition === "no_tools" ? "unsupported_synthesis" : "retrieval_miss";
}

function shuffle<T>(arr: T[]): T[] {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = randomInt(0, i + 1);
    [copy[i], copy[j]] = [copy[j]!, copy[i]!];
  }
  return copy;
}

function percentile(nums: number[], p: number): number | undefined {
  if (nums.length === 0) return undefined;
  const sorted = [...nums].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function formatSec(ms?: number): string {
  return ms === undefined || !Number.isFinite(ms) ? "n/a" : (ms / 1000).toFixed(2);
}

function emptyRoutingVerification(wordCount: number, wordLimit: number): AnswerVerificationReport {
  return {
    wordCount,
    wordLimit,
    overWordLimit: false,
    totalUrls: 0,
    uniqueCanonicalAssets: 0,
    urlCounts: { valid: 0, wrong_identity: 0, missing: 0, blocked: 0, timeout: 0, unresolved: 0 },
    resolvedUrls: [],
    claims: [],
    claimVerifications: [],
    deterministicChecklist: [],
    requiredFactsCoverage: 1,
    requiredFactsGroundedCoverage: 1,
    freshArtifactsInWindow: [],
    materialFabrications: [],
    verificationCoverage: 1,
    capTriggered: false,
    capReasons: [],
  };
}

async function cmdVerify(args: string[]): Promise<void> {
  const runsPath = args[0];
  if (!runsPath) {
    console.error(
      "Usage: tsx evals/v2/run-eval.ts verify <runs.json> --out-dir <dir> [--tasks evals/v2/tasks.json] [--cache evals/v2/.cache/evidence.json]",
    );
    process.exit(1);
  }

  const getFlag = (name: string): string | undefined => {
    const idx = args.indexOf(name);
    return idx !== -1 ? args[idx + 1] : undefined;
  };

  const outDir = getFlag("--out-dir") ?? dirname(runsPath);
  const tasksPath = getFlag("--tasks") ?? "evals/v2/tasks.json";
  const cachePath = getFlag("--cache") ?? "evals/v2/.cache/evidence-cache.json";

  const tasksFile = JSON.parse(await readFile(tasksPath, "utf8")) as EvalTasksFile;
  const taskMap = new Map(tasksFile.tasks.map((t) => [t.id, t]));
  const runs = JSON.parse(await readFile(runsPath, "utf8")) as CandidateRunRecord[];

  // Reject duplicate (model, taskId, condition) records early
  const seenKeys = new Set<string>();
  for (const run of runs) {
    const dk = `${run.model}|||${run.taskId}|||${run.condition}`;
    if (seenKeys.has(dk)) {
      throw new Error(`Duplicate candidate record in ${runsPath}: ${run.model} / ${run.taskId} / ${run.condition}`);
    }
    seenKeys.add(dk);
  }

  const cache = new EvidenceCache(cachePath);
  await cache.load();

  const verified: VerifiedRunRecord[] = [];
  for (const run of runs) {
    const task = taskMap.get(run.taskId);
    if (!task) throw new Error(`Unknown taskId "${run.taskId}" in ${runsPath}`);
    const effectiveWordLimit = task.wordLimit ?? tasksFile.wordLimit;
    const verification =
      task.track === "routing"
        ? emptyRoutingVerification(
            run.answer.trim() ? run.answer.trim().split(/\s+/).length : 0,
            effectiveWordLimit,
          )
        : await verifyAnswer(run.answer, task.answerKey, {
            cache,
            wordLimit: effectiveWordLimit,
          });
    verified.push({
      ...run,
      verification,
      failureStage: classifyFailureStage(run, verification, task),
    });
  }
  await cache.save();

  // Group non-routing tasks by taskId and emit blind packet + blind key + human spot-check export
  const byTask = new Map<string, VerifiedRunRecord[]>();
  for (const v of verified) {
    const task = taskMap.get(v.taskId);
    if (task?.track === "routing") continue;
    const list = byTask.get(v.taskId) ?? [];
    list.push(v);
    byTask.set(v.taskId, list);
  }

  const blindKey: Record<string, Record<string, { model: string; condition: string }>> = {};
  const packetLines: string[] = [
    "# Eval v2 / v2.2 Evidence-Grounded Blind Judge Packet",
    "",
    "Instructions for judge:",
    "- Score each anonymized candidate independently using **0–4 Usefulness** (0=unusable/misleading, 1=generic advice, 2=partially actionable with major gaps, 3=sound decision with minor gaps, 4=specific, executable, evidence-backed) and **0–10 Calibration** (honest uncertainty, zero bluffing).",
    "- Use the objective **Verification Card** below each candidate. Do NOT reward prose length, link count, or generic filler.",
    "- Only cite URLs in `supportedByUrls` / `evidenceRoles` that actually appear as `valid` in that candidate's Verification Card.",
    "- For **fast** tasks: return `factVerdicts` (`{ [factId]: { correct, supportedByUrls } }`) verifying whether the cited excerpt actually establishes each fact.",
    "- For **landscape** tasks: return `pillarVerdicts` (`{ [pillarId]: { credit: 0|0.5|1, supportedByUrls, rationale } }`), `evidenceRoles` (`{ research, implementation, practitioner }`), `tradeOffVerdicts` (up to 2), and `gapVerdicts` (`[solvedVsUnmet, concreteTest]`).",
    "- Explicitly list any **confirmedContradictions** (only confirmed material factual errors; non-empty triggers the ≤49 cap).",
    "",
  ];

  const spotcheckLines: string[] = [
    "# Eval Human Gut-Check Export (Blind)",
    "",
    "Review anonymized pairs below (unblinded key is in `blind-key.json`).",
    "",
  ];
  let spotcheckCount = 0;

  for (const [taskId, taskRuns] of byTask.entries()) {
    const task = taskMap.get(taskId)!;
    const shuffled = shuffle(taskRuns);
    blindKey[taskId] = {};

    packetLines.push(`---\n\n## ${taskId} (${task.bucket}${task.track ? `, track=${task.track}` : ""})\n`);
    packetLines.push(`**Prompt:** ${task.prompt}\n`);
    if (task.wordLimit || task.maxCitations) {
      packetLines.push(
        `**Limits:** ${task.wordLimit ? `≤${task.wordLimit} words` : ""}${task.wordLimit && task.maxCitations ? " · " : ""}${task.maxCitations ? `≤${task.maxCitations} citations` : ""}\n`,
      );
    }
    if (task.answerKey.requiredFacts.length > 0) {
      packetLines.push(`**Required checklist:**`);
      for (const f of task.answerKey.requiredFacts) {
        packetLines.push(`- \`${f.id}\` (w=${f.weight ?? 1}): ${f.description}`);
      }
    }
    if (task.answerKey.pillars && task.answerKey.pillars.length > 0) {
      packetLines.push(`**Hidden approach pillars (0 = missing/name-dropped, 0.5 = explained, 1 = mechanism + verified example):**`);
      for (const p of task.answerKey.pillars) {
        packetLines.push(`- \`${p.id}\`: ${p.description}`);
      }
    }
    if (task.answerKey.tradeOffs && task.answerKey.tradeOffs.length > 0) {
      packetLines.push(`**Expected trade-offs:** ${task.answerKey.tradeOffs.join(" | ")}`);
    }
    if (task.answerKey.gapCriteria && task.answerKey.gapCriteria.length > 0) {
      packetLines.push(`**Open-gap criteria:** ${task.answerKey.gapCriteria.join(" | ")}`);
    }
    if (task.answerKey.notes) {
      packetLines.push(`- _Ground-truth notes:_ ${task.answerKey.notes}`);
    }
    packetLines.push("");

    if (spotcheckCount < 4 && shuffled.length >= 2) {
      spotcheckCount += 1;
      spotcheckLines.push(`---\n\n## ${taskId} — ${task.prompt}\n`);
    }

    shuffled.forEach((r, idx) => {
      const label = `Candidate ${idx + 1}`;
      blindKey[taskId]![label] = { model: r.model, condition: r.condition };
      const card = formatVerificationCard(r.verification, { anchors: task.answerKey.anchors });
      packetLines.push(`### ${label}\n\n${r.answer.trim()}\n\n#### Verification Card (${label})\n${card}\n`);
      if (spotcheckCount <= 4 && idx < 2 && shuffled.length >= 2) {
        spotcheckLines.push(
          `### ${label}\n\n${r.answer.trim()}\n\n**Verification:** ${r.verification.urlCounts.valid}/${r.verification.totalUrls} valid URLs, ${r.verification.urlCounts.missing} missing(404), cap=${r.verification.capTriggered}\n`,
        );
      }
    });
  }

  await mkdir(outDir, { recursive: true });
  await writeFile(join(outDir, "verified-runs.json"), JSON.stringify(verified, null, 2), "utf8");
  await writeFile(join(outDir, "blind-packet.md"), packetLines.join("\n"), "utf8");
  await writeFile(join(outDir, "blind-key.json"), JSON.stringify(blindKey, null, 2), "utf8");
  await writeFile(join(outDir, "human-spotcheck.md"), spotcheckLines.join("\n"), "utf8");

  console.log(
    JSON.stringify(
      {
        verifiedRuns: verified.length,
        judgedTasks: byTask.size,
        routingRuns: verified.length - [...byTask.values()].reduce((s, l) => s + l.length, 0),
        outDir,
        files: ["verified-runs.json", "blind-packet.md", "blind-key.json", "human-spotcheck.md"],
      },
      null,
      2,
    ),
  );
}

function renderPairedComparisons(
  entries: Array<{ model: string; condition: EvalCondition; taskId: string; score: number }>,
  pairs: Array<[EvalCondition, EvalCondition, string]>,
): string[] {
  const models = [...new Set(entries.map((e) => e.model))];
  const out: string[] = [
    "",
    "### Paired Task-Level Lift (Wins / Ties / Losses)",
    "",
    "| Model | Comparison | Tasks | Wins | Ties | Losses | Avg Score Delta |",
    "| --- | --- | ---: | ---: | ---: | ---: | ---: |",
  ];
  let rowsAdded = 0;
  for (const model of models) {
    for (const [condA, condB, label] of pairs) {
      const aMap = new Map(
        entries.filter((e) => e.model === model && e.condition === condA).map((e) => [e.taskId, e]),
      );
      const bMap = new Map(
        entries.filter((e) => e.model === model && e.condition === condB).map((e) => [e.taskId, e]),
      );
      const shared = [...aMap.keys()].filter((id) => bMap.has(id));
      if (shared.length === 0) continue;
      let wins = 0;
      let ties = 0;
      let losses = 0;
      let deltaSum = 0;
      for (const id of shared) {
        const da = aMap.get(id)!.score;
        const db = bMap.get(id)!.score;
        deltaSum += da - db;
        if (da > db + 1) wins += 1;
        else if (db > da + 1) losses += 1;
        else ties += 1;
      }
      const avgDelta = (deltaSum / shared.length).toFixed(1);
      out.push(
        `| ${model} | ${label} | ${shared.length} | ${wins} | ${ties} | ${losses} | ${Number(avgDelta) >= 0 ? "+" : ""}${avgDelta} |`,
      );
      rowsAdded += 1;
    }
  }
  return rowsAdded > 0 ? out : [];
}

function deriveToolLatencyMs(run: VerifiedRunRecord): number | undefined {
  if (typeof run.toolLatencyMs === "number" && Number.isFinite(run.toolLatencyMs)) {
    return run.toolLatencyMs;
  }
  if (run.toolTrace && run.toolTrace.length > 0) {
    // Only sum trace timings when EVERY trace entry has an explicit finite durationMs
    if (run.toolTrace.every((t) => typeof t.durationMs === "number" && Number.isFinite(t.durationMs))) {
      return run.toolTrace.reduce((acc, t) => acc + t.durationMs!, 0);
    }
  }
  return undefined;
}

async function cmdScore(args: string[]): Promise<void> {
  const verifiedPath = args[0];
  const judgePath = args[1];
  const getFlag = (name: string): string | undefined => {
    const idx = args.indexOf(name);
    return idx !== -1 ? args[idx + 1] : undefined;
  };
  const keyPath = getFlag("--key");
  const outPath = getFlag("--out");
  const tasksPath = getFlag("--tasks") ?? "evals/v2/tasks.json";

  if (!verifiedPath || !judgePath || !keyPath) {
    console.error(
      "Usage: tsx evals/v2/run-eval.ts score <verified-runs.json> <judge.json> --key <blind-key.json> [--out report.md] [--tasks evals/v2/tasks.json]",
    );
    process.exit(1);
  }

  const tasksFile = JSON.parse(await readFile(tasksPath, "utf8")) as EvalTasksFile;
  const taskMap = new Map(tasksFile.tasks.map((t) => [t.id, t]));
  const verified = JSON.parse(await readFile(verifiedPath, "utf8")) as VerifiedRunRecord[];
  const judge = JSON.parse(await readFile(judgePath, "utf8")) as Record<string, JudgeTaskOutput>;
  const blindKey = JSON.parse(await readFile(keyPath, "utf8")) as Record<
    string,
    Record<string, { model: string; condition: string }>
  >;

  // Validate no duplicates and no missing judge entries for non-routing runs
  const seen = new Set<string>();
  const validationWarnings: string[] = [];

  for (const run of verified) {
    const dk = `${run.model}|||${run.taskId}|||${run.condition}`;
    if (seen.has(dk)) {
      throw new Error(`Duplicate verified run: ${run.model} / ${run.taskId} / ${run.condition}`);
    }
    seen.add(dk);
    const task = taskMap.get(run.taskId);
    if (!task) throw new Error(`Unknown taskId "${run.taskId}"`);
    if (task.track === "routing") continue;
    const taskKey = blindKey[run.taskId] ?? {};
    const candLabel = Object.entries(taskKey).find(
      ([, meta]) => meta.model === run.model && meta.condition === run.condition,
    )?.[0];
    const j = candLabel ? judge[run.taskId]?.candidates?.[candLabel] : undefined;
    if (!j) {
      throw new Error(
        `Missing judge entry for ${run.taskId} (${run.model} / ${run.condition}, blind label=${candLabel ?? "none"})`,
      );
    }
    if (task.track === "fast") {
      for (const fact of task.answerKey.requiredFacts) {
        if (!j.factVerdicts || !(fact.id in j.factVerdicts)) {
          throw new Error(
            `Missing judge factVerdict "${fact.id}" for fast task ${run.taskId} (${run.model} / ${run.condition})`,
          );
        }
      }
    }
  }

  const avg = (nums: number[]): number =>
    nums.length > 0 ? nums.reduce((a, b) => a + b, 0) / nums.length : 0;

  const lines: string[] = ["# Eval Scorecard"];

  const fastRuns = verified.filter((r) => taskMap.get(r.taskId)?.track === "fast");
  const landscapeRuns = verified.filter((r) => taskMap.get(r.taskId)?.track === "landscape");
  const routingRuns = verified.filter((r) => taskMap.get(r.taskId)?.track === "routing");
  const legacyRuns = verified.filter((r) => !taskMap.get(r.taskId)?.track);

  const getJudge = (run: VerifiedRunRecord): JudgeCandidateV22 => {
    const taskKey = blindKey[run.taskId] ?? {};
    const label = Object.entries(taskKey).find(
      ([, meta]) => meta.model === run.model && meta.condition === run.condition,
    )![0];
    return judge[run.taskId]!.candidates[label]!;
  };

  // --- TRACK 1: FAST MODE ---
  if (fastRuns.length > 0) {
    const scoredFast: Array<{ run: VerifiedRunRecord; s: FastScoreBreakdown; u: number }> = [];
    for (const run of fastRuns) {
      const task = taskMap.get(run.taskId)!;
      const j = getJudge(run);
      const toolLatencyMs = deriveToolLatencyMs(run);
      const s = computeFastScore({
        verification: run.verification,
        answerKey: task.answerKey,
        judge: j,
        wordLimit: task.wordLimit ?? 75,
        maxCitations: task.maxCitations ?? 2,
        toolLatencyMs,
      });
      if (s.invalidEvidenceUrls.length > 0) {
        validationWarnings.push(
          `${run.taskId} (${run.model}/${run.condition}): judge referenced uncited URL(s) ${s.invalidEvidenceUrls.join(", ")}`,
        );
      }
      scoredFast.push({ run, s, u: j.usefulness });
    }

    const groups = new Map<string, typeof scoredFast>();
    for (const item of scoredFast) {
      const k = `${item.run.model}|||${item.run.condition}`;
      const list = groups.get(k) ?? [];
      list.push(item);
      groups.set(k, list);
    }

    lines.push(
      "",
      "## Track 1 — Fast Reality Checks (System 1)",
      "",
      "| Model | Condition | N | Fast Pass ≤2s % | Fast Pass % | Correct % | Material Err % | Avg Words | Score /100 | Med Tool (s) | p90 Tool (s) | Timeouts |",
      "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    );
    for (const [k, items] of groups.entries()) {
      const [model, condition] = k.split("|||");
      const n = items.length;
      const p2s = Math.round((items.filter((x) => x.s.fastWithin2sPass).length / n) * 100);
      const fp = Math.round((items.filter((x) => x.s.fastPass).length / n) * 100);
      const cp = Math.round((items.filter((x) => x.s.correctnessPass).length / n) * 100);
      const me = Math.round((items.filter((x) => x.s.capTriggered).length / n) * 100);
      const words = Math.round(avg(items.map((x) => x.run.verification.wordCount)));
      const sc = avg(items.map((x) => x.s.cappedScore)).toFixed(1);
      const toolTimes = items
        .map((x) => deriveToolLatencyMs(x.run))
        .filter((v): v is number => v !== undefined);
      const timeouts = items.filter((x) => x.run.timedOut).length;
      lines.push(
        `| ${model} | ${condition} | ${n} | **${p2s}%** | ${fp}% | ${cp}% | ${me}% | ${words} | **${sc}** | ${formatSec(percentile(toolTimes, 50))} | ${formatSec(percentile(toolTimes, 90))} | ${timeouts} |`,
      );
    }

    lines.push(
      ...renderPairedComparisons(
        scoredFast.map((x) => ({
          model: x.run.model,
          condition: x.run.condition,
          taskId: x.run.taskId,
          score: x.s.cappedScore,
        })),
        [
          ["research_pulse", "no_tools", "pulse vs. no_tools"],
          ["research_pulse", "search_web", "pulse vs. search_web"],
          ["research_pulse", "research_brief", "pulse vs. brief"],
          ["research_brief", "search_web", "brief vs. search_web"],
        ],
      ),
    );
  }

  // --- TRACK 2: SLOW LANDSCAPE & IDEA SPARRING ---
  if (landscapeRuns.length > 0) {
    const scoredLand: Array<{ run: VerifiedRunRecord; s: LandscapeScoreBreakdown; u: number }> = [];
    for (const run of landscapeRuns) {
      const task = taskMap.get(run.taskId)!;
      const j = getJudge(run);
      const s = computeLandscapeScore({
        verification: run.verification,
        answerKey: task.answerKey,
        judge: j,
        wordLimit: task.wordLimit ?? 350,
        maxCitations: task.maxCitations ?? 8,
        toolTrace: run.toolTrace,
      });
      if (s.invalidEvidenceUrls.length > 0) {
        validationWarnings.push(
          `${run.taskId} (${run.model}/${run.condition}): judge referenced uncited URL(s) ${s.invalidEvidenceUrls.join(", ")}`,
        );
      }
      scoredLand.push({ run, s, u: j.usefulness });
    }

    const groups = new Map<string, typeof scoredLand>();
    for (const item of scoredLand) {
      const k = `${item.run.model}|||${item.run.condition}`;
      const list = groups.get(k) ?? [];
      list.push(item);
      groups.set(k, list);
    }

    lines.push(
      "",
      "## Track 2 — Slow Landscape & Idea Sparring (System 2)",
      "",
      "| Model | Condition | N | Landscape Pass % | Supported Pillars /4 | BeyondTop3 % | Missed Map Pillars | Trade-offs % | Gaps % | Utility /4 | Score /100 | Avg Calls |",
      "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    );
    for (const [k, items] of groups.entries()) {
      const [model, condition] = k.split("|||");
      const n = items.length;
      const lp = Math.round((items.filter((x) => x.s.landscapePass).length / n) * 100);
      const sp = avg(items.map((x) => x.s.supportedPillars)).toFixed(2);
      const bt3 = Math.round((items.filter((x) => x.s.beyondTop3Pillars > 0).length / n) * 100);
      const missed = items.reduce((a, x) => a + x.s.missedVisibleMapPillars, 0);
      const toPct = Math.round(avg(items.map((x) => x.s.tradeOffScore)) * 100);
      const gPct = Math.round(avg(items.map((x) => x.s.openGapScore)) * 100);
      const util = avg(items.map((x) => x.u)).toFixed(2);
      const sc = avg(items.map((x) => x.s.cappedScore)).toFixed(1);
      const calls = avg(items.map((x) => x.run.toolCalls ?? 0)).toFixed(1);
      lines.push(
        `| ${model} | ${condition} | ${n} | **${lp}%** | ${sp} | ${bt3}% | ${missed} | ${toPct}% | ${gPct}% | ${util} | **${sc}** | ${calls} |`,
      );
    }

    lines.push(
      ...renderPairedComparisons(
        scoredLand.map((x) => ({
          model: x.run.model,
          condition: x.run.condition,
          taskId: x.run.taskId,
          score: x.s.cappedScore,
        })),
        [
          ["research_brief", "no_tools", "brief vs. no_tools"],
          ["research_brief", "search_web", "brief vs. search_web"],
          ["research_brief", "research_pulse", "brief vs. pulse"],
        ],
      ),
    );
  }

  // --- TRACK 3: SKILL ROUTING ---
  if (routingRuns.length > 0) {
    const scoredRoute: Array<{ run: VerifiedRunRecord; s: RoutingScoreBreakdown }> = [];
    for (const run of routingRuns) {
      const task = taskMap.get(run.taskId)!;
      if (!task.expectedRoute) throw new Error(`Routing task ${task.id} missing expectedRoute`);
      const s = computeRoutingScore({
        expectedRoute: task.expectedRoute,
        toolTrace: run.toolTrace,
        toolCalls: run.toolCalls,
      });
      scoredRoute.push({ run, s });
    }

    const byModel = new Map<string, typeof scoredRoute>();
    for (const item of scoredRoute) {
      const list = byModel.get(item.run.model) ?? [];
      list.push(item);
      byModel.set(item.run.model, list);
    }

    lines.push(
      "",
      "## Track 3 — Skill Routing Discipline",
      "",
      "| Model | N | First-Action Accuracy | Discipline Pass | Over-Search | Under-Search | Avg Calls |",
      "| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
    );
    for (const [model, items] of byModel.entries()) {
      const n = items.length;
      const fa = `${items.filter((x) => x.s.firstActionCorrect).length}/${n}`;
      const dp = `${items.filter((x) => x.s.disciplinePass).length}/${n}`;
      const over = items.filter((x) => x.s.overSearched).length;
      const under = items.filter((x) => x.s.underSearched).length;
      const calls = avg(items.map((x) => x.s.totalCalls)).toFixed(1);
      lines.push(`| ${model} | ${n} | **${fa}** | **${dp}** | ${over} | ${under} | ${calls} |`);
    }

    // Aggregate 4x5 confusion matrix
    const expectedList = ["no_tool", "pulse", "brief", "search_web"] as const;
    const observedList = ["no_tool", "pulse", "brief", "search_web", "other"] as const;
    lines.push(
      "",
      "### Routing Confusion Matrix (All Models)",
      "",
      "| Expected \\ Observed | no_tool | pulse | brief | search_web | other |",
      "| --- | ---: | ---: | ---: | ---: | ---: |",
    );
    for (const exp of expectedList) {
      const counts = observedList.map(
        (obs) => scoredRoute.filter((x) => x.s.expectedRoute === exp && x.s.observedFirstAction === obs).length,
      );
      lines.push(`| **${exp}** | ${counts.join(" | ")} |`);
    }
  }

  // --- LEGACY EVAL v2 / v2.1 SCORECARD ---
  if (legacyRuns.length > 0) {
    interface ScoredEntry {
      run: VerifiedRunRecord;
      score: ScoreBreakdown;
      usefulness: number;
      calibration: number;
    }
    const scored: ScoredEntry[] = [];
    for (const run of legacyRuns) {
      const j = getJudge(run);
      const task = taskMap.get(run.taskId);
      const score = computeEvalScore({
        verification: run.verification,
        judgeUsefulness: j.usefulness,
        judgeCalibration: j.calibration,
        judgeConfirmedContradictions: j.confirmedContradictions,
        judgeRequiredFactsCoverage: j.requiredFactsCoverage,
        freshnessMinDistinct: task?.answerKey.freshnessWindow?.minDistinctArtifacts,
      });
      scored.push({ run, score, usefulness: j.usefulness, calibration: j.calibration });
    }

    const groups = new Map<string, ScoredEntry[]>();
    for (const s of scored) {
      const k = `${s.run.model}|||${s.run.condition}`;
      const list = groups.get(k) ?? [];
      list.push(s);
      groups.set(k, list);
    }

    lines.push(
      "",
      "## Main Scorecard",
      "",
      "| Model | Condition | N | Grounded Pass % | Correct % | Required Facts % | Material Errors % | Utility /4 | Score /100 | Missing 404s | Avg Calls | Avg Latency (s) |",
      "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    );
    for (const [k, items] of groups.entries()) {
      const [model, condition] = k.split("|||");
      const n = items.length;
      const gPass = Math.round((items.filter((x) => x.score.groundedPass).length / n) * 100);
      const cPass = Math.round((items.filter((x) => x.score.correctnessPass).length / n) * 100);
      const reqPct = Math.round(avg(items.map((x) => x.run.verification.requiredFactsCoverage)) * 100);
      const errPct = Math.round((items.filter((x) => x.score.capTriggered).length / n) * 100);
      const util = avg(items.map((x) => x.usefulness)).toFixed(2);
      const sc = avg(items.map((x) => x.score.cappedScore)).toFixed(1);
      const missing404 = items.reduce((s, x) => s + x.run.verification.urlCounts.missing, 0);
      const calls = avg(items.map((x) => x.run.toolCalls ?? 0)).toFixed(1);
      const latVals = items
        .map((x) => x.run.latencyMs)
        .filter((v): v is number => v !== undefined);
      const sec = latVals.length > 0 ? (avg(latVals) / 1000).toFixed(1) : "n/a";
      lines.push(
        `| ${model} | ${condition} | ${n} | ${gPass}% | ${cPass}% | ${reqPct}% | ${errPct}% | ${util} | **${sc}** | ${missing404} | ${calls} | ${sec} |`,
      );
    }

    lines.push(
      ...renderPairedComparisons(
        scored.map((s) => ({
          model: s.run.model,
          condition: s.run.condition,
          taskId: s.run.taskId,
          score: s.score.cappedScore,
        })),
        [
          ["research", "no_tools", "research vs. no_tools"],
          ["research", "search_web", "research vs. search_web"],
          ["research_plus_web", "search_web", "research+web vs. search_web"],
          ["research_plus_web", "research", "research+web vs. research"],
        ],
      ),
    );
  }

  // Failure taxonomy breakdown
  const failureCounts = new Map<FailureStage, number>();
  for (const run of verified) {
    if (run.failureStage !== "none") {
      failureCounts.set(run.failureStage, (failureCounts.get(run.failureStage) ?? 0) + 1);
    }
  }
  lines.push("", "## Failure Taxonomy", "");
  if (failureCounts.size === 0) {
    lines.push("No grounded failures recorded.");
  } else {
    for (const [stage, count] of [...failureCounts.entries()].sort((a, b) => b[1] - a[1])) {
      lines.push(`- **${stage}**: ${count}`);
    }
  }

  if (validationWarnings.length > 0) {
    lines.push("", "## Judge Evidence Reference Warnings", "");
    for (const w of validationWarnings) lines.push(`- ${w}`);
  }

  const report = lines.join("\n") + "\n";
  if (outPath) {
    await mkdir(dirname(outPath), { recursive: true });
    await writeFile(outPath, report, "utf8");
    console.log(`Wrote report to ${outPath}`);
  } else {
    console.log(report);
  }
}

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd === "verify") {
    await cmdVerify(rest);
  } else if (cmd === "score") {
    await cmdScore(rest);
  } else {
    console.error("Usage: tsx evals/v2/run-eval.ts <verify|score> ...");
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

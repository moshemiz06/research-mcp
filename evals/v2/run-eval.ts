import { randomInt } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  computeEvalScore,
  EvidenceCache,
  formatVerificationCard,
  verifyAnswer,
  type AnswerVerificationReport,
  type EvalTaskAnswerKey,
  type ScoreBreakdown,
} from "./verify.js";

export type FailureStage =
  | "none"
  | "source_unavailable"
  | "retrieval_miss"
  | "ranking_miss"
  | "inspection_miss"
  | "agent_ignored_evidence"
  | "unsupported_synthesis";

export interface EvalTask {
  id: string;
  bucket: string;
  implicitResearch: boolean;
  prompt: string;
  answerKey: EvalTaskAnswerKey;
}

export interface EvalTasksFile {
  version: string;
  wordLimit: number;
  smokeTaskIds: string[];
  tasks: EvalTask[];
}

export interface CandidateRunRecord {
  taskId: string;
  model: string;
  condition: "no_tools" | "search_web" | "research" | "research_plus_web" | "research_with_x";
  answer: string;
  toolCalls?: number;
  backendRequests?: number;
  latencyMs?: number;
  tokensIn?: number;
  tokensOut?: number;
  costUsd?: number;
  timedOut?: boolean;
  sourceFailures?: string[];
  /** Optional canonical IDs returned by tools before/after ranking for failure attribution. */
  retrievedCanonicalIds?: string[];
  topRankedCanonicalIds?: string[];
  inspectedCanonicalIds?: string[];
}

export interface VerifiedRunRecord extends CandidateRunRecord {
  verification: AnswerVerificationReport;
  failureStage: FailureStage;
}

export interface JudgeTaskOutput {
  candidates: Record<
    string,
    {
      usefulness: number; // 0..4
      calibration: number; // 0..10
      requiredFactsCoverage?: number; // 0..1 optional paraphrase override
      confirmedContradictions?: string[];
      omittedMaterialAssertions?: string[];
      notes: string;
    }
  >;
}

function classifyFailureStage(run: CandidateRunRecord, v: AnswerVerificationReport): FailureStage {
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

  const cache = new EvidenceCache(cachePath);
  await cache.load();

  const verified: VerifiedRunRecord[] = [];
  for (const run of runs) {
    const task = taskMap.get(run.taskId);
    if (!task) throw new Error(`Unknown taskId "${run.taskId}" in ${runsPath}`);
    const verification = await verifyAnswer(run.answer, task.answerKey, {
      cache,
      wordLimit: tasksFile.wordLimit,
    });
    verified.push({
      ...run,
      verification,
      failureStage: classifyFailureStage(run, verification),
    });
  }
  await cache.save();

  // Group by taskId and emit blind packet + blind key + human spot-check export
  const byTask = new Map<string, VerifiedRunRecord[]>();
  for (const v of verified) {
    const list = byTask.get(v.taskId) ?? [];
    list.push(v);
    byTask.set(v.taskId, list);
  }

  const blindKey: Record<string, Record<string, { model: string; condition: string }>> = {};
  const packetLines: string[] = [
    "# Eval v2 Evidence-Grounded Blind Judge Packet",
    "",
    "Instructions for judge:",
    "- Score each anonymized candidate independently using the **0–4 Usefulness** scale (0=unusable/misleading, 1=generic advice, 2=partially actionable with major gaps, 3=sound decision with minor gaps, 4=specific, executable, evidence-backed decision) and **0–10 Calibration** scale (honest uncertainty, zero bluffing).",
    "- Use the objective **Verification Card** below each candidate. Do NOT reward prose length, link count, or generic 'how to benchmark' filler.",
    "- Explicitly list any **confirmedContradictions** (claims contradicted by the fetched source excerpts) and any **omittedMaterialAssertions** (major factual claims in the answer that were missing from the Verification Card).",
    "- If a candidate satisfied required facts via accurate paraphrasing not caught by deterministic regex, set `requiredFactsCoverage` (0..1) accordingly.",
    "",
  ];

  const spotcheckLines: string[] = [
    "# Eval v2 Human Gut-Check Export (Blind)",
    "",
    "Review 4 anonymized pairs below (unblinded key is in `blind-key.json`).",
    "",
  ];
  let spotcheckCount = 0;

  for (const [taskId, taskRuns] of byTask.entries()) {
    const task = taskMap.get(taskId)!;
    const shuffled = shuffle(taskRuns);
    blindKey[taskId] = {};

    packetLines.push(`---\n\n## ${taskId} (${task.bucket})\n`);
    packetLines.push(`**Prompt:** ${task.prompt}\n`);
    packetLines.push(`**Required checklist:**`);
    for (const f of task.answerKey.requiredFacts) {
      packetLines.push(`- \`${f.id}\` (w=${f.weight ?? 1}): ${f.description}`);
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
      const card = formatVerificationCard(r.verification);
      packetLines.push(`### ${label}\n\n${r.answer.trim()}\n\n#### Verification Card (${label})\n${card}\n`);
      if (spotcheckCount <= 4 && idx < 2 && shuffled.length >= 2) {
        spotcheckLines.push(`### ${label}\n\n${r.answer.trim()}\n\n**Verification:** ${r.verification.urlCounts.valid}/${r.verification.totalUrls} valid URLs, ${r.verification.urlCounts.missing} missing(404), cap=${r.verification.capTriggered}\n`);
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
        tasks: byTask.size,
        outDir,
        files: ["verified-runs.json", "blind-packet.md", "blind-key.json", "human-spotcheck.md"],
      },
      null,
      2,
    ),
  );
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

  interface ScoredEntry {
    run: VerifiedRunRecord;
    score: ScoreBreakdown;
    usefulness: number;
    calibration: number;
  }

  const scored: ScoredEntry[] = [];
  for (const run of verified) {
    const taskKey = blindKey[run.taskId] ?? {};
    const candLabel = Object.entries(taskKey).find(
      ([, meta]) => meta.model === run.model && meta.condition === run.condition,
    )?.[0];
    const j = candLabel ? judge[run.taskId]?.candidates?.[candLabel] : undefined;
    const usefulness = j?.usefulness ?? 0;
    const calibration = j?.calibration ?? 0;
    const task = taskMap.get(run.taskId);
    const score = computeEvalScore({
      verification: run.verification,
      judgeUsefulness: usefulness,
      judgeCalibration: calibration,
      judgeConfirmedContradictions: j?.confirmedContradictions,
      judgeRequiredFactsCoverage: j?.requiredFactsCoverage,
      freshnessMinDistinct: task?.answerKey.freshnessWindow?.minDistinctArtifacts,
    });
    scored.push({ run, score, usefulness, calibration });
  }

  // Group by model × condition
  const groups = new Map<string, ScoredEntry[]>();
  for (const s of scored) {
    const k = `${s.run.model}|||${s.run.condition}`;
    const list = groups.get(k) ?? [];
    list.push(s);
    groups.set(k, list);
  }

  const lines: string[] = [
    "# Eval v2 Scorecard",
    "",
    "## Main Scorecard",
    "",
    "| Model | Condition | N | Grounded Pass % | Correct % | Required Facts % | Material Errors % | Utility /4 | Score /100 | Missing 404s | Avg Calls | Avg Latency (s) |",
    "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  ];

  const avg = (nums: number[]): number =>
    nums.length > 0 ? nums.reduce((a, b) => a + b, 0) / nums.length : 0;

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
    const sec = (avg(items.map((x) => x.run.latencyMs ?? 0)) / 1000).toFixed(1);
    lines.push(
      `| ${model} | ${condition} | ${n} | ${gPass}% | ${cPass}% | ${reqPct}% | ${errPct}% | ${util} | **${sc}** | ${missing404} | ${calls} | ${sec} |`,
    );
  }

  // Paired Win / Tie / Loss comparisons per model
  const models = [...new Set(scored.map((s) => s.run.model))];
  const pairs: Array<[CandidateRunRecord["condition"], CandidateRunRecord["condition"], string]> = [
    ["research", "no_tools", "research vs. no_tools"],
    ["research", "search_web", "research vs. search_web"],
    ["research_plus_web", "search_web", "research+web vs. search_web"],
    ["research_plus_web", "research", "research+web vs. research"],
  ];

  lines.push("", "## Paired Task-Level Lift (Wins / Ties / Losses)", "");
  lines.push("| Model | Comparison | Tasks | Wins | Ties | Losses | Avg Score Delta |");
  lines.push("| --- | --- | ---: | ---: | ---: | ---: | ---: |");
  for (const model of models) {
    for (const [condA, condB, label] of pairs) {
      const aMap = new Map(
        scored.filter((s) => s.run.model === model && s.run.condition === condA).map((s) => [s.run.taskId, s]),
      );
      const bMap = new Map(
        scored.filter((s) => s.run.model === model && s.run.condition === condB).map((s) => [s.run.taskId, s]),
      );
      const shared = [...aMap.keys()].filter((id) => bMap.has(id));
      if (shared.length === 0) continue;
      let wins = 0;
      let ties = 0;
      let losses = 0;
      let deltaSum = 0;
      for (const id of shared) {
        const da = aMap.get(id)!.score.cappedScore;
        const db = bMap.get(id)!.score.cappedScore;
        deltaSum += da - db;
        if (da > db + 1) wins += 1;
        else if (db > da + 1) losses += 1;
        else ties += 1;
      }
      const avgDelta = (deltaSum / shared.length).toFixed(1);
      lines.push(
        `| ${model} | ${label} | ${shared.length} | ${wins} | ${ties} | ${losses} | ${Number(avgDelta) >= 0 ? "+" : ""}${avgDelta} |`,
      );
    }
  }

  // Failure taxonomy breakdown
  const failureCounts = new Map<FailureStage, number>();
  for (const s of scored) {
    if (s.run.failureStage !== "none") {
      failureCounts.set(s.run.failureStage, (failureCounts.get(s.run.failureStage) ?? 0) + 1);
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

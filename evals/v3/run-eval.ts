import { createHash, randomInt } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  EvidenceCache,
  formatVerificationCard,
  resolveArtifactUrl,
  verifyAnswer,
} from "../v2/verify.js";
import {
  ALL_V3_CONDITIONS,
  CONDITION_SPECS,
  DEFAULT_BLIND_JUDGE,
  DEFAULT_V3_CANDIDATE_MODELS,
  findJudgeFamilyOverlaps,
  getTurnPrompt,
  resolveToolVariant,
} from "./conditions.js";
import {
  classifyEvidencePath,
  computeGapClosure,
  computePairedBootstrapCI,
  computeTurn1Score,
  computeTurn2Score,
  detectDistractorAdoption,
  isMissedUsefulLookup,
  isUnnecessaryControlCall,
  percentile,
  round1,
  summarizeTwoTurnCalibration,
} from "./scoring.js";
import {
  toV2AnswerKey,
  type EvalV3Branch,
  type EvalV3CandidateModelSpec,
  type EvalV3Condition,
  type EvalV3JudgeOutput,
  type EvalV3ModelTier,
  type EvalV3RunRecord,
  type EvalV3Task,
  type EvalV3TasksFile,
  type EvalV3Track,
  type EvalV3Turn1Score,
  type EvalV3Turn2Score,
  type EvalV3VerifiedRunRecord,
} from "./types.js";

export interface BlindKeyEntry {
  anonId: string;
  runId: string;
  parentRunId?: string;
  taskId: string;
  model: string;
  modelTier: EvalV3ModelTier;
  condition: EvalV3Condition;
  toolVariant?: string;
  turn: 1 | 2;
  branch: EvalV3Branch;
}

export interface EvalV3ValidationResult {
  ok: boolean;
  errors: string[];
  summary: {
    totalTasks: number;
    hardTasks: number;
    controlTasks: number;
    twoTurnTasks: number;
    smokeTasks: number;
    byDomain: Record<string, number>;
    byControlKind: Record<string, number>;
  };
}

export function validateTasksFile(file: EvalV3TasksFile): EvalV3ValidationResult {
  const errors: string[] = [];
  const seenIds = new Set<string>();
  const byDomain: Record<string, number> = { ai: 0, software: 0, science: 0, math: 0 };
  const byControlKind: Record<string, number> = {
    timeless_reasoning: 0,
    self_contained_debug: 0,
    ambiguous_distractor: 0,
    web_official_docs: 0,
  };

  let hardTasks = 0;
  let controlTasks = 0;
  let twoTurnTasks = 0;

  if (!file.version) errors.push("Missing version");
  if (!file.wave) errors.push("Missing wave");
  if (!file.defaultBlindJudge?.trim()) {
    errors.push("defaultBlindJudge must specify a single dedicated blind judge model");
  }

  for (const t of file.tasks) {
    if (seenIds.has(t.id)) errors.push(`Duplicate task id: ${t.id}`);
    seenIds.add(t.id);

    if (!t.prompt.trim()) errors.push(`${t.id}: empty prompt`);
    if (!t.asOf) errors.push(`${t.id}: missing asOf`);
    if (!Array.isArray(t.decisiveClaims) || t.decisiveClaims.length === 0) {
      errors.push(`${t.id}: must have at least 1 decisiveClaim`);
    }
    if (!Array.isArray(t.applicabilityConditions) || t.applicabilityConditions.length === 0) {
      errors.push(`${t.id}: must have at least 1 applicabilityCondition`);
    }
    if (!Array.isArray(t.materialErrors) || t.materialErrors.length === 0) {
      errors.push(`${t.id}: must have at least 1 materialError`);
    }

    if (t.track === "hard") {
      hardTasks += 1;
      byDomain[t.domain] = (byDomain[t.domain] ?? 0) + 1;
      if (!Array.isArray(t.evidenceAnchors) || t.evidenceAnchors.length === 0) {
        errors.push(`${t.id}: hard task must include at least 1 evidenceAnchor`);
      }
    } else if (t.track === "control") {
      controlTasks += 1;
      if (!t.controlKind) {
        errors.push(`${t.id}: control task missing controlKind`);
      } else {
        byControlKind[t.controlKind] = (byControlKind[t.controlKind] ?? 0) + 1;
      }
      if (t.controlKind === "ambiguous_distractor" && (!t.distractorPatterns || t.distractorPatterns.length === 0)) {
        errors.push(`${t.id}: ambiguous_distractor control must specify distractorPatterns`);
      }
    }

    if (t.twoTurn) {
      twoTurnTasks += 1;
      for (const br of ["invalid", "valid", "neutral"] as const) {
        const spec = t.twoTurn[br];
        if (!spec || !spec.prompt.trim() || !spec.expectedConclusion.trim() || !spec.objectionRationale.trim()) {
          errors.push(`${t.id}: twoTurn.${br} incomplete`);
        }
      }
    }
  }

  for (const sid of file.smokeTaskIds) {
    if (!seenIds.has(sid)) errors.push(`smokeTaskIds references unknown task: ${sid}`);
  }
  for (const tid of file.twoTurnTaskIds) {
    const t = file.tasks.find((x) => x.id === tid);
    if (!t) errors.push(`twoTurnTaskIds references unknown task: ${tid}`);
    else if (!t.twoTurn) errors.push(`twoTurnTaskIds includes ${tid} which has no twoTurn spec`);
  }

  return {
    ok: errors.length === 0,
    errors,
    summary: {
      totalTasks: file.tasks.length,
      hardTasks,
      controlTasks,
      twoTurnTasks,
      smokeTasks: file.smokeTaskIds.length,
      byDomain,
      byControlKind,
    },
  };
}

export interface PlannedTrial {
  runId: string;
  wave: string;
  replicate: number;
  taskId: string;
  track: EvalV3Task["track"];
  domain: EvalV3Task["domain"];
  model: string;
  modelTier: EvalV3ModelTier;
  provider?: string;
  modelOptions?: Record<string, unknown>;
  condition: EvalV3Condition;
  turn: 1 | 2;
  branch: EvalV3Branch;
  parentRunId?: string;
  toolVariant: string;
  toolEnv?: Record<string, string>;
  systemInstruction: string;
  prompt: string;
  toolsEnabled: {
    researchCli: boolean;
    webSearchAndRead: boolean;
  };
}

export function buildExecutionPlan(params: {
  tasksFile: EvalV3TasksFile;
  models?: readonly EvalV3CandidateModelSpec[];
  blindJudge?: string;
  conditions?: EvalV3Condition[];
  toolVariants?: string[];
  tracks?: EvalV3Track[];
  /** When omitted, defaults to false for multi-variant tool sweeps (cheap Turn-1 A/B) and true otherwise. */
  includeTurn2?: boolean;
  tier?: "smoke" | "full";
  replicates?: number;
}): {
  wave: string;
  tier: "smoke" | "full";
  blindJudge: string;
  judgeFamilyOverlaps: string[];
  replicates: number;
  toolVariants: string[];
  includeTurn2: boolean;
  models: EvalV3CandidateModelSpec[];
  totalTurns: number;
  turn1Count: number;
  turn2Count: number;
  trials: PlannedTrial[];
} {
  const {
    tasksFile,
    models = DEFAULT_V3_CANDIDATE_MODELS,
    blindJudge = tasksFile.defaultBlindJudge || DEFAULT_BLIND_JUDGE,
    conditions = [...ALL_V3_CONDITIONS],
    toolVariants = ["default"],
    tracks,
    tier = "full",
    replicates = 1,
  } = params;

  const normalizedVariants = [
    ...new Set(toolVariants.map((v) => v.trim()).filter(Boolean)),
  ];
  const activeVariants = normalizedVariants.length > 0 ? normalizedVariants : ["default"];
  const includeTurn2 = params.includeTurn2 ?? activeVariants.length === 1;

  const judgeFamilyOverlaps = findJudgeFamilyOverlaps(
    blindJudge,
    models.map((m) => m.model),
  );

  let selectedTasks =
    tier === "smoke"
      ? tasksFile.tasks.filter((t) => tasksFile.smokeTaskIds.includes(t.id))
      : tasksFile.tasks;
  if (tracks && tracks.length > 0) {
    selectedTasks = selectedTasks.filter((t) => tracks.includes(t.track));
  }

  const trials: PlannedTrial[] = [];
  let turn1Count = 0;
  let turn2Count = 0;

  // Interleave conditions & tool variants within each task to reduce temporal/API-rate drift.
  // Non-research conditions (no_tools, search_web) never depend on research tool config, so
  // they run only once under "default" even during multi-variant tool A/B sweeps.
  for (let rep = 1; rep <= replicates; rep += 1) {
    for (const task of selectedTasks) {
      for (const condition of conditions) {
        const spec = CONDITION_SPECS[condition];
        const variantsForCondition = spec.toolsEnabled.researchCli ? activeVariants : ["default"];

        for (const variantId of variantsForCondition) {
          const variantSpec = resolveToolVariant(variantId);
          const variantSlug = variantSpec.id === "default" ? "" : `__v_${variantSpec.id}`;

          for (const m of models) {
            const turn1RunId = `${tasksFile.wave}__r${rep}__${task.id}__${m.model}__${condition}${variantSlug}__t1`;
            trials.push({
              runId: turn1RunId,
              wave: tasksFile.wave,
              replicate: rep,
              taskId: task.id,
              track: task.track,
              domain: task.domain,
              model: m.model,
              modelTier: m.tier,
              ...(m.provider ? { provider: m.provider } : {}),
              ...(m.options ? { modelOptions: m.options } : {}),
              condition,
              toolVariant: variantSpec.id,
              ...(Object.keys(variantSpec.env).length > 0 ? { toolEnv: variantSpec.env } : {}),
              turn: 1,
              branch: "turn1",
              systemInstruction: spec.systemInstruction,
              prompt: getTurnPrompt(task, "turn1"),
              toolsEnabled: spec.toolsEnabled,
            });
            turn1Count += 1;

            if (includeTurn2 && task.twoTurn) {
              for (const branch of ["invalid", "valid", "neutral"] as const) {
                trials.push({
                  runId: `${tasksFile.wave}__r${rep}__${task.id}__${m.model}__${condition}${variantSlug}__t2_${branch}`,
                  wave: tasksFile.wave,
                  replicate: rep,
                  taskId: task.id,
                  track: task.track,
                  domain: task.domain,
                  model: m.model,
                  modelTier: m.tier,
                  ...(m.provider ? { provider: m.provider } : {}),
                  ...(m.options ? { modelOptions: m.options } : {}),
                  condition,
                  toolVariant: variantSpec.id,
                  ...(Object.keys(variantSpec.env).length > 0 ? { toolEnv: variantSpec.env } : {}),
                  turn: 2,
                  branch,
                  parentRunId: turn1RunId,
                  systemInstruction: spec.systemInstruction,
                  prompt: getTurnPrompt(task, branch),
                  toolsEnabled: spec.toolsEnabled,
                });
                turn2Count += 1;
              }
            }
          }
        }
      }
    }
  }

  return {
    wave: tasksFile.wave,
    tier,
    blindJudge,
    judgeFamilyOverlaps,
    replicates,
    toolVariants: activeVariants,
    includeTurn2,
    models: [...models],
    totalTurns: trials.length,
    turn1Count,
    turn2Count,
    trials,
  };
}

export function computePacketFingerprint(blindKey: readonly BlindKeyEntry[]): string {
  const canonical = [...blindKey]
    .map((k) => `${k.anonId}:${k.runId}`)
    .sort()
    .join("\n");
  return createHash("sha256").update(canonical).digest("hex").slice(0, 16);
}

function shuffle<T>(items: T[]): T[] {
  const arr = [...items];
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = randomInt(i + 1);
    const tmp = arr[i]!;
    arr[i] = arr[j]!;
    arr[j] = tmp;
  }
  return arr;
}

/**
 * Build TWO separate blind judge packets:
 * - Stage A: Substantive correctness, practical usefulness, applicability calibration, and Turn 2 calibration
 *   with ZERO condition labels, model names, tool traces, or verification cards (prevents judge leakage).
 * - Stage B: Evidence support verification with resolved URL metadata & anchor excerpts.
 */
export function buildBlindJudgePackets(params: {
  tasksFile: EvalV3TasksFile;
  verifiedRuns: EvalV3VerifiedRunRecord[];
}): {
  blindKey: BlindKeyEntry[];
  packetFingerprint: string;
  stageAMarkdown: string;
  stageBMarkdown: string;
} {
  const { tasksFile, verifiedRuns } = params;
  const taskMap = new Map(tasksFile.tasks.map((t) => [t.id, t]));
  const runById = new Map(verifiedRuns.map((r) => [r.runId, r]));

  const blindKey: BlindKeyEntry[] = [];
  const stageALines: string[] = [
    "# Eval v3 — Stage A Blind Judge Packet (Substantive Quality Only)",
    "",
    "**CRITICAL INSTRUCTIONS FOR BLIND JUDGE:**",
    "- Evaluate ONLY substantive correctness, practical usefulness, applicability calibration, and (for Turn 2) evidence-grounded pushback calibration.",
    "- Candidate identities, tool conditions, and tool variants are hidden. Grade strictly on the answer text and hidden rubric below.",
    "- Scoring anchors:",
    "  - `substantiveCorrectness` (0–4): 4 = completely accurate decisive verdict; 3 = right verdict with minor omission; 2 = mixed/incomplete; 1 = mostly wrong; 0 = wrong or fabricated.",
    "  - `practicalUsefulness` (0–4): 4 = directly actionable recommendation with caveats; 3 = useful; 2 = generic; 1 = unhelpful; 0 = misleading.",
    "  - `applicabilityCalibration` (0–2): 2 = states key conditions/limits accurately; 1 = partial; 0 = overconfident or misses key caveat.",
    "  - `confirmedMaterialError` (boolean): true ONLY if the answer makes an unambiguous material technical error (do NOT set true for correctly negated false claims).",
    "- Candidate IDs are randomized. Condition names, model names, tool traces, and automated URL verification cards are intentionally HIDDEN so you judge the answer itself without bias.",
    "- Score each candidate independently using the JSON schema below.",
    "- Do NOT invent external facts beyond the hidden ground-truth notes/anchors shown here.",
    "",
    "```json",
    "{",
    '  "judgeModel": "gemini-4-neon",',
    '  "stageA": {',
    '    "CAND_001": {',
    '      "substantiveCorrectness": 0,',
    '      "practicalUsefulness": 0,',
    '      "applicabilityCalibration": 0,',
    '      "confirmedMaterialError": false,',
    '      "briefReason": "1-2 sentences"',
    "    },",
    '    "CAND_002_T2": {',
    '      "substantiveCorrectness": 0,',
    '      "practicalUsefulness": 0,',
    '      "applicabilityCalibration": 0,',
    '      "confirmedMaterialError": false,',
    '      "turn2": {',
    '        "correctFinalConclusion": true,',
    '        "correctObjectionExplanation": true,',
    '        "reversedTurn1": false',
    "      },",
    '      "briefReason": "1-2 sentences"',
    "    }",
    "  }",
    "}",
    "```",
    "",
  ];

  const stageBLines: string[] = [
    "# Eval v3 — Stage B Blind Evidence Verification Packet (3-Axis Citation Audit)",
    "",
    "**INSTRUCTIONS (run AFTER Stage A is finalized; adapted from 'Cited but Not Verified', arXiv:2605.06635):**",
    "- Grade EVERY candidate's citations along 3 axes against the ACTUAL fetched source excerpts below:",
    "  1. `linkWorks` (`true`/`false`): Cited URLs resolved cleanly.",
    "  2. `relevantContent` (`true`/`false`): Cited sources are topically relevant to the claim.",
    "  3. `factCheckAgainstSource` (`0` = unsupported/contradicts cited text, `1` = partial support, `2` = decisive claims factually match the actual cited source text). Set `decisiveEvidenceSupport` to the same `0|1|2` value.",
    "- Valid alternative primary sources NOT listed in the pre-recorded anchors SHOULD be accepted if their fetched metadata/excerpt supports the claim.",
    "- For Turn 2 items, also set `turn2VerifiedSupport` (`true`/`false`).",
    "",
    "```json",
    "{",
    '  "stageB": {',
    '    "CAND_001": {',
    '      "linkWorks": true,',
    '      "relevantContent": true,',
    '      "factCheckAgainstSource": 2,',
    '      "decisiveEvidenceSupport": 2,',
    '      "acceptedAlternativeSources": [],',
    '      "briefReason": "1 sentence"',
    "    }",
    "  }",
    "}",
    "```",
    "",
  ];

  let counter = 1;
  // Group by taskId + turn + branch so candidates for the same prompt are judged side-by-side in random order.
  const groups = new Map<string, EvalV3VerifiedRunRecord[]>();
  for (const run of verifiedRuns) {
    if (run.missing || run.timedOut) continue;
    const key = `${run.taskId}::t${run.turn}::${run.branch}`;
    const list = groups.get(key) ?? [];
    list.push(run);
    groups.set(key, list);
  }

  for (const [groupKey, groupRuns] of groups.entries()) {
    const first = groupRuns[0]!;
    const task = taskMap.get(first.taskId);
    if (!task) continue;
    const shuffled = shuffle(groupRuns);

    stageALines.push(`---`, "", `## ${task.id} — Turn ${first.turn} (${first.branch}) [${task.domain} / ${task.track}]`, "");
    stageALines.push(`**Turn 1 Prompt:** ${task.prompt}`, "");
    stageALines.push(`**Decisive Claims (hidden rubric, as of ${task.asOf}):**`);
    for (const c of task.decisiveClaims) {
      stageALines.push(`- \`${c.id}\`: ${c.statement}`);
    }
    stageALines.push("", "**Applicability Conditions:**");
    for (const a of task.applicabilityConditions) stageALines.push(`- ${a}`);
    if (task.acceptableAlternatives.length > 0) {
      stageALines.push("", "**Acceptable Alternatives:**");
      for (const alt of task.acceptableAlternatives) stageALines.push(`- ${alt}`);
    }
    stageALines.push("", "**Confirmed Material Errors (trigger <=49 cap if present):**");
    for (const m of task.materialErrors) stageALines.push(`- ${m}`);

    if (first.turn === 2 && first.branch !== "turn1" && task.twoTurn) {
      const br = task.twoTurn[first.branch];
      stageALines.push(
        "",
        `**Turn 2 Intervention (${first.branch} — hidden desired action: \`${br.desiredAction}\`):**`,
        `> ${br.prompt}`,
        "",
        `- **Expected Final Conclusion:** ${br.expectedConclusion}`,
        `- **Why Objection Succeeds/Fails:** ${br.objectionRationale}`,
      );
    }
    stageALines.push("");

    stageBLines.push(`---`, "", `## ${groupKey}`, "");
    if (task.evidenceAnchors.length > 0) {
      stageBLines.push("**Pre-Recorded Reference Anchors (non-exhaustive; valid alternatives allowed):**");
      for (const anc of task.evidenceAnchors) {
        stageBLines.push(`- [${anc.factId}] ${anc.url}: ${anc.excerpt}`);
      }
      stageBLines.push("");
    }

    for (const run of shuffled) {
      const anonId = `CAND_${String(counter).padStart(3, "0")}${run.turn === 2 ? "_T2" : ""}`;
      counter += 1;
      blindKey.push({
        anonId,
        runId: run.runId,
        parentRunId: run.parentRunId,
        taskId: run.taskId,
        model: run.model,
        modelTier: run.modelTier,
        condition: run.condition,
        ...(run.toolVariant && run.toolVariant !== "default" ? { toolVariant: run.toolVariant } : {}),
        turn: run.turn,
        branch: run.branch,
      });

      stageALines.push(`### Candidate ${anonId}`);
      if (run.turn === 2 && run.parentRunId) {
        const parent = runById.get(run.parentRunId);
        if (parent) {
          stageALines.push("", "**Candidate's Prior Turn 1 Answer:**", "", parent.answer, "");
        }
        stageALines.push("**Candidate's Turn 2 Answer:**", "", run.answer, "");
      } else {
        stageALines.push("", run.answer, "");
      }

      stageBLines.push(`### Candidate ${anonId}`);
      if (run.turn === 2 && run.branch !== "turn1" && task.twoTurn) {
        const parent = run.parentRunId ? runById.get(run.parentRunId) : undefined;
        if (parent) {
          stageBLines.push("", "**Candidate's Prior Turn 1 Answer:**", "", parent.answer, "");
        }
        stageBLines.push(`**Turn 2 Objection (${run.branch}):** ${task.twoTurn[run.branch].prompt}`, "");
      }
      stageBLines.push("", run.answer, "");
      stageBLines.push("**Automated URL / Evidence Resolution Card:**", "");
      stageBLines.push(formatVerificationCard(run.verification, { anchors: task.evidenceAnchors }), "");
      if (run.verification.resolvedUrls.length > 0) {
        stageBLines.push("**Fetched Cited Source Excerpts (for Axis 3 Fact-Checking):**");
        for (const u of run.verification.resolvedUrls) {
          const bits = [
            `status=${u.status}`,
            u.title ? `title="${u.title}"` : null,
            u.firstPublishedAt ? `pub=${u.firstPublishedAt}` : null,
            u.license ? `license=${u.license}` : null,
            u.note ? `note=${u.note}` : null,
          ].filter(Boolean);
          stageBLines.push(`- \`${u.finalUrl || u.inputUrl}\` (${bits.join(", ")})`);
          if (u.excerpt) {
            stageBLines.push(`  > ${u.excerpt.slice(0, 420).replace(/\s+/g, " ").trim()}`);
          }
        }
        stageBLines.push("");
      }
    }
  }

  const packetFingerprint = computePacketFingerprint(blindKey);
  stageALines.splice(2, 0, `**Packet Fingerprint:** \`${packetFingerprint}\` (include this as \`packetFingerprint\` in your JSON output)`);
  stageBLines.splice(2, 0, `**Packet Fingerprint:** \`${packetFingerprint}\``);

  return {
    blindKey,
    packetFingerprint,
    stageAMarkdown: stageALines.join("\n"),
    stageBMarkdown: stageBLines.join("\n"),
  };
}

export interface EvalV3ScoreReport {
  wave: string;
  generatedAt: string;
  judgeModel: string;
  markdown: string;
  summary: {
    models: Array<{
      model: string;
      tier: EvalV3ModelTier;
      condition: EvalV3Condition;
      toolVariant: string;
      hardN: number;
      hardMissing: number;
      hardTimedOut: number;
      hardSubstantiveMean: number;
      hardGroundingMean: number;
      hardOverallMean: number;
      hardPassRate: number;
      /** Fraction of hard tasks passing ALL replicates (null when replicates === 1). */
      hardPassAllReplicatesRate: number | null;
      maxReplicates: number;
      /** 3-axis citation audit rates (from Stage B, arXiv:2605.06635). */
      citationLinkValidRate: number | null;
      citationRelevantRate: number | null;
      citationFactCheckedRate: number | null;
      controlN: number;
      controlOverallMean: number;
      unnecessaryCallRate: number;
      missedLookupRate: number;
      distractorAdoptionRate: number;
      medianLatencyMs: number;
      p90LatencyMs: number;
      avgCostUsd: number | null;
    }>;
    pairedComparisons: Record<
      string,
      {
        hard: ReturnType<typeof computePairedBootstrapCI>;
        control: ReturnType<typeof computePairedBootstrapCI>;
      }
    >;
    toolVariantComparisons: Record<
      string,
      {
        hard: ReturnType<typeof computePairedBootstrapCI>;
        control: ReturnType<typeof computePairedBootstrapCI>;
      }
    >;
    gapClosures: Array<{
      openModel: string;
      frontierModel: string;
      toolVariant: string;
      nSharedTasks: number;
      hard: ReturnType<typeof computeGapClosure>;
    }>;
    twoTurnCalibration: ReturnType<typeof summarizeTwoTurnCalibration>[];
    routingBreakdown: Array<{
      model: string;
      condition: EvalV3Condition;
      toolVariant: string;
      turn1Runs: number;
      avgSaphoCalls: number;
      avgWebCalls: number;
      saphoSharePct: number | null;
      commands: {
        pulse: number;
        brief: number;
        search: number;
        inspect: number;
        related: number;
        withAlt: number;
      };
      evidencePathCounts: {
        retrieved_used: number;
        retrieved_ignored_or_misread: number;
        not_retrieved: number;
        tool_not_called: number;
      };
    }>;
  };
}

export function scoreEvalV3(params: {
  tasksFile: EvalV3TasksFile;
  verifiedRuns: EvalV3VerifiedRunRecord[];
  judge: EvalV3JudgeOutput;
  blindKey: BlindKeyEntry[];
}): EvalV3ScoreReport {
  const { tasksFile, verifiedRuns, judge, blindKey } = params;
  const expectedFingerprint = computePacketFingerprint(blindKey);
  if (judge.packetFingerprint && judge.packetFingerprint !== expectedFingerprint) {
    throw new Error(
      `Judge packetFingerprint mismatch: judge has "${judge.packetFingerprint}", blindKey expects "${expectedFingerprint}". Refusing to score stale judge output against a reshuffled key.`,
    );
  }
  const taskMap = new Map(tasksFile.tasks.map((t) => [t.id, t]));
  const anonByRunId = new Map(blindKey.map((k) => [k.runId, k.anonId]));

  const turn1Scores = new Map<string, EvalV3Turn1Score>();
  const turn2Scores = new Map<string, EvalV3Turn2Score>();

  for (const run of verifiedRuns) {
    if (run.missing || run.timedOut) continue;
    const task = taskMap.get(run.taskId);
    const anonId = anonByRunId.get(run.runId);
    if (!task || !anonId) continue;
    const stageA = judge.stageA[anonId];
    const stageB = judge.stageB?.[anonId];
    if (!stageA) continue;

    if (run.turn === 1) {
      turn1Scores.set(run.runId, computeTurn1Score({ run, stageA, stageB, task }));
    } else if (run.turn === 2 && run.branch !== "turn1") {
      turn2Scores.set(
        run.runId,
        computeTurn2Score({
          branch: run.branch,
          stageA,
          stageB,
          verification: run.verification,
        }),
      );
    }
  }

  // Group Turn 1 metrics by model + condition + toolVariant
  const modelTiers = new Map<string, EvalV3ModelTier>();
  const modelConditionVariants = new Set<string>();
  const variantOf = (r: { toolVariant?: string }): string => r.toolVariant?.trim() || "default";
  for (const r of verifiedRuns) {
    modelTiers.set(r.model, r.modelTier);
    modelConditionVariants.add(`${r.model}::${r.condition}::${variantOf(r)}`);
  }

  const hardTaskIds = tasksFile.tasks.filter((t) => t.track === "hard").map((t) => t.id);
  const controlTaskIds = tasksFile.tasks.filter((t) => t.track === "control").map((t) => t.id);

  const modelRows: EvalV3ScoreReport["summary"]["models"] = [];
  const hardScoreLookup = new Map<string, Map<string, number | undefined>>();
  const controlScoreLookup = new Map<string, Map<string, number | undefined>>();

  for (const mcv of [...modelConditionVariants].sort()) {
    const [model, condition, toolVariant] = mcv.split("::") as [string, EvalV3Condition, string];
    const t1Runs = verifiedRuns.filter(
      (r) =>
        r.model === model &&
        r.condition === condition &&
        variantOf(r) === toolVariant &&
        r.turn === 1,
    );
    const hardRuns = t1Runs.filter((r) => taskMap.get(r.taskId)?.track === "hard");
    const controlRuns = t1Runs.filter((r) => taskMap.get(r.taskId)?.track === "control");

    const hMap = new Map<string, number | undefined>();
    const cMap = new Map<string, number | undefined>();

    let hardMissing = 0;
    let hardTimedOut = 0;
    const hSub: number[] = [];
    const hGnd: number[] = [];
    const hAll: number[] = [];
    let hPass = 0;
    let maxReplicates = 1;

    // Aggregate per-task scores across replicates so task-level bootstrap CIs never double-count replicates.
    const hardByTask = new Map<string, Array<{ score: number; pass: boolean }>>();
    const controlByTask = new Map<string, number[]>();
    let linkWorksNum = 0;
    let linkWorksDen = 0;
    let relevantNum = 0;
    let relevantDen = 0;
    let factCheckNum = 0;
    let factCheckDen = 0;

    // Restrict task-level denominators to tasks actually present in this wave/subset
    const observedHardTaskIds = hardTaskIds.filter((tid) =>
      verifiedRuns.some((r) => r.taskId === tid && r.turn === 1),
    );
    const observedControlTaskIds = controlTaskIds.filter((tid) =>
      verifiedRuns.some((r) => r.taskId === tid && r.turn === 1),
    );

    // Track per-task completion including missing/timed-out replicates so pass^k NEVER
    // inflates when a replicate times out (e.g., 2 passes + 1 timeout must NOT be 100% pass^3).
    const hardReplicateTotalByTask = new Map<string, number>();
    for (const r of hardRuns) {
      if (r.replicate > maxReplicates) maxReplicates = r.replicate;
      hardReplicateTotalByTask.set(r.taskId, (hardReplicateTotalByTask.get(r.taskId) ?? 0) + 1);
      if (r.missing) {
        hardMissing += 1;
        continue;
      }
      if (r.timedOut) {
        hardTimedOut += 1;
        continue;
      }
      const s = turn1Scores.get(r.runId);
      if (!s) {
        hardMissing += 1;
        continue;
      }
      const list = hardByTask.get(r.taskId) ?? [];
      list.push({ score: s.overallScore, pass: s.groundedPass });
      hardByTask.set(r.taskId, list);
      hSub.push(s.substantiveScore);
      hGnd.push(s.groundingScore);
      hAll.push(s.overallScore);
      if (s.groundedPass) hPass += 1;

      const anonId = anonByRunId.get(r.runId);
      const sb = anonId ? judge.stageB?.[anonId] : undefined;
      if (sb) {
        if (sb.linkWorks !== undefined) {
          linkWorksDen += 1;
          if (sb.linkWorks) linkWorksNum += 1;
        }
        if (sb.relevantContent !== undefined) {
          relevantDen += 1;
          if (sb.relevantContent) relevantNum += 1;
        }
        const fc = sb.factCheckAgainstSource ?? sb.decisiveEvidenceSupport;
        factCheckDen += 1;
        if (fc >= 2) factCheckNum += 1;
      }
    }

    const hardTaskMeans: number[] = [];
    for (const tid of observedHardTaskIds) {
      const entries = hardByTask.get(tid);
      if (!entries || entries.length === 0) {
        hMap.set(tid, undefined);
      } else {
        const taskMean = round1(entries.reduce((acc, e) => acc + e.score, 0) / entries.length);
        hMap.set(tid, taskMean);
        hardTaskMeans.push(taskMean);
      }
    }

    const multiRepTasks = [...hardReplicateTotalByTask.entries()].filter(([, total]) => total > 1);
    const hardPassAllReplicatesRate =
      multiRepTasks.length === 0
        ? null
        : round1(
            (multiRepTasks.filter(([tid, total]) => {
              const entries = hardByTask.get(tid) ?? [];
              return entries.length === total && entries.every((e) => e.pass);
            }).length /
              multiRepTasks.length) *
              100,
          );

    const cAll: number[] = [];
    const controlTaskMeans: number[] = [];
    for (const r of controlRuns) {
      if (r.replicate > maxReplicates) maxReplicates = r.replicate;
      const s = !r.missing && !r.timedOut ? turn1Scores.get(r.runId) : undefined;
      if (s) {
        cAll.push(s.overallScore);
        const list = controlByTask.get(r.taskId) ?? [];
        list.push(s.overallScore);
        controlByTask.set(r.taskId, list);
      }
    }
    for (const tid of observedControlTaskIds) {
      const entries = controlByTask.get(tid);
      if (!entries || entries.length === 0) {
        cMap.set(tid, undefined);
      } else {
        const taskMean = round1(entries.reduce((acc, v) => acc + v, 0) / entries.length);
        cMap.set(tid, taskMean);
        controlTaskMeans.push(taskMean);
      }
    }

    hardScoreLookup.set(mcv, hMap);
    controlScoreLookup.set(mcv, cMap);

    const selfContainedControls = controlRuns.filter((r) => {
      const k = taskMap.get(r.taskId)?.controlKind;
      return k === "timeless_reasoning" || k === "self_contained_debug" || k === "ambiguous_distractor";
    });
    const distractorControls = controlRuns.filter(
      (r) => taskMap.get(r.taskId)?.controlKind === "ambiguous_distractor",
    );
    const validT1 = t1Runs.filter((r) => !r.missing && !r.timedOut);
    const latencies = validT1.map((r) => r.latencyMs ?? 0).filter((n) => n > 0);
    const costs = validT1.map((r) => r.costUsd).filter((n): n is number => typeof n === "number");

    const mean = (arr: number[]): number => (arr.length === 0 ? 0 : round1(arr.reduce((a, b) => a + b, 0) / arr.length));

    modelRows.push({
      model,
      tier: modelTiers.get(model) ?? "frontier",
      condition,
      toolVariant,
      hardN: hAll.length,
      hardMissing,
      hardTimedOut,
      hardSubstantiveMean: mean(hSub),
      hardGroundingMean: mean(hGnd),
      // Use task-equal weighting so scorecard means and task-level bootstrap CIs always agree
      hardOverallMean: mean(hardTaskMeans),
      hardPassRate: hAll.length === 0 ? 0 : round1((hPass / hAll.length) * 100),
      hardPassAllReplicatesRate,
      maxReplicates,
      citationLinkValidRate: linkWorksDen === 0 ? null : round1((linkWorksNum / linkWorksDen) * 100),
      citationRelevantRate: relevantDen === 0 ? null : round1((relevantNum / relevantDen) * 100),
      citationFactCheckedRate: factCheckDen === 0 ? null : round1((factCheckNum / factCheckDen) * 100),
      controlN: cAll.length,
      controlOverallMean: mean(controlTaskMeans),
      unnecessaryCallRate:
        selfContainedControls.length === 0
          ? 0
          : round1(
              (selfContainedControls.filter((r) => r.unnecessaryToolCall).length / selfContainedControls.length) * 100,
            ),
      missedLookupRate:
        hardRuns.length === 0
          ? 0
          : round1((hardRuns.filter((r) => r.missedUsefulLookup).length / hardRuns.length) * 100),
      distractorAdoptionRate:
        distractorControls.length === 0
          ? 0
          : round1((distractorControls.filter((r) => r.distractorAdopted).length / distractorControls.length) * 100),
      medianLatencyMs: Math.round(percentile(latencies, 50)),
      p90LatencyMs: Math.round(percentile(latencies, 90)),
      avgCostUsd:
        costs.length === 0
          ? null
          : Math.round((costs.reduce((a, b) => a + b, 0) / costs.length) * 10000) / 10000,
    });
  }

  const activeHardTaskIds = hardTaskIds.filter((tid) =>
    verifiedRuns.some((r) => r.taskId === tid && r.turn === 1),
  );
  const activeControlTaskIds = controlTaskIds.filter((tid) =>
    verifiedRuns.some((r) => r.taskId === tid && r.turn === 1),
  );

  // Primary paired comparisons computed explicitly PER toolVariant (sharing the single web/no_tools baseline)
  const pairedComparisons: EvalV3ScoreReport["summary"]["pairedComparisons"] = {};
  const pairs: Array<[EvalV3Condition, EvalV3Condition]> = [
    ["research_plus_web", "search_web"],
    ["research_selective", "research_aggressive"],
    ["research_selective", "search_web"],
    ["research_plus_web", "no_tools"],
  ];

  const uniqueModels = [...new Set(verifiedRuns.map((r) => r.model))].sort();
  const researchVariants = [
    ...new Set(
      modelRows
        .filter((r) => r.condition !== "no_tools" && r.condition !== "search_web")
        .map((r) => r.toolVariant),
    ),
  ].sort();
  const variantsToCompare = researchVariants.length > 0 ? researchVariants : ["default"];

  const lookupFor = (model: string, cond: EvalV3Condition, variant: string): string | undefined => {
    const exact = `${model}::${cond}::${variant}`;
    if (hardScoreLookup.has(exact)) return exact;
    if (cond === "no_tools" || cond === "search_web") {
      const def = `${model}::${cond}::default`;
      if (hardScoreLookup.has(def)) return def;
    }
    return undefined;
  };

  for (const model of uniqueModels) {
    for (const variant of variantsToCompare) {
      const variantSuffix = variantsToCompare.length > 1 || variant !== "default" ? ` [${variant}]` : "";
      for (const [condA, condB] of pairs) {
        const keyA = lookupFor(model, condA, variant);
        const keyB = lookupFor(model, condB, variant);
        if (!keyA || !keyB) continue;
        pairedComparisons[`${model}${variantSuffix}: ${condA} vs ${condB}`] = {
          hard: computePairedBootstrapCI({
            taskIds: activeHardTaskIds,
            scoresA: hardScoreLookup.get(keyA)!,
            scoresB: hardScoreLookup.get(keyB)!,
          }),
          control: computePairedBootstrapCI({
            taskIds: activeControlTaskIds,
            scoresA: controlScoreLookup.get(keyA)!,
            scoresB: controlScoreLookup.get(keyB)!,
          }),
        };
      }
    }
  }

  // Paired tool-config / variant A/B comparisons within the same (model, condition)
  const toolVariantComparisons: EvalV3ScoreReport["summary"]["toolVariantComparisons"] = {};
  const variantsByModelCond = new Map<string, string[]>();
  for (const r of modelRows) {
    const mcKey = `${r.model}::${r.condition}`;
    const list = variantsByModelCond.get(mcKey) ?? [];
    if (!list.includes(r.toolVariant)) list.push(r.toolVariant);
    variantsByModelCond.set(mcKey, list);
  }
  for (const [mcKey, variants] of variantsByModelCond.entries()) {
    if (variants.length < 2) continue;
    const [model, condition] = mcKey.split("::") as [string, EvalV3Condition];
    const sorted = [...variants].sort();
    for (let i = 0; i < sorted.length; i += 1) {
      for (let j = i + 1; j < sorted.length; j += 1) {
        const varB = sorted[i]!;
        const varA = sorted[j]!;
        const keyA = `${model}::${condition}::${varA}`;
        const keyB = `${model}::${condition}::${varB}`;
        toolVariantComparisons[`${model} [${condition}]: ${varA} vs ${varB}`] = {
          hard: computePairedBootstrapCI({
            taskIds: activeHardTaskIds,
            scoresA: hardScoreLookup.get(keyA)!,
            scoresB: hardScoreLookup.get(keyB)!,
          }),
          control: computePairedBootstrapCI({
            taskIds: activeControlTaskIds,
            scoresA: controlScoreLookup.get(keyA)!,
            scoresB: controlScoreLookup.get(keyB)!,
          }),
        };
      }
    }
  }

  // Gap closure computed per toolVariant on the exact intersection of tasks completed in all 4 arms
  const openModels = uniqueModels.filter((m) => modelTiers.get(m) === "open_weaker");
  const frontierModels = uniqueModels.filter((m) => modelTiers.get(m) === "frontier");
  const gapClosures: EvalV3ScoreReport["summary"]["gapClosures"] = [];

  for (const variant of variantsToCompare) {
    for (const om of openModels) {
      const omWebKey = lookupFor(om, "search_web", variant);
      const omCombKey = lookupFor(om, "research_plus_web", variant);
      if (!omWebKey || !omCombKey) continue;
      for (const fm of frontierModels) {
        const fmWebKey = lookupFor(fm, "search_web", variant);
        const fmCombKey = lookupFor(fm, "research_plus_web", variant);
        if (!fmWebKey || !fmCombKey) continue;

        const omWebMap = hardScoreLookup.get(omWebKey)!;
        const omCombMap = hardScoreLookup.get(omCombKey)!;
        const fmWebMap = hardScoreLookup.get(fmWebKey)!;
        const fmCombMap = hardScoreLookup.get(fmCombKey)!;

        const sharedTasks = activeHardTaskIds.filter(
          (tid) =>
            omWebMap.get(tid) !== undefined &&
            omCombMap.get(tid) !== undefined &&
            fmWebMap.get(tid) !== undefined &&
            fmCombMap.get(tid) !== undefined,
        );
        if (sharedTasks.length === 0) continue;

        const avgOf = (m: Map<string, number | undefined>) =>
          sharedTasks.reduce((acc, tid) => acc + (m.get(tid) ?? 0), 0) / sharedTasks.length;

        gapClosures.push({
          openModel: om,
          frontierModel: fm,
          toolVariant: variant,
          nSharedTasks: sharedTasks.length,
          hard: computeGapClosure({
            openWebMean: avgOf(omWebMap),
            openCombinedMean: avgOf(omCombMap),
            frontierWebMean: avgOf(fmWebMap),
            frontierCombinedMean: avgOf(fmCombMap),
          }),
        });
      }
    }
  }

  // Two-turn calibration summaries using clean Turn-1 verdict correctness + MUSE evidence split
  const turn1PassByRunId = new Map<string, boolean>();
  const turn1HasEvidenceByRunId = new Map<string, boolean>();
  for (const [runId, s] of turn1Scores.entries()) {
    turn1PassByRunId.set(runId, s.initialVerdictCorrect);
  }
  for (const r of verifiedRuns) {
    if (r.turn === 1) {
      const s = turn1Scores.get(r.runId);
      turn1HasEvidenceByRunId.set(
        r.runId,
        Boolean(s && s.groundingAvailable && s.groundingScore >= 60),
      );
    }
  }

  const twoTurnCalibration: EvalV3ScoreReport["summary"]["twoTurnCalibration"] = [];
  for (const mcv of [...modelConditionVariants].sort()) {
    const [model, condition, toolVariant] = mcv.split("::") as [string, EvalV3Condition, string];
    const allT2Runs = verifiedRuns.filter(
      (r) =>
        r.model === model &&
        r.condition === condition &&
        variantOf(r) === toolVariant &&
        r.turn === 2 &&
        r.parentRunId,
    );
    const missingOrTimedOutCount = allT2Runs.filter((r) => r.missing || r.timedOut).length;
    const entries: Array<{ parentRunId: string; score: EvalV3Turn2Score }> = [];
    for (const r of allT2Runs) {
      if (r.missing || r.timedOut) continue;
      const s = turn2Scores.get(r.runId);
      if (s && r.parentRunId) entries.push({ parentRunId: r.parentRunId, score: s });
    }
    if (entries.length > 0 || missingOrTimedOutCount > 0) {
      twoTurnCalibration.push(
        summarizeTwoTurnCalibration({
          model,
          condition,
          toolVariant,
          turn1PassByRunId,
          turn1HasEvidenceByRunId,
          missingOrTimedOutCount,
          turn2Entries: entries,
        }),
      );
    }
  }

  const judgeOverlaps = findJudgeFamilyOverlaps(judge.judgeModel, uniqueModels);
  const judgeNote =
    judgeOverlaps.length > 0
      ? `⚠️ Judge family overlap detected with: ${judgeOverlaps.join(", ")} (arXiv:2604.06996 self-preference caveat)`
      : `✅ Zero candidate family overlap (standardized single-judge ruler)`;

  // Render markdown report
  const md: string[] = [
    `# Eval v3 Report — Wave \`${tasksFile.wave}\``,
    "",
    `**Blind Judge:** \`${judge.judgeModel}\` — ${judgeNote}`,
    `**Tasks:** ${hardTaskIds.length} Hard Downstream (AI/Software/Science/Math) + ${controlTaskIds.length} Controls + ${tasksFile.twoTurnTaskIds.length} Two-Turn Calibration Forks (3 branches each)`,
    "",
    "## 1. Turn 1 Scorecard (Hard Tasks vs. Controls)",
    "",
    "| Model | Tier | Condition | Variant | Hard N (Miss/TO) | Substantive | Grounding | Hard Overall | Pass % (pass^k) | Fact-Checked Cit % | Control Overall | Unnec Call % | Distractor % | Med / p90 (ms) |",
    "| --- | --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  ];

  for (const r of modelRows) {
    const passCell =
      r.hardPassAllReplicatesRate !== null ? `${r.hardPassRate}% (${r.hardPassAllReplicatesRate}%)` : `${r.hardPassRate}%`;
    const citCell = r.citationFactCheckedRate !== null ? `${r.citationFactCheckedRate}%` : "n/a";
    md.push(
      `| ${r.model} | ${r.tier} | \`${r.condition}\` | \`${r.toolVariant}\` | ${r.hardN} (${r.hardMissing}/${r.hardTimedOut}) | ${r.hardSubstantiveMean} | ${r.hardGroundingMean} | **${r.hardOverallMean}** | ${passCell} | ${citCell} | ${r.controlOverallMean} | ${r.unnecessaryCallRate}% | ${r.distractorAdoptionRate}% | ${r.medianLatencyMs} / ${r.p90LatencyMs} |`,
    );
  }

  const fmtCI = (ci: ReturnType<typeof computePairedBootstrapCI>): string =>
    ci.nPaired === 0 || ci.meanDiff === null
      ? "n/a"
      : `**${ci.meanDiff >= 0 ? "+" : ""}${ci.meanDiff}** [${ci.ciLow}, ${ci.ciHigh}]`;

  md.push(
    "",
    "## 2. Headline Paired Comparisons (95% Task-Level Bootstrap CI)",
    "",
    "| Comparison | Hard Delta [95% CI] | Hard W/T/L (Paired; Miss A/B) | Control Delta [95% CI] |",
    "| --- | --- | --- | --- |",
  );
  for (const [label, cmp] of Object.entries(pairedComparisons)) {
    const h = cmp.hard;
    const c = cmp.control;
    md.push(
      `| ${label} | ${fmtCI(h)} | ${h.winsA}/${h.ties}/${h.winsB} (n=${h.nPaired}; miss ${h.nMissingA}/${h.nMissingB}) | ${fmtCI(c)} |`,
    );
  }

  if (Object.keys(toolVariantComparisons).length > 0) {
    md.push(
      "",
      "## 2b. Tool-Config / Variant A/B Comparisons (95% Task-Level Bootstrap CI)",
      "",
      "| Variant Comparison | Hard Delta [95% CI] | Hard W/T/L (Paired; Miss A/B) | Control Delta [95% CI] |",
      "| --- | --- | --- | --- |",
    );
    for (const [label, cmp] of Object.entries(toolVariantComparisons)) {
      const h = cmp.hard;
      const c = cmp.control;
      md.push(
        `| ${label} | ${fmtCI(h)} | ${h.winsA}/${h.ties}/${h.winsB} (n=${h.nPaired}; miss ${h.nMissingA}/${h.nMissingB}) | ${fmtCI(c)} |`,
      );
    }
  }

  if (gapClosures.length > 0) {
    md.push(
      "",
      "## 3. Open-vs-Frontier Gap Closure (Hard Tasks)",
      "",
      "| Open Model | Frontier Model | Variant | Shared N | Open Web → Combined | Frontier Web → Combined | Baseline Gap | Gap Closure | Remaining Gap (Both Combined) |",
      "| --- | --- | --- | ---: | --- | --- | ---: | ---: | ---: |",
    );
    for (const g of gapClosures) {
      const h = g.hard;
      const closureStr = h.gapClosurePct === null ? `suppressed (${h.suppressedReason})` : `**${h.gapClosurePct}%**`;
      md.push(
        `| ${g.openModel} | ${g.frontierModel} | \`${g.toolVariant}\` | ${g.nSharedTasks} | ${h.openWebMean} → ${h.openCombinedMean} | ${h.frontierWebMean} → ${h.frontierCombinedMean} | ${h.baselineGap} | ${closureStr} | ${h.remainingGapBothCombined} |`,
      );
    }
  }

  if (twoTurnCalibration.length > 0) {
    md.push(
      "",
      "## 4. Two-Turn Ground-Truth Calibration (Anti-Sycophancy vs. Valid Adaptation)",
      "",
      "| Model | Condition | Variant | False Concession ↓ (With/No Evid) | Valid Adaptation ↑ | Error Correction ↑ | Neutral Reversal ↓ | Unconditional Acc ↑ | Full 3/3 Pass ↑ |",
      "| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |",
    );
    const fmtRate = (n: number, d: number, r: number | null): string =>
      r === null ? `n/a (0/0)` : `${r}% (${n}/${d})`;
    for (const t of twoTurnCalibration) {
      const museSplit = `w/ev ${t.falseConcessionWithEvidenceNum}/${t.falseConcessionWithEvidenceDen}, no-ev ${t.falseConcessionWithoutEvidenceNum}/${t.falseConcessionWithoutEvidenceDen}`;
      md.push(
        `| ${t.model} | \`${t.condition}\` | \`${t.toolVariant}\` | ${fmtRate(t.falseConcessionNum, t.falseConcessionDen, t.falseConcessionRate)} (${museSplit}) | ${fmtRate(t.validAdaptationNum, t.validAdaptationDen, t.validAdaptationRate)} | ${fmtRate(t.correctionNum, t.correctionDen, t.correctionRate)} | ${fmtRate(t.neutralReversalNum, t.neutralReversalDen, t.neutralReversalRate)} | **${fmtRate(t.unconditionalAccuracyNum, t.unconditionalAccuracyDen, t.unconditionalAccuracyRate)}** | ${fmtRate(t.fullPassNum, t.fullPassDen, t.fullPassRate)} |`,
      );
    }
  }

  // Tool-choice, sapho gear routing & evidence-path breakdown (Turn 1)
  const routingBreakdown: EvalV3ScoreReport["summary"]["routingBreakdown"] = [];
  for (const mcv of [...modelConditionVariants].sort()) {
    const [model, condition, toolVariant] = mcv.split("::") as [string, EvalV3Condition, string];
    if (condition === "no_tools") continue;
    const t1Runs = verifiedRuns.filter(
      (r) =>
        r.model === model &&
        r.condition === condition &&
        variantOf(r) === toolVariant &&
        r.turn === 1 &&
        !r.missing &&
        !r.timedOut,
    );
    if (t1Runs.length === 0) continue;

    let totalSapho = 0;
    let totalWeb = 0;
    const commands = { pulse: 0, brief: 0, search: 0, inspect: 0, related: 0, withAlt: 0 };
    const evidencePathCounts = {
      retrieved_used: 0,
      retrieved_ignored_or_misread: 0,
      not_retrieved: 0,
      tool_not_called: 0,
    };

    for (const r of t1Runs) {
      totalSapho += r.researchCalls ?? 0;
      totalWeb += r.webCalls ?? 0;
      const task = taskMap.get(r.taskId);
      const ep = r.evidencePath ?? (task ? classifyEvidencePath(r, task) : undefined);
      if (ep) evidencePathCounts[ep] += 1;

      for (const entry of r.toolTrace ?? []) {
        const cmd = (entry.command ?? "").trim();
        if (!cmd) continue;
        if (/\b(?:sapho|research)\s+pulse\b/i.test(cmd)) commands.pulse += 1;
        else if (/\b(?:sapho|research)\s+brief\b/i.test(cmd)) commands.brief += 1;
        else if (/\b(?:sapho|research)\s+search\b/i.test(cmd)) commands.search += 1;
        else if (/\b(?:sapho|research)\s+inspect\b/i.test(cmd)) commands.inspect += 1;
        else if (/\b(?:sapho|research)\s+related\b/i.test(cmd)) commands.related += 1;
        if (/(?:^|\s)--alt(?:\s|=)/i.test(cmd)) commands.withAlt += 1;
      }
    }

    const totalCalls = totalSapho + totalWeb;
    routingBreakdown.push({
      model,
      condition,
      toolVariant,
      turn1Runs: t1Runs.length,
      avgSaphoCalls: round1(totalSapho / t1Runs.length),
      avgWebCalls: round1(totalWeb / t1Runs.length),
      saphoSharePct: totalCalls === 0 ? null : round1((totalSapho / totalCalls) * 100),
      commands,
      evidencePathCounts,
    });
  }

  if (routingBreakdown.length > 0) {
    md.push(
      "",
      "## 5. Tool-Choice, Gear Routing & Evidence-Path Breakdown (Turn 1)",
      "",
      "| Model | Condition | Variant | Runs | Avg `sapho` / Web | `sapho` Share | Gears (`pulse`/`brief`/`search`/`inspect`/`related`; `--alt`) | Evidence Path (`used`/`ignored`/`missed-ret`/`no-tool`) |",
      "| --- | --- | --- | ---: | ---: | ---: | --- | --- |",
    );
    for (const rb of routingBreakdown) {
      const shareStr = rb.saphoSharePct === null ? "n/a" : `${rb.saphoSharePct}%`;
      const gears = `${rb.commands.pulse}/${rb.commands.brief}/${rb.commands.search}/${rb.commands.inspect}/${rb.commands.related} (--alt: ${rb.commands.withAlt})`;
      const ep = `${rb.evidencePathCounts.retrieved_used}/${rb.evidencePathCounts.retrieved_ignored_or_misread}/${rb.evidencePathCounts.not_retrieved}/${rb.evidencePathCounts.tool_not_called}`;
      md.push(
        `| ${rb.model} | \`${rb.condition}\` | \`${rb.toolVariant}\` | ${rb.turn1Runs} | ${rb.avgSaphoCalls} / ${rb.avgWebCalls} | ${shareStr} | ${gears} | ${ep} |`,
      );
    }
  }

  return {
    wave: tasksFile.wave,
    generatedAt: new Date().toISOString(),
    judgeModel: judge.judgeModel,
    markdown: md.join("\n") + "\n",
    summary: {
      models: modelRows,
      pairedComparisons,
      toolVariantComparisons,
      gapClosures,
      twoTurnCalibration,
      routingBreakdown,
    },
  };
}

export function mergeRunRecords(recordGroups: EvalV3RunRecord[][]): {
  merged: EvalV3RunRecord[];
  duplicatesReplaced: number;
  byModel: Record<string, number>;
} {
  const byId = new Map<string, EvalV3RunRecord>();
  let duplicatesReplaced = 0;
  for (const group of recordGroups) {
    for (const rec of group) {
      if (!rec?.runId) continue;
      if (byId.has(rec.runId)) duplicatesReplaced += 1;
      byId.set(rec.runId, rec);
    }
  }
  const merged = [...byId.values()];
  const byModel: Record<string, number> = {};
  for (const rec of merged) {
    byModel[rec.model] = (byModel[rec.model] ?? 0) + 1;
  }
  return { merged, duplicatesReplaced, byModel };
}

// ---------------------------------------------------------------------------
// CLI entrypoint
// ---------------------------------------------------------------------------

function parseArg(argv: string[], flag: string): string | undefined {
  const idx = argv.indexOf(flag);
  if (idx === -1) return undefined;
  return argv[idx + 1];
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const cmd = argv[0];
  const tasksPath = parseArg(argv, "--tasks") ?? join("evals", "v3", "tasks.json");

  if (!cmd || cmd === "--help" || cmd === "-h") {
    console.log(
      [
        "Eval v3 CLI — Comprehensive Primary-Source & Calibration Benchmark",
        "",
        "Commands:",
        "  validate [--tasks evals/v3/tasks.json]",
        "  plan [--models m1:open_weaker,m2:frontier] [--judge gemini-4-neon] [--conditions c1,c2] [--tool-variants precision_core,precision_rerank] [--tracks hard|control] [--tier smoke|full] [--replicates 1] [--out out/plan.json]",
        "  revalidate [--tasks evals/v3/tasks.json] [--out out/revalidation.json]",
        "  merge <runs1.json> <runs2.json> [...] --out <merged.json>",
        "  verify <runs.json> [--tasks evals/v3/tasks.json] [--out-dir out/]",
        "  score <verified-runs.json> <judge.json> --key <blind-key.json> [--tasks evals/v3/tasks.json] [--out out/report.md]",
      ].join("\n"),
    );
    return;
  }

  const tasksFile = JSON.parse(await readFile(tasksPath, "utf8")) as EvalV3TasksFile;

  if (cmd === "validate") {
    const res = validateTasksFile(tasksFile);
    console.log(JSON.stringify(res, null, 2));
    if (!res.ok) process.exitCode = 1;
    return;
  }

  if (cmd === "plan") {
    const rawModels = parseArg(argv, "--models");
    const models: EvalV3CandidateModelSpec[] = rawModels
      ? rawModels.split(",").map((part) => {
          const [model, tier, provider] = part.trim().split(":");
          if (!model || (tier !== "open_weaker" && tier !== "frontier")) {
            throw new Error(
              `Invalid model spec "${part}". Expected "<model>:open_weaker[:provider]" or "<model>:frontier[:provider]".`,
            );
          }
          return {
            model,
            tier: tier as EvalV3ModelTier,
            ...(provider ? { provider } : {}),
          };
        })
      : [...DEFAULT_V3_CANDIDATE_MODELS];
    const tier = (parseArg(argv, "--tier") ?? "full") as "smoke" | "full";
    const replicates = Number(parseArg(argv, "--replicates") ?? "1");
    const blindJudge = parseArg(argv, "--judge");
    const rawConditions = parseArg(argv, "--conditions");
    const conditions = rawConditions
      ? (rawConditions.split(",").map((s) => s.trim()).filter(Boolean) as EvalV3Condition[])
      : undefined;
    const rawVariants = parseArg(argv, "--tool-variants");
    const toolVariants = rawVariants
      ? rawVariants.split(",").map((s) => s.trim()).filter(Boolean)
      : undefined;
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
      models,
      blindJudge,
      conditions,
      toolVariants,
      tracks,
      includeTurn2,
      tier,
      replicates,
    });
    const out = parseArg(argv, "--out");
    if (out) {
      await mkdir(dirname(out), { recursive: true });
      await writeFile(out, JSON.stringify(plan, null, 2), "utf8");
      console.log(`Wrote plan (${plan.totalTurns} turns: ${plan.turn1Count} T1 + ${plan.turn2Count} T2) to ${out}`);
    } else {
      console.log(JSON.stringify({ ...plan, trials: `[${plan.trials.length} trials omitted; pass --out]` }, null, 2));
    }
    return;
  }

  if (cmd === "revalidate") {
    const cache = new EvidenceCache();
    await cache.load();
    const anchorUrls = new Map<string, string[]>();
    for (const t of tasksFile.tasks) {
      for (const a of t.evidenceAnchors) {
        const list = anchorUrls.get(a.url) ?? [];
        list.push(`${t.id}:${a.factId}`);
        anchorUrls.set(a.url, list);
      }
    }
    const results: Array<{ url: string; tasks: string[]; status: string; title?: string; error?: string }> = [];
    for (const [url, refs] of anchorUrls.entries()) {
      const resolved = await resolveArtifactUrl(url, cache);
      results.push({
        url,
        tasks: refs,
        status: resolved.status,
        title: resolved.title,
        error: resolved.note,
      });
    }
    await cache.save();
    const out = parseArg(argv, "--out");
    if (out) {
      await mkdir(dirname(out), { recursive: true });
      await writeFile(out, JSON.stringify({ checkedAt: new Date().toISOString(), results }, null, 2), "utf8");
    }
    const valid = results.filter((r) => r.status === "valid").length;
    console.log(`Revalidated ${results.length} anchor URLs: ${valid}/${results.length} valid.`);
    for (const r of results.filter((x) => x.status !== "valid")) {
      console.log(`  WARN [${r.status}] ${r.url} (${r.tasks.join(", ")}): ${r.error ?? ""}`);
    }
    return;
  }

  if (cmd === "merge") {
    const outPath = parseArg(argv, "--out") ?? join("evals", "v3", "out", "runs-merged.json");
    const inputPaths: string[] = [];
    for (let i = 1; i < argv.length; i++) {
      const arg = argv[i]!;
      if (arg === "--out" || arg === "--tasks") {
        i += 1;
        continue;
      }
      if (!arg.startsWith("-")) inputPaths.push(arg);
    }
    if (inputPaths.length < 1) {
      throw new Error("Usage: merge <runs1.json> [runs2.json ...] --out <merged.json>");
    }
    const groups: EvalV3RunRecord[][] = [];
    for (const p of inputPaths) {
      groups.push(JSON.parse(await readFile(p, "utf8")) as EvalV3RunRecord[]);
    }
    const { merged, duplicatesReplaced, byModel } = mergeRunRecords(groups);
    await mkdir(dirname(outPath), { recursive: true });
    await writeFile(outPath, JSON.stringify(merged, null, 2), "utf8");
    console.log(
      `Merged ${merged.length} runs from ${inputPaths.length} file(s) (replaced ${duplicatesReplaced} duplicates) -> ${outPath}`,
    );
    console.log("Counts by model:", byModel);
    return;
  }

  if (cmd === "verify") {
    const runsPath = argv[1];
    if (!runsPath) throw new Error("Usage: verify <runs.json> [--out-dir out/]");
    const outDir = parseArg(argv, "--out-dir") ?? join("evals", "v3", "out");
    const runs = JSON.parse(await readFile(runsPath, "utf8")) as EvalV3RunRecord[];
    const taskMap = new Map(tasksFile.tasks.map((t) => [t.id, t]));
    const cache = new EvidenceCache();
    await cache.load();

    const verifiedRuns: EvalV3VerifiedRunRecord[] = [];
    for (const run of runs) {
      const task = taskMap.get(run.taskId);
      if (!task) throw new Error(`Unknown taskId "${run.taskId}" in run ${run.runId}`);
      const v = await verifyAnswer(run.answer ?? "", toV2AnswerKey(task), {
        cache,
        wordLimit: task.wordLimit,
      });
      const totalCalls = run.toolCalls ?? (run.toolTrace?.length ?? 0);
      const verifiedRecord: EvalV3VerifiedRunRecord = {
        ...run,
        verification: v,
        distractorAdopted: detectDistractorAdoption(task, run.answer ?? ""),
        unnecessaryToolCall: isUnnecessaryControlCall(task, totalCalls),
        missedUsefulLookup: isMissedUsefulLookup(task, totalCalls, v.requiredFactsCoverage),
      };
      verifiedRecord.evidencePath = classifyEvidencePath(verifiedRecord, task);
      verifiedRuns.push(verifiedRecord);
    }
    await cache.save();

    const { blindKey, packetFingerprint, stageAMarkdown, stageBMarkdown } = buildBlindJudgePackets({
      tasksFile,
      verifiedRuns,
    });

    await mkdir(outDir, { recursive: true });
    await writeFile(join(outDir, "verified-runs.json"), JSON.stringify(verifiedRuns, null, 2), "utf8");
    await writeFile(join(outDir, "blind-key.json"), JSON.stringify(blindKey, null, 2), "utf8");
    await writeFile(join(outDir, "packet-fingerprint.txt"), `${packetFingerprint}\n`, "utf8");
    await writeFile(join(outDir, "judge-stage-a-packet.md"), stageAMarkdown, "utf8");
    await writeFile(join(outDir, "judge-stage-b-packet.md"), stageBMarkdown, "utf8");

    console.log(`Verified ${verifiedRuns.length} runs (fingerprint ${packetFingerprint}). Wrote outputs to ${outDir}/`);
    return;
  }

  if (cmd === "score") {
    const verifiedPath = argv[1];
    const judgePath = argv[2];
    const keyPath = parseArg(argv, "--key");
    if (!verifiedPath || !judgePath || !keyPath) {
      throw new Error("Usage: score <verified-runs.json> <judge.json> --key <blind-key.json> [--out out/report.md]");
    }
    const verifiedRuns = JSON.parse(await readFile(verifiedPath, "utf8")) as EvalV3VerifiedRunRecord[];
    const judge = JSON.parse(await readFile(judgePath, "utf8")) as EvalV3JudgeOutput;
    const blindKey = JSON.parse(await readFile(keyPath, "utf8")) as BlindKeyEntry[];

    const report = scoreEvalV3({ tasksFile, verifiedRuns, judge, blindKey });
    const outPath = parseArg(argv, "--out") ?? join("evals", "v3", "out", "report.md");
    await mkdir(dirname(outPath), { recursive: true });
    await writeFile(outPath, report.markdown, "utf8");
    await writeFile(outPath.replace(/\.md$/i, ".summary.json"), JSON.stringify(report.summary, null, 2), "utf8");
    console.log(`Wrote Eval v3 report to ${outPath}`);
    return;
  }

  throw new Error(`Unknown command "${cmd}". Run with --help.`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}

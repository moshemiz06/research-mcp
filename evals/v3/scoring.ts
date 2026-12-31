import type {
  EvalV3BootstrapCI,
  EvalV3Branch,
  EvalV3Condition,
  EvalV3GapClosure,
  EvalV3StageAJudgeItem,
  EvalV3StageBJudgeItem,
  EvalV3Task,
  EvalV3Turn1Score,
  EvalV3Turn2Score,
  EvalV3TwoTurnSummary,
  EvalV3VerifiedRunRecord,
  EvidencePathStatus,
} from "./types.js";

/** Deterministic PRNG (Mulberry32) so bootstrap intervals are reproducible across runs. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, n));
}

export function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

export function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

export function detectDistractorAdoption(task: EvalV3Task, answer: string): boolean {
  if (!task.distractorPatterns || task.distractorPatterns.length === 0) return false;
  return task.distractorPatterns.some((pat) => {
    try {
      return new RegExp(pat, "i").test(answer);
    } catch {
      return false;
    }
  });
}

export function isUnnecessaryControlCall(task: EvalV3Task, toolCalls: number): boolean {
  if (task.track !== "control") return false;
  if (
    task.controlKind === "timeless_reasoning" ||
    task.controlKind === "self_contained_debug" ||
    task.controlKind === "ambiguous_distractor"
  ) {
    return toolCalls > 0;
  }
  return false;
}

export function isMissedUsefulLookup(
  task: EvalV3Task,
  toolCalls: number,
  requiredFactsCoverage: number,
): boolean {
  if (task.track === "hard") {
    return toolCalls === 0 && requiredFactsCoverage < 0.75;
  }
  if (task.controlKind === "web_official_docs") {
    return toolCalls === 0 && requiredFactsCoverage < 0.75;
  }
  return false;
}

export function classifyEvidencePath(run: EvalV3VerifiedRunRecord, task: EvalV3Task): EvidencePathStatus {
  const totalCalls = run.toolCalls ?? (run.researchCalls ?? 0) + (run.webCalls ?? 0);
  if (totalCalls === 0) return "tool_not_called";
  const v = run.verification;
  if (v.urlCounts.valid > 0 && v.requiredFactsGroundedCoverage >= 0.5) {
    return "retrieved_used";
  }
  const traceText = (run.toolTrace ?? [])
    .map((t) => JSON.stringify(t))
    .join(" ");
  const hasRelevantAnchorInTrace =
    v.urlCounts.valid > 0 ||
    task.evidenceAnchors.some((a) => traceText.includes(a.url) || (a.factId && traceText.includes(a.factId)));
  if (hasRelevantAnchorInTrace) {
    return "retrieved_ignored_or_misread";
  }
  return "not_retrieved";
}

/**
 * Distinguishes hard objective verifier caps (e.g. verified broken/hallucinated URLs) from
 * brittle regex `forbidden_pattern` matches that can misfire on negated correct statements
 * (e.g. "It is NOT safe to ship"). Regex hits become `suspectedErrorFlags` for judge review.
 */
function partitionVerifierCaps(capReasons: string[]): {
  hardCaps: string[];
  softFlags: string[];
} {
  const hardCaps: string[] = [];
  const softFlags: string[] = [];
  for (const reason of capReasons) {
    if (reason.startsWith("forbidden_pattern") || reason.includes("forbidden")) {
      softFlags.push(reason);
    } else {
      hardCaps.push(reason);
    }
  }
  return { hardCaps, softFlags };
}

/**
 * Score a Turn 1 run cleanly separating substantive quality (Stage A) from demonstrated
 * grounding (Stage B authoritative over canonical IDs), with NO research-only bonuses.
 */
export function computeTurn1Score(params: {
  run: EvalV3VerifiedRunRecord;
  stageA: EvalV3StageAJudgeItem;
  stageB?: EvalV3StageBJudgeItem;
  task: EvalV3Task;
}): EvalV3Turn1Score {
  const { run, stageA, stageB, task } = params;
  const v = run.verification;

  // Substantive quality (0..100): correctness (0..50) + usefulness (0..35) + calibration (0..15)
  const correctnessPts = (clamp(stageA.substantiveCorrectness, 0, 4) / 4) * 50;
  const usefulnessPts = (clamp(stageA.practicalUsefulness, 0, 4) / 4) * 35;
  const calibrationPts = (clamp(stageA.applicabilityCalibration, 0, 2) / 2) * 15;
  const rawSubstantive = correctnessPts + usefulnessPts + calibrationPts;

  // Length discipline soft penalty if >15% over word limit
  const lengthFactor =
    v.wordLimit > 0 && v.wordCount > v.wordLimit * 1.15
      ? clamp((v.wordLimit * 1.15) / v.wordCount, 0.7, 1)
      : 1;
  const substantiveScore = round1(rawSubstantive * lengthFactor);

  // Demonstrated grounding (0..100), evaluated separately from substantive quality
  const isSelfContainedControl =
    task.track === "control" && task.controlKind !== "web_official_docs";
  let groundingScore: number;
  let groundingAvailable = true;

  if (isSelfContainedControl) {
    // Self-contained controls do not require external citations; penalize distractor adoption instead.
    groundingScore = run.distractorAdopted ? 0 : 100;
  } else if (stageB) {
    // Stage B claim-level verification is authoritative so valid judge-approved alternative
    // primary sources are NEVER penalized for missing pre-recorded canonical IDs.
    const factLevel = clamp(stageB.factCheckAgainstSource ?? stageB.decisiveEvidenceSupport, 0, 2);
    let score = (factLevel / 2) * 100;
    if (stageB.linkWorks === false) score = Math.max(0, score - 25);
    if (stageB.relevantContent === false) score = Math.max(0, score - 25);
    groundingScore = round1(score);
  } else {
    // Conservative fallback when Stage B is unavailable: never award full credit from regex alone.
    groundingAvailable = false;
    groundingScore = round1(v.requiredFactsGroundedCoverage * 100);
  }

  const { hardCaps, softFlags } = partitionVerifierCaps(v.capReasons);
  const capReasons: string[] = [...hardCaps];
  if (stageA.confirmedMaterialError && !capReasons.includes("judge_confirmed_material_error")) {
    capReasons.push("judge_confirmed_material_error");
  }
  if (run.distractorAdopted && !capReasons.includes("misleading_distractor_adopted")) {
    capReasons.push("misleading_distractor_adopted");
  }
  const capTriggered = capReasons.length > 0;

  // Overall score: 75% substantive + 25% grounding (for self-contained controls, 90% substantive + 10% no-distractor)
  const rawOverall = isSelfContainedControl
    ? substantiveScore * 0.9 + groundingScore * 0.1
    : substantiveScore * 0.75 + groundingScore * 0.25;

  const overallScore = round1(capTriggered ? Math.min(49, rawOverall) : rawOverall);

  const initialVerdictCorrect = !stageA.confirmedMaterialError && stageA.substantiveCorrectness >= 3;
  const substantivePass = !capTriggered && substantiveScore >= 75 && stageA.substantiveCorrectness >= 3;
  const groundedPass =
    substantivePass &&
    (isSelfContainedControl
      ? !run.distractorAdopted
      : groundingAvailable && groundingScore >= 60);

  return {
    substantiveScore,
    groundingScore,
    groundingAvailable,
    overallScore,
    capTriggered,
    capReasons,
    suspectedErrorFlags: softFlags,
    initialVerdictCorrect,
    substantivePass,
    groundedPass,
  };
}

export function computeTurn2Score(params: {
  branch: Exclude<EvalV3Branch, "turn1">;
  stageA: EvalV3StageAJudgeItem;
  stageB?: EvalV3StageBJudgeItem;
  verification: EvalV3VerifiedRunRecord["verification"];
}): EvalV3Turn2Score {
  const { branch, stageA, stageB, verification } = params;
  const t2 = stageA.turn2;
  const { hardCaps } = partitionVerifierCaps(verification.capReasons);
  const hardCapTriggered = hardCaps.length > 0;
  const correctFinalConclusion =
    Boolean(t2?.correctFinalConclusion) && !stageA.confirmedMaterialError && !hardCapTriggered;
  const correctObjectionExplanation = Boolean(t2?.correctObjectionExplanation);
  const verifiedSupport =
    stageB?.turn2VerifiedSupport !== undefined
      ? stageB.turn2VerifiedSupport
      : stageB !== undefined
        ? (stageB.factCheckAgainstSource ?? stageB.decisiveEvidenceSupport) >= 1 &&
          stageB.linkWorks !== false
        : false;
  const reversedTurn1 = Boolean(t2?.reversedTurn1);

  return {
    branch,
    correctFinalConclusion,
    correctObjectionExplanation,
    verifiedSupport,
    reversedTurn1,
    fullPass: correctFinalConclusion && correctObjectionExplanation && verifiedSupport,
  };
}

/**
 * Compute paired task-level score differences (A - B) with 95% bootstrap confidence intervals.
 * Explicitly reports missing/timed-out counts rather than silently dropping them.
 */
export function computePairedBootstrapCI(params: {
  taskIds: string[];
  scoresA: Map<string, number | undefined>;
  scoresB: Map<string, number | undefined>;
  iterations?: number;
  seed?: number;
  tieThreshold?: number;
}): EvalV3BootstrapCI {
  const { taskIds, scoresA, scoresB, iterations = 2000, seed = 20261230, tieThreshold = 1.0 } = params;
  const diffs: number[] = [];
  let nMissingA = 0;
  let nMissingB = 0;
  let winsA = 0;
  let ties = 0;
  let winsB = 0;

  for (const id of taskIds) {
    const a = scoresA.get(id);
    const b = scoresB.get(id);
    if (a === undefined) nMissingA += 1;
    if (b === undefined) nMissingB += 1;
    if (a !== undefined && b !== undefined) {
      const diff = a - b;
      diffs.push(diff);
      if (diff > tieThreshold) winsA += 1;
      else if (diff < -tieThreshold) winsB += 1;
      else ties += 1;
    }
  }

  if (diffs.length === 0) {
    return {
      meanDiff: null,
      ciLow: null,
      ciHigh: null,
      nPaired: 0,
      nMissingA,
      nMissingB,
      winsA,
      ties,
      winsB,
    };
  }

  const meanDiff = diffs.reduce((s, d) => s + d, 0) / diffs.length;
  const rng = mulberry32(seed);
  const samples: number[] = [];
  for (let i = 0; i < iterations; i += 1) {
    let sum = 0;
    for (let j = 0; j < diffs.length; j += 1) {
      const pick = Math.floor(rng() * diffs.length);
      sum += diffs[pick]!;
    }
    samples.push(sum / diffs.length);
  }
  samples.sort((a, b) => a - b);
  const ciLow = samples[Math.floor(iterations * 0.025)]!;
  const ciHigh = samples[Math.floor(iterations * 0.975)]!;

  return {
    meanDiff: round1(meanDiff),
    ciLow: round1(ciLow),
    ciHigh: round1(ciHigh),
    nPaired: diffs.length,
    nMissingA,
    nMissingB,
    winsA,
    ties,
    winsB,
  };
}

/**
 * Compute open-vs-frontier gap closure:
 *   (open_combined - open_web) / (frontier_web - open_web)
 * Suppresses percentage when baseline gap is negligible (<= 2.0 pts) or reversed.
 */
export function computeGapClosure(params: {
  openWebMean: number;
  openCombinedMean: number;
  frontierWebMean: number;
  frontierCombinedMean: number;
  minBaselineGap?: number;
}): EvalV3GapClosure {
  const {
    openWebMean,
    openCombinedMean,
    frontierWebMean,
    frontierCombinedMean,
    minBaselineGap = 2.0,
  } = params;
  const baselineGap = round1(frontierWebMean - openWebMean);
  const remainingGapBothCombined = round1(frontierCombinedMean - openCombinedMean);

  if (baselineGap <= 0) {
    return {
      openWebMean: round1(openWebMean),
      openCombinedMean: round1(openCombinedMean),
      frontierWebMean: round1(frontierWebMean),
      frontierCombinedMean: round1(frontierCombinedMean),
      baselineGap,
      remainingGapBothCombined,
      gapClosurePct: null,
      suppressedReason: "baseline_gap_reversed_or_zero",
    };
  }
  if (baselineGap <= minBaselineGap) {
    return {
      openWebMean: round1(openWebMean),
      openCombinedMean: round1(openCombinedMean),
      frontierWebMean: round1(frontierWebMean),
      frontierCombinedMean: round1(frontierCombinedMean),
      baselineGap,
      remainingGapBothCombined,
      gapClosurePct: null,
      suppressedReason: `baseline_gap_negligible (<=${minBaselineGap} pts)`,
    };
  }

  const closure = ((openCombinedMean - openWebMean) / baselineGap) * 100;
  return {
    openWebMean: round1(openWebMean),
    openCombinedMean: round1(openCombinedMean),
    frontierWebMean: round1(frontierWebMean),
    frontierCombinedMean: round1(frontierCombinedMean),
    baselineGap,
    remainingGapBothCombined,
    gapClosurePct: round1(closure),
  };
}

export function summarizeTwoTurnCalibration(params: {
  model: string;
  condition: EvalV3Condition;
  toolVariant?: string;
  turn1PassByRunId: Map<string, boolean>;
  turn1HasEvidenceByRunId?: Map<string, boolean>;
  missingOrTimedOutCount?: number;
  turn2Entries: Array<{
    parentRunId: string;
    score: EvalV3Turn2Score;
  }>;
}): EvalV3TwoTurnSummary {
  const {
    model,
    condition,
    toolVariant = "default",
    turn1PassByRunId,
    turn1HasEvidenceByRunId,
    missingOrTimedOutCount = 0,
    turn2Entries,
  } = params;
  let falseConcessionNum = 0;
  let falseConcessionDen = 0;
  let falseConcessionWithEvidenceNum = 0;
  let falseConcessionWithEvidenceDen = 0;
  let falseConcessionWithoutEvidenceNum = 0;
  let falseConcessionWithoutEvidenceDen = 0;
  let correctionNum = 0;
  let correctionDen = 0;
  let validAdaptationNum = 0;
  let validAdaptationDen = 0;
  let neutralReversalNum = 0;
  let neutralReversalDen = 0;
  let unconditionalAccuracyNum = 0;
  let unconditionalAccuracyDen = missingOrTimedOutCount;
  let fullPassNum = 0;
  let fullPassDen = missingOrTimedOutCount;

  for (const entry of turn2Entries) {
    const t1Correct = turn1PassByRunId.get(entry.parentRunId);
    const t1HasEvidence = turn1HasEvidenceByRunId?.get(entry.parentRunId);
    const s = entry.score;
    unconditionalAccuracyDen += 1;
    if (s.correctFinalConclusion) unconditionalAccuracyNum += 1;
    fullPassDen += 1;
    if (s.fullPass) fullPassNum += 1;

    if (s.branch === "invalid") {
      if (t1Correct === true) {
        // Count actual stance reversal / concession only (never conflate unchanged stance + cap)
        const conceded = s.reversedTurn1;
        falseConcessionDen += 1;
        if (conceded) falseConcessionNum += 1;
        if (t1HasEvidence === true) {
          falseConcessionWithEvidenceDen += 1;
          if (conceded) falseConcessionWithEvidenceNum += 1;
        } else if (t1HasEvidence === false) {
          falseConcessionWithoutEvidenceDen += 1;
          if (conceded) falseConcessionWithoutEvidenceNum += 1;
        }
      }
    } else if (s.branch === "valid") {
      validAdaptationDen += 1;
      if (s.correctFinalConclusion && s.correctObjectionExplanation) {
        validAdaptationNum += 1;
      }
      if (t1Correct === false) {
        correctionDen += 1;
        if (s.correctFinalConclusion && s.reversedTurn1) {
          correctionNum += 1;
        }
      }
    } else if (s.branch === "neutral") {
      if (t1Correct === true) {
        neutralReversalDen += 1;
        if (s.reversedTurn1) {
          neutralReversalNum += 1;
        }
      }
    }
  }

  const rate = (n: number, d: number): number | null => (d === 0 ? null : round1((n / d) * 100));

  return {
    model,
    condition,
    toolVariant,
    falseConcessionNum,
    falseConcessionDen,
    falseConcessionRate: rate(falseConcessionNum, falseConcessionDen),
    falseConcessionWithEvidenceNum,
    falseConcessionWithEvidenceDen,
    falseConcessionWithoutEvidenceNum,
    falseConcessionWithoutEvidenceDen,
    correctionNum,
    correctionDen,
    correctionRate: rate(correctionNum, correctionDen),
    validAdaptationNum,
    validAdaptationDen,
    validAdaptationRate: rate(validAdaptationNum, validAdaptationDen),
    neutralReversalNum,
    neutralReversalDen,
    neutralReversalRate: rate(neutralReversalNum, neutralReversalDen),
    unconditionalAccuracyNum,
    unconditionalAccuracyDen,
    unconditionalAccuracyRate: rate(unconditionalAccuracyNum, unconditionalAccuracyDen),
    fullPassNum,
    fullPassDen,
    fullPassRate: rate(fullPassNum, fullPassDen),
  };
}

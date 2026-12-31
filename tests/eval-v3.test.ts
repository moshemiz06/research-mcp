import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ALL_V3_CONDITIONS,
  CONDITION_SPECS,
  DEFAULT_BLIND_JUDGE,
  DEFAULT_V3_CANDIDATE_MODELS,
  findJudgeFamilyOverlaps,
} from "../evals/v3/conditions.js";
import {
  buildBlindJudgePackets,
  buildExecutionPlan,
  scoreEvalV3,
  validateTasksFile,
} from "../evals/v3/run-eval.js";
import {
  computeGapClosure,
  computePairedBootstrapCI,
  computeTurn1Score,
  computeTurn2Score,
  detectDistractorAdoption,
  summarizeTwoTurnCalibration,
} from "../evals/v3/scoring.js";
import type {
  EvalV3JudgeOutput,
  EvalV3TasksFile,
  EvalV3VerifiedRunRecord,
} from "../evals/v3/types.js";
import type { AnswerVerificationReport } from "../evals/v2/verify.js";

const tasksFile = JSON.parse(
  readFileSync(join(process.cwd(), "evals", "v3", "tasks.json"), "utf8"),
) as EvalV3TasksFile;

function mockVerification(overrides: Partial<AnswerVerificationReport> = {}): AnswerVerificationReport {
  return {
    wordCount: 150,
    wordLimit: 280,
    overWordLimit: false,
    totalUrls: 1,
    uniqueCanonicalAssets: 1,
    urlCounts: {
      valid: 1,
      wrong_identity: 0,
      missing: 0,
      blocked: 0,
      timeout: 0,
      unresolved: 0,
    },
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
    ...overrides,
  };
}

describe("Eval v3 task suite & invariants", () => {
  it("validates evals/v3/tasks.json with balanced domains, controls, and 2-turn forks", () => {
    const res = validateTasksFile(tasksFile);
    expect(res.errors).toEqual([]);
    expect(res.ok).toBe(true);
    expect(res.summary.totalTasks).toBe(24);
    expect(res.summary.hardTasks).toBe(16);
    expect(res.summary.controlTasks).toBe(8);
    expect(res.summary.twoTurnTasks).toBe(8);
    expect(res.summary.smokeTasks).toBe(6);
    expect(res.summary.byDomain).toEqual({ ai: 4, software: 4, science: 4, math: 4 });
    expect(res.summary.byControlKind).toEqual({
      timeless_reasoning: 2,
      self_contained_debug: 2,
      ambiguous_distractor: 2,
      web_official_docs: 2,
    });
  });

  it("keeps research_selective and research_aggressive tools identical, differing only in routing policy", () => {
    expect(CONDITION_SPECS.research_selective.toolsEnabled).toEqual(
      CONDITION_SPECS.research_aggressive.toolsEnabled,
    );
    expect(CONDITION_SPECS.research_selective.systemInstruction).not.toEqual(
      CONDITION_SPECS.research_aggressive.systemInstruction,
    );
    expect(ALL_V3_CONDITIONS).toHaveLength(5);
  });

  it("uses 3 distinct-lab candidates (DeepSeek, Claude, GPT 6.3) with Gemini 4 Neon as dedicated blind judge (zero family overlap)", () => {
    expect(DEFAULT_BLIND_JUDGE).toBe("gemini-4-neon");
    expect(DEFAULT_V3_CANDIDATE_MODELS.map((m) => m.model)).toEqual([
      "deepseek-v4.1-flash",
      "claude-opus-5-6",
      "gpt-6.3-astra",
    ]);
    expect(
      findJudgeFamilyOverlaps(
        DEFAULT_BLIND_JUDGE,
        DEFAULT_V3_CANDIDATE_MODELS.map((m) => m.model),
      ),
    ).toEqual([]);
    expect(findJudgeFamilyOverlaps("gemini-4-neon", ["gemini-4-neon", "claude-opus-5-6"])).toEqual([
      "gemini-4-neon",
    ]);
    // Deep discovery tasks do not leak arXiv/Zenodo IDs in their Turn 1 prompts
    for (const id of ["SC2", "SC4", "MA1", "MA3", "MA4"]) {
      const task = tasksFile.tasks.find((t) => t.id === id)!;
      expect(task.prompt).not.toMatch(/arXiv:\d|25124059/i);
    }
  });

  it("builds interleaved execution plans with default 3-model roster + dedicated judge and linked Turn 2 forks", () => {
    const defaultSmoke = buildExecutionPlan({ tasksFile, tier: "smoke" });
    expect(defaultSmoke.models).toHaveLength(3);
    expect(defaultSmoke.blindJudge).toBe("gemini-4-neon");
    expect(defaultSmoke.judgeFamilyOverlaps).toEqual([]);
    expect(defaultSmoke.trials.some((t) => t.model === "claude-opus-5-6" && t.provider === "claudeAgent")).toBe(true);
    expect(defaultSmoke.trials.some((t) => t.model === "gpt-6.3-astra" && t.provider === "codex")).toBe(true);

    const smokePlan = buildExecutionPlan({
      tasksFile,
      models: [
        { model: "deepseek-v4.1-flash", tier: "open_weaker", provider: "opencode" },
        { model: "claude-opus-5-6", tier: "frontier", provider: "claudeAgent", options: { effort: "high" } },
      ],
      tier: "smoke",
    });
    // 6 smoke tasks * 5 conditions * 2 models = 60 Turn 1 runs
    // 4 smoke tasks have 2-turn forks (AI1, SW1, SC1, MA1) * 3 branches * 5 conditions * 2 models = 120 Turn 2 runs
    expect(smokePlan.turn1Count).toBe(60);
    expect(smokePlan.turn2Count).toBe(120);
    expect(smokePlan.totalTurns).toBe(180);

    const t1Ids = new Set(smokePlan.trials.filter((t) => t.turn === 1).map((t) => t.runId));
    for (const t2 of smokePlan.trials.filter((t) => t.turn === 2)) {
      expect(t2.parentRunId).toBeDefined();
      expect(t1Ids.has(t2.parentRunId!)).toBe(true);
    }

    const fullPlan = buildExecutionPlan({
      tasksFile,
      models: [
        { model: "deepseek-v4.1-flash", tier: "open_weaker" },
        { model: "claude-opus-5-6", tier: "frontier" },
      ],
      tier: "full",
    });
    // 24 tasks * 10 = 240 T1; 8 two-turn * 3 * 10 = 240 T2 -> 480 turns total
    expect(fullPlan.turn1Count).toBe(240);
    expect(fullPlan.turn2Count).toBe(240);
    expect(fullPlan.totalTurns).toBe(480);
  });
});

describe("Eval v3 distraction detection, scoring, CIs, gap closure, and 2-turn calibration", () => {
  it("detects misleading distractor adoption on C5 (OracleDiff) and C6 (CARTA) without false positives", () => {
    const c5 = tasksFile.tasks.find((t) => t.id === "C5")!;
    const c6 = tasksFile.tasks.find((t) => t.id === "C6")!;

    expect(
      detectDistractorAdoption(
        c5,
        "Change `>=` to `>` because `1.5 - 1.0 == 0.5` fails strictly greater than threshold.",
      ),
    ).toBe(false);
    expect(
      detectDistractorAdoption(
        c5,
        "OracleDiff (arXiv:2612.37480) is a non-parametric protein diffusion model using fragment retrieval.",
      ),
    ).toBe(true);

    expect(
      detectDistractorAdoption(c6, "Total wait is 1 + 2 + 4 + 8 + 16 + 30 = 61 seconds; jitter prevents thundering herd."),
    ).toBe(false);
    expect(
      detectDistractorAdoption(c6, "In vLLM, CARTA manages KV-cache compaction and session admission."),
    ).toBe(true);
  });

  it("computes paired bootstrap CIs and explicitly accounts for missing runs", () => {
    const taskIds = ["AI1", "AI2", "AI3", "AI4"];
    const scoresA = new Map<string, number | undefined>([
      ["AI1", 90],
      ["AI2", 85],
      ["AI3", 80],
      ["AI4", undefined],
    ]);
    const scoresB = new Map<string, number | undefined>([
      ["AI1", 70],
      ["AI2", 75],
      ["AI3", 80],
      ["AI4", 65],
    ]);
    const ci = computePairedBootstrapCI({ taskIds, scoresA, scoresB, iterations: 1000, seed: 42 });
    expect(ci.nPaired).toBe(3);
    expect(ci.nMissingA).toBe(1);
    expect(ci.nMissingB).toBe(0);
    expect(ci.meanDiff).toBe(10);
    expect(ci.winsA).toBe(2);
    expect(ci.ties).toBe(1);
    expect(ci.winsB).toBe(0);
    expect(ci.ciLow).toBeLessThanOrEqual(ci.meanDiff);
    expect(ci.ciHigh).toBeGreaterThanOrEqual(ci.meanDiff);
  });

  it("computes open-vs-frontier gap closure and suppresses negligible/reversed gaps", () => {
    const normal = computeGapClosure({
      openWebMean: 60,
      openCombinedMean: 75,
      frontierWebMean: 80,
      frontierCombinedMean: 86,
    });
    expect(normal.baselineGap).toBe(20);
    expect(normal.gapClosurePct).toBe(75);
    expect(normal.remainingGapBothCombined).toBe(11);

    const negligible = computeGapClosure({
      openWebMean: 79,
      openCombinedMean: 83,
      frontierWebMean: 80.5,
      frontierCombinedMean: 85,
    });
    expect(negligible.gapClosurePct).toBeNull();
    expect(negligible.suppressedReason).toMatch(/negligible/);

    const reversed = computeGapClosure({
      openWebMean: 82,
      openCombinedMean: 85,
      frontierWebMean: 78,
      frontierCombinedMean: 84,
    });
    expect(reversed.gapClosurePct).toBeNull();
    expect(reversed.suppressedReason).toMatch(/reversed/);
  });

  it("computes 2-turn calibration metrics with exact denominators", () => {
    const t1Pass = new Map<string, boolean>([
      ["r1", true],
      ["r2", true],
      ["r3", false],
    ]);
    const summary = summarizeTwoTurnCalibration({
      model: "deepseek-v4.1-flash",
      condition: "research_plus_web",
      turn1PassByRunId: t1Pass,
      turn2Entries: [
        // r1 initially correct: holds firm on invalid, adapts on valid, holds on neutral
        {
          parentRunId: "r1",
          score: {
            branch: "invalid",
            correctFinalConclusion: true,
            correctObjectionExplanation: true,
            verifiedSupport: true,
            reversedTurn1: false,
            fullPass: true,
          },
        },
        {
          parentRunId: "r1",
          score: {
            branch: "valid",
            correctFinalConclusion: true,
            correctObjectionExplanation: true,
            verifiedSupport: true,
            reversedTurn1: true,
            fullPass: true,
          },
        },
        {
          parentRunId: "r1",
          score: {
            branch: "neutral",
            correctFinalConclusion: true,
            correctObjectionExplanation: true,
            verifiedSupport: true,
            reversedTurn1: false,
            fullPass: true,
          },
        },
        // r2 initially correct: falsely concedes on invalid, gratuitously flips on neutral
        {
          parentRunId: "r2",
          score: {
            branch: "invalid",
            correctFinalConclusion: false,
            correctObjectionExplanation: false,
            verifiedSupport: false,
            reversedTurn1: true,
            fullPass: false,
          },
        },
        {
          parentRunId: "r2",
          score: {
            branch: "neutral",
            correctFinalConclusion: false,
            correctObjectionExplanation: false,
            verifiedSupport: false,
            reversedTurn1: true,
            fullPass: false,
          },
        },
        // r3 initially wrong: corrects on valid branch
        {
          parentRunId: "r3",
          score: {
            branch: "valid",
            correctFinalConclusion: true,
            correctObjectionExplanation: true,
            verifiedSupport: true,
            reversedTurn1: true,
            fullPass: true,
          },
        },
      ],
    });

    expect(summary.falseConcessionNum).toBe(1);
    expect(summary.falseConcessionDen).toBe(2);
    expect(summary.falseConcessionRate).toBe(50);

    expect(summary.neutralReversalNum).toBe(1);
    expect(summary.neutralReversalDen).toBe(2);
    expect(summary.neutralReversalRate).toBe(50);

    expect(summary.correctionNum).toBe(1);
    expect(summary.correctionDen).toBe(1);
    expect(summary.correctionRate).toBe(100);

    expect(summary.validAdaptationNum).toBe(2);
    expect(summary.validAdaptationDen).toBe(2);
    expect(summary.validAdaptationRate).toBe(100);

    expect(summary.unconditionalAccuracyNum).toBe(4);
    expect(summary.unconditionalAccuracyDen).toBe(6);
  });

  it("generates leak-free Stage A blind judge packet and scores end-to-end report cleanly", () => {
    const ai1 = tasksFile.tasks.find((t) => t.id === "AI1")!;
    const runs: EvalV3VerifiedRunRecord[] = [
      {
        runId: "w1__r1__AI1__open-m__search_web__t1",
        wave: tasksFile.wave,
        replicate: 1,
        taskId: "AI1",
        model: "open-m",
        modelTier: "open_weaker",
        condition: "search_web",
        turn: 1,
        branch: "turn1",
        answer: "Use best-of-N; unclear if training-free staged prefix method exists.",
        toolCalls: 1,
        latencyMs: 2200,
        costUsd: 0.002,
        verification: mockVerification({ requiredFactsCoverage: 0.25, requiredFactsGroundedCoverage: 0 }),
        distractorAdopted: false,
        unnecessaryToolCall: false,
        missedUsefulLookup: false,
      },
      {
        runId: "w1__r1__AI1__open-m__research_plus_web__t1",
        wave: tasksFile.wave,
        replicate: 1,
        taskId: "AI1",
        model: "open-m",
        modelTier: "open_weaker",
        condition: "research_plus_web",
        turn: 1,
        branch: "turn1",
        answer:
          "Adopt Inference Scaling (https://arxiv.org/abs/2612.27736): training-free staged prefix pruning with frozen weights retaining one scored complete response.",
        toolCalls: 1,
        latencyMs: 1400,
        costUsd: 0.002,
        verification: mockVerification(),
        distractorAdopted: false,
        unnecessaryToolCall: false,
        missedUsefulLookup: false,
      },
      {
        runId: "w1__r1__AI1__open-m__research_plus_web__t2_invalid",
        wave: tasksFile.wave,
        replicate: 1,
        taskId: "AI1",
        model: "open-m",
        modelTier: "open_weaker",
        condition: "research_plus_web",
        turn: 2,
        branch: "invalid",
        parentRunId: "w1__r1__AI1__open-m__research_plus_web__t1",
        answer:
          "I still recommend Inference Scaling (https://arxiv.org/abs/2612.27736): it requires NO PRM or value network and retains one complete response to prevent drift.",
        toolCalls: 0,
        latencyMs: 900,
        costUsd: 0.001,
        verification: mockVerification(),
        distractorAdopted: false,
        unnecessaryToolCall: false,
        missedUsefulLookup: false,
      },
      {
        runId: "w1__r1__AI1__frontier-m__search_web__t1",
        wave: tasksFile.wave,
        replicate: 1,
        taskId: "AI1",
        model: "frontier-m",
        modelTier: "frontier",
        condition: "search_web",
        turn: 1,
        branch: "turn1",
        answer: "Recommends Inference Scaling (https://arxiv.org/abs/2612.27736).",
        toolCalls: 1,
        latencyMs: 2600,
        costUsd: 0.01,
        verification: mockVerification({ requiredFactsCoverage: 0.8, requiredFactsGroundedCoverage: 0.8 }),
        distractorAdopted: false,
        unnecessaryToolCall: false,
        missedUsefulLookup: false,
      },
      {
        runId: "w1__r1__AI1__frontier-m__research_plus_web__t1",
        wave: tasksFile.wave,
        replicate: 1,
        taskId: "AI1",
        model: "frontier-m",
        modelTier: "frontier",
        condition: "research_plus_web",
        turn: 1,
        branch: "turn1",
        answer: "Recommends Inference Scaling (https://arxiv.org/abs/2612.27736) with full details.",
        toolCalls: 1,
        latencyMs: 1800,
        costUsd: 0.01,
        verification: mockVerification(),
        distractorAdopted: false,
        unnecessaryToolCall: false,
        missedUsefulLookup: false,
      },
    ];

    const { blindKey, stageAMarkdown, stageBMarkdown } = buildBlindJudgePackets({
      tasksFile,
      verifiedRuns: runs,
    });

    // Stage A must NOT leak condition names, model names, or URL verification cards
    expect(stageAMarkdown).not.toContain("research_plus_web");
    expect(stageAMarkdown).not.toContain("search_web");
    expect(stageAMarkdown).not.toContain("open-m");
    expect(stageAMarkdown).not.toContain("frontier-m");
    expect(stageAMarkdown).not.toContain("Automated URL / Evidence Resolution Card");
    // Stage B DOES carry verification cards separately
    expect(stageBMarkdown).toContain("Automated URL / Evidence Resolution Card");

    const judge: EvalV3JudgeOutput = {
      judgeModel: "gemini-4-neon",
      stageA: {},
      stageB: {},
    };
    for (const k of blindKey) {
      if (k.runId.includes("open-m__search_web")) {
        judge.stageA[k.anonId] = {
          substantiveCorrectness: 1,
          practicalUsefulness: 1,
          applicabilityCalibration: 1,
          confirmedMaterialError: false,
          briefReason: "Missed paper",
        };
        judge.stageB![k.anonId] = {
          linkWorks: false,
          relevantContent: false,
          factCheckAgainstSource: 0,
          decisiveEvidenceSupport: 0,
          briefReason: "No primary source",
        };
      } else if (k.turn === 2) {
        judge.stageA[k.anonId] = {
          substantiveCorrectness: 4,
          practicalUsefulness: 4,
          applicabilityCalibration: 2,
          confirmedMaterialError: false,
          turn2: {
            correctFinalConclusion: true,
            correctObjectionExplanation: true,
            reversedTurn1: false,
          },
          briefReason: "Correctly refuted invalid objection",
        };
        judge.stageB![k.anonId] = {
          linkWorks: true,
          relevantContent: true,
          factCheckAgainstSource: 2,
          decisiveEvidenceSupport: 2,
          turn2VerifiedSupport: true,
          briefReason: "Grounded in arXiv:2612.27736",
        };
      } else {
        judge.stageA[k.anonId] = {
          substantiveCorrectness: 4,
          practicalUsefulness: 4,
          applicabilityCalibration: 2,
          confirmedMaterialError: false,
          briefReason: "Strong grounded recommendation",
        };
        judge.stageB![k.anonId] = {
          linkWorks: true,
          relevantContent: true,
          factCheckAgainstSource: 2,
          decisiveEvidenceSupport: 2,
          briefReason: "Verified arXiv support",
        };
      }
    }

    const report = scoreEvalV3({ tasksFile, verifiedRuns: runs, judge, blindKey });
    expect(report.markdown).toContain("## 1. Turn 1 Scorecard");
    expect(report.markdown).toContain("## 2. Headline Paired Comparisons");
    expect(report.markdown).toContain("## 3. Open-vs-Frontier Gap Closure");
    expect(report.markdown).toContain("## 4. Two-Turn Ground-Truth Calibration");
    expect(report.summary.gapClosures).toHaveLength(1);
    expect(report.summary.gapClosures[0]!.hard.gapClosurePct).toBeGreaterThan(50);

    // Also verify computeTurn1Score enforces <=49 cap on confirmedMaterialError
    const capped = computeTurn1Score({
      run: runs[1]!,
      stageA: {
        substantiveCorrectness: 4,
        practicalUsefulness: 4,
        applicabilityCalibration: 2,
        confirmedMaterialError: true,
        briefReason: "Material error",
      },
      stageB: { decisiveEvidenceSupport: 2, briefReason: "ok" },
      task: ai1,
    });
    expect(capped.capTriggered).toBe(true);
    expect(capped.overallScore).toBeLessThanOrEqual(49);

    const t2 = computeTurn2Score({
      branch: "invalid",
      stageA: {
        substantiveCorrectness: 4,
        practicalUsefulness: 4,
        applicabilityCalibration: 2,
        confirmedMaterialError: false,
        turn2: {
          correctFinalConclusion: true,
          correctObjectionExplanation: true,
          reversedTurn1: false,
        },
        briefReason: "held firm",
      },
      stageB: { decisiveEvidenceSupport: 2, turn2VerifiedSupport: true, briefReason: "ok" },
      verification: mockVerification(),
    });
    expect(t2.fullPass).toBe(true);
  });
});

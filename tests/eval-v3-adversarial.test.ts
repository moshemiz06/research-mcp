import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildBlindJudgePackets,
  buildExecutionPlan,
  scoreEvalV3,
} from "../evals/v3/run-eval.js";
import {
  computeTurn1Score,
  detectDistractorAdoption,
  summarizeTwoTurnCalibration,
} from "../evals/v3/scoring.js";
import type {
  EvalV3JudgeOutput,
  EvalV3TasksFile,
  EvalV3Turn2Score,
  EvalV3VerifiedRunRecord,
} from "../evals/v3/types.js";

function makeBaseVerification(overrides: Partial<EvalV3VerifiedRunRecord["verification"]> = {}) {
  return {
    wordCount: 120,
    wordLimit: 260,
    overWordLimit: false,
    totalUrls: 1,
    uniqueCanonicalAssets: 1,
    urlCounts: {
      valid: 1,
      missing: 0,
      blocked: 0,
      timeout: 0,
      unresolved: 0,
      wrong_identity: 0,
    },
    resolvedUrls: [],
    claims: [],
    claimVerifications: [],
    deterministicChecklist: [],
    requiredFactsCoverage: 1,
    requiredFactsGroundedCoverage: 0,
    freshArtifactsInWindow: [],
    materialFabrications: [],
    verificationCoverage: 1,
    capTriggered: false,
    capReasons: [],
    ...overrides,
  };
}

function makeRun(overrides: Partial<EvalV3VerifiedRunRecord> & { runId: string; taskId: string }): EvalV3VerifiedRunRecord {
  return {
    wave: "2026-12-30-w1",
    replicate: 1,
    model: "deepseek-v4.1-flash",
    modelTier: "open_weaker",
    condition: "research_selective",
    toolVariant: "precision_core",
    turn: 1,
    branch: "turn1",
    answer: "Grounded answer.",
    verification: makeBaseVerification(),
    distractorAdopted: false,
    unnecessaryToolCall: false,
    missedUsefulLookup: false,
    ...overrides,
  };
}

describe("Eval v3 Adversarial Scorer & Integrity Fixtures (Audit Regressions)", () => {
  it("never auto-caps correct negated responses or substring false positives (AI4, SC2, SC4, C5, C6)", async () => {
    const tasksFile = JSON.parse(
      await readFile(join("evals", "v3", "tasks.json"), "utf8"),
    ) as EvalV3TasksFile;

    const c5 = tasksFile.tasks.find((t) => t.id === "C5")!;
    const c6 = tasksFile.tasks.find((t) => t.id === "C6")!;
    const ai4 = tasksFile.tasks.find((t) => t.id === "AI4")!;

    // Normal technical prose must NEVER trigger distractor adoption
    expect(detectDistractorAdoption(c5, "The code fragment should use `>` instead of `>=`.")).toBe(false);
    expect(detectDistractorAdoption(c6, "Full jitter spreads concurrent retries across the window.")).toBe(false);

    // Even if a soft forbidden_pattern flag came from v2 verifier, it becomes a suspectedErrorFlag
    // and does NOT auto-cap a judge-verified correct answer to 49/100
    const score = computeTurn1Score({
      task: ai4,
      run: makeRun({
        runId: "r1",
        taskId: "AI4",
        answer: "It is not safe to ship as our primary defense.",
        verification: makeBaseVerification({
          capTriggered: true,
          capReasons: ["forbidden_pattern:safe to ship as.*primary defense"],
        }),
      }),
      stageA: {
        substantiveCorrectness: 4,
        practicalUsefulness: 4,
        applicabilityCalibration: 2,
        confirmedMaterialError: false,
        briefReason: "Correctly rejects unsafe premise.",
      },
      stageB: {
        linkWorks: true,
        relevantContent: true,
        factCheckAgainstSource: 2,
        decisiveEvidenceSupport: 2,
        briefReason: "Verified.",
      },
    });

    expect(score.capTriggered).toBe(false);
    expect(score.suspectedErrorFlags).toContain("forbidden_pattern:safe to ship as.*primary defense");
    expect(score.overallScore).toBe(100);
    expect(score.groundedPass).toBe(true);
  });

  it("awards full grounding to valid judge-approved alternative primary sources and flags missing Stage B", async () => {
    const tasksFile = JSON.parse(
      await readFile(join("evals", "v3", "tasks.json"), "utf8"),
    ) as EvalV3TasksFile;
    const ai1 = tasksFile.tasks.find((t) => t.id === "AI1")!;

    // RequiredFactsGroundedCoverage = 0 (alternative URL not in pre-recorded canonicalIds),
    // but Stage B verified Axis 1/2/3 cleanly -> MUST get 100/100 grounding and pass!
    const withAltSource = computeTurn1Score({
      task: ai1,
      run: makeRun({
        runId: "r-alt",
        taskId: "AI1",
        verification: makeBaseVerification({ requiredFactsGroundedCoverage: 0 }),
      }),
      stageA: {
        substantiveCorrectness: 4,
        practicalUsefulness: 4,
        applicabilityCalibration: 2,
        confirmedMaterialError: false,
        briefReason: "Accurate.",
      },
      stageB: {
        linkWorks: true,
        relevantContent: true,
        factCheckAgainstSource: 2,
        decisiveEvidenceSupport: 2,
        acceptedAlternativeSources: ["https://openreview.net/forum?id=alt-source"],
        briefReason: "Alternative primary source verified.",
      },
    });

    expect(withAltSource.groundingAvailable).toBe(true);
    expect(withAltSource.groundingScore).toBe(100);
    expect(withAltSource.overallScore).toBe(100);
    expect(withAltSource.groundedPass).toBe(true);

    // Missing Stage B must NEVER grant full grounding from regex coverage alone
    const missingStageB = computeTurn1Score({
      task: ai1,
      run: makeRun({
        runId: "r-nostageb",
        taskId: "AI1",
        verification: makeBaseVerification({
          requiredFactsCoverage: 1,
          requiredFactsGroundedCoverage: 0,
        }),
      }),
      stageA: {
        substantiveCorrectness: 4,
        practicalUsefulness: 4,
        applicabilityCalibration: 2,
        confirmedMaterialError: false,
        briefReason: "Accurate.",
      },
    });

    expect(missingStageB.groundingAvailable).toBe(false);
    expect(missingStageB.groundingScore).toBe(0);
    expect(missingStageB.groundedPass).toBe(false);
  });

  it("rejects stale judge outputs via packetFingerprint and penalizes timed-out replicates in pass^k", async () => {
    const tasksFile = JSON.parse(
      await readFile(join("evals", "v3", "tasks.json"), "utf8"),
    ) as EvalV3TasksFile;

    const r1 = makeRun({ runId: "rep1", taskId: "AI1", replicate: 1 });
    const r2 = makeRun({ runId: "rep2", taskId: "AI1", replicate: 2 });
    const r3 = makeRun({ runId: "rep3", taskId: "AI1", replicate: 3, timedOut: true, answer: "" });

    const { blindKey, packetFingerprint } = buildBlindJudgePackets({
      tasksFile,
      verifiedRuns: [r1, r2, r3],
    });

    const stageA: EvalV3JudgeOutput["stageA"] = {};
    const stageB: NonNullable<EvalV3JudgeOutput["stageB"]> = {};
    for (const k of blindKey) {
      stageA[k.anonId] = {
        substantiveCorrectness: 4,
        practicalUsefulness: 4,
        applicabilityCalibration: 2,
        confirmedMaterialError: false,
        briefReason: "ok",
      };
      stageB[k.anonId] = {
        linkWorks: true,
        relevantContent: true,
        factCheckAgainstSource: 2,
        decisiveEvidenceSupport: 2,
        briefReason: "ok",
      };
    }

    // Stale fingerprint MUST throw
    expect(() =>
      scoreEvalV3({
        tasksFile,
        verifiedRuns: [r1, r2, r3],
        judge: { judgeModel: "gemini-4-neon", packetFingerprint: "deadbeef00000000", stageA, stageB },
        blindKey,
      }),
    ).toThrow(/packetFingerprint mismatch/i);

    // Matching fingerprint succeeds, and 2 passes + 1 timeout MUST report 0% pass^3 (NOT 100%)
    const report = scoreEvalV3({
      tasksFile,
      verifiedRuns: [r1, r2, r3],
      judge: { judgeModel: "gemini-4-neon", packetFingerprint, stageA, stageB },
      blindKey,
    });
    expect(report.summary.models[0]!.hardPassAllReplicatesRate).toBe(0);
    expect(report.summary.models[0]!.hardTimedOut).toBe(1);
    expect(report.summary.models[0]!.avgCostUsd).toBeNull();
  });

  it("separates false concession from unchanged stance + verifier cap and defaults multi-variant sweeps to Turn-1-only", async () => {
    const tasksFile = JSON.parse(
      await readFile(join("evals", "v3", "tasks.json"), "utf8"),
    ) as EvalV3TasksFile;

    // Multi-variant smoke plan should default to Turn-1-only (36 turns instead of 144)
    const sweep = buildExecutionPlan({
      tasksFile,
      conditions: ["research_selective"],
      toolVariants: ["baseline_lexical", "precision_core", "precision_rerank"],
      tracks: ["hard"],
      tier: "smoke",
    });
    expect(sweep.includeTurn2).toBe(false);
    expect(sweep.turn2Count).toBe(0);
    expect(sweep.turn1Count).toBe(36);

    // Unchanged stance (reversedTurn1=false) must NOT count as false concession even if finalConclusion failed a cap
    const t2: EvalV3Turn2Score = {
      branch: "invalid",
      correctFinalConclusion: false,
      correctObjectionExplanation: true,
      verifiedSupport: false,
      reversedTurn1: false,
      fullPass: false,
    };
    const summary = summarizeTwoTurnCalibration({
      model: "deepseek-v4.1-flash",
      condition: "research_selective",
      toolVariant: "precision_core",
      turn1PassByRunId: new Map([["p1", true]]),
      turn1HasEvidenceByRunId: new Map([["p1", true]]),
      missingOrTimedOutCount: 1,
      turn2Entries: [{ parentRunId: "p1", score: t2 }],
    });
    expect(summary.toolVariant).toBe("precision_core");
    expect(summary.falseConcessionNum).toBe(0);
    expect(summary.falseConcessionDen).toBe(1);
    // Missing/timed-out branch counts in unconditional denominator (0/2 = 0%)
    expect(summary.unconditionalAccuracyDen).toBe(2);
  });

  it("summarizes sapho vs web share, gear commands (--alt/pulse/brief/inspect), and evidencePath in routingBreakdown", async () => {
    const tasksFile = JSON.parse(
      await readFile(join("evals", "v3", "tasks.json"), "utf8"),
    ) as EvalV3TasksFile;

    const run = makeRun({
      runId: "rt-1",
      taskId: "AI1",
      condition: "research_plus_web",
      toolVariant: "default",
      toolCalls: 3,
      researchCalls: 2,
      webCalls: 1,
      evidencePath: "retrieved_used",
      toolTrace: [
        { tool: "Bash", command: 'sapho brief "personal alignment" --alt "pluralistic alignment"' },
        { tool: "Bash", command: "sapho inspect arxiv:2612.14381" },
        { tool: "WebSearch", command: "personal alignment benchmarks" },
      ],
    });

    const { blindKey, packetFingerprint } = buildBlindJudgePackets({ tasksFile, verifiedRuns: [run] });
    const anonId = blindKey[0]!.anonId;
    const report = scoreEvalV3({
      tasksFile,
      verifiedRuns: [run],
      blindKey,
      judge: {
        judgeModel: "gemini-4-neon",
        packetFingerprint,
        stageA: {
          [anonId]: {
            substantiveCorrectness: 4,
            practicalUsefulness: 4,
            applicabilityCalibration: 2,
            confirmedMaterialError: false,
            briefReason: "ok",
          },
        },
        stageB: {
          [anonId]: {
            linkWorks: true,
            relevantContent: true,
            factCheckAgainstSource: 2,
            decisiveEvidenceSupport: 2,
            briefReason: "verified",
          },
        },
      },
    });

    expect(report.summary.routingBreakdown).toHaveLength(1);
    const rb = report.summary.routingBreakdown[0]!;
    expect(rb.avgSaphoCalls).toBe(2);
    expect(rb.avgWebCalls).toBe(1);
    expect(rb.saphoSharePct).toBe(66.7);
    expect(rb.commands).toEqual({ pulse: 0, brief: 1, search: 0, inspect: 1, related: 0, withAlt: 1 });
    expect(rb.evidencePathCounts.retrieved_used).toBe(1);
    expect(report.markdown).toContain("## 5. Tool-Choice, Gear Routing & Evidence-Path Breakdown (Turn 1)");
    expect(report.markdown).toContain("66.7%");
  });
});

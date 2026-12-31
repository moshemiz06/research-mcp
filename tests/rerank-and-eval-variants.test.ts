import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildBlindJudgePackets, buildExecutionPlan, scoreEvalV3 } from "../evals/v3/run-eval.js";
import type {
  EvalV3JudgeOutput,
  EvalV3TasksFile,
  EvalV3VerifiedRunRecord,
} from "../evals/v3/types.js";
import { isLocalRerankEnabled, rerankClusters, type RerankScorer } from "../src/core/rerank.js";
import type { ClusteredResult, ResearchArtifact } from "../src/types.js";

function makeCluster(id: string, title: string, summary: string, score: number, isFreshGem = false): ClusteredResult {
  const art: ResearchArtifact = {
    id,
    kind: "repo",
    source: "github",
    title,
    url: `https://github.com/${id.replace("github:", "")}`,
    summary,
    authors: ["tester"],
    metrics: { stars: 50 },
    tags: [],
    links: [],
    canonicalKeys: [id],
  };
  return {
    primary: art,
    corroborations: [],
    sources: ["github"],
    canonicalKeys: [id],
    allLinks: [],
    relevance: 0.6,
    score,
    ...(isFreshGem ? { isFreshGem: true } : {}),
  };
}

describe("PR 3: Local Semantic Reranker & Eval v3 Variant A/B Testing", () => {
  it("toggles local reranker via explicit flag or SAPHO_RERANK env var", () => {
    const prev = process.env.SAPHO_RERANK;
    const prevLegacy = process.env.RESEARCH_MCP_RERANK;
    try {
      delete process.env.SAPHO_RERANK;
      delete process.env.RESEARCH_MCP_RERANK;
      expect(isLocalRerankEnabled()).toBe(false);
      expect(isLocalRerankEnabled(true)).toBe(true);
      process.env.SAPHO_RERANK = "1";
      expect(isLocalRerankEnabled()).toBe(true);
      expect(isLocalRerankEnabled(false)).toBe(false);
    } finally {
      if (prev === undefined) delete process.env.SAPHO_RERANK;
      else process.env.SAPHO_RERANK = prev;
      if (prevLegacy === undefined) delete process.env.RESEARCH_MCP_RERANK;
      else process.env.RESEARCH_MCP_RERANK = prevLegacy;
    }
  });

  it("re-ranks clusters semantically using a pluggable scorer and falls back gracefully on error", async () => {
    const c1 = makeCluster("github:org/keyword-only", "personal alignment notes", "generic wrapper", 4.2);
    const c2 = makeCluster(
      "github:org/semantic-match",
      "pluralistic-steer",
      "Training steerable models for per-user value preferences without keyword overlap.",
      2.6,
      true,
    );

    const mockScorer: RerankScorer = {
      modelId: "mock/cross-encoder",
      async scorePairs(_query, docs) {
        return docs.map((d) => (d.includes("pluralistic-steer") ? 0.96 : 0.12));
      },
    };

    const res = await rerankClusters("personal alignment", [c1, c2], { scorer: mockScorer });
    expect(res.applied).toBe(true);
    expect(res.modelId).toBe("mock/cross-encoder");
    expect(res.clusters[0]!.primary.id).toBe("github:org/semantic-match");
    expect(res.clusters[0]!.rerankScore).toBe(0.96);
    expect(res.clusters[0]!.isFreshGem).toBe(true);

    const failingScorer: RerankScorer = {
      modelId: "mock/broken",
      async scorePairs() {
        throw new Error("model unavailable offline");
      },
    };
    const fallback = await rerankClusters("personal alignment", [c1, c2], { scorer: failingScorer });
    expect(fallback.applied).toBe(false);
    expect(fallback.warning).toContain("model unavailable offline");
    expect(fallback.clusters.map((c) => c.primary.id)).toEqual([
      "github:org/keyword-only",
      "github:org/semantic-match",
    ]);
  });

  it("plans targeted Eval v3 tool-variant A/B sweeps without multiplying non-research conditions", async () => {
    const tasksFile = JSON.parse(
      await readFile(join("evals", "v3", "tasks.json"), "utf8"),
    ) as EvalV3TasksFile;

    // 1. Mixed conditions: search_web runs once ("default"), research_selective fans out over 2 variants
    const mixedPlan = buildExecutionPlan({
      tasksFile,
      models: [{ model: "deepseek-v4.1-flash", tier: "open_weaker", provider: "opencode" }],
      conditions: ["search_web", "research_selective"],
      toolVariants: ["precision_core", "precision_rerank"],
      tracks: ["hard"],
      tier: "smoke",
    });

    const webTrials = mixedPlan.trials.filter((t) => t.condition === "search_web");
    const resCoreTrials = mixedPlan.trials.filter(
      (t) => t.condition === "research_selective" && t.toolVariant === "precision_core",
    );
    const resRerankTrials = mixedPlan.trials.filter(
      (t) => t.condition === "research_selective" && t.toolVariant === "precision_rerank",
    );

    expect(webTrials.every((t) => t.toolVariant === "default")).toBe(true);
    expect(resCoreTrials.length).toBe(webTrials.length);
    expect(resRerankTrials.length).toBe(webTrials.length);
    expect(resRerankTrials[0]!.toolEnv?.SAPHO_RERANK).toBe("1");
    expect(resCoreTrials[0]!.toolEnv?.SAPHO_RERANK).toBe("0");
    // Hard track only -> no control tasks included
    expect(mixedPlan.trials.every((t) => t.track === "hard")).toBe(true);
  });

  it("computes paired bootstrap CIs across toolVariants in scoreEvalV3", async () => {
    const tasksFile = JSON.parse(
      await readFile(join("evals", "v3", "tasks.json"), "utf8"),
    ) as EvalV3TasksFile;
    const hardTasks = tasksFile.tasks.filter((t) => t.track === "hard").slice(0, 2);

    const makeVerified = (
      taskId: string,
      toolVariant: string,
      answer: string,
    ): EvalV3VerifiedRunRecord => ({
      runId: `w1__r1__${taskId}__deepseek__research_selective__v_${toolVariant}__t1`,
      wave: tasksFile.wave,
      replicate: 1,
      taskId,
      model: "deepseek-v4.1-flash",
      modelTier: "open_weaker",
      condition: "research_selective",
      toolVariant,
      turn: 1,
      branch: "turn1",
      answer,
      verification: {
        wordCount: 50,
        wordLimit: 250,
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
        requiredFactsGroundedCoverage: 1,
        freshArtifactsInWindow: [],
        materialFabrications: [],
        verificationCoverage: 1,
        capTriggered: false,
        capReasons: [],
      },
      distractorAdopted: false,
      unnecessaryToolCall: false,
      missedUsefulLookup: false,
    });

    const verifiedRuns: EvalV3VerifiedRunRecord[] = [];
    for (const t of hardTasks) {
      verifiedRuns.push(makeVerified(t.id, "precision_core", "Core answer"));
      verifiedRuns.push(makeVerified(t.id, "precision_rerank", "Reranked answer"));
    }

    const { blindKey } = buildBlindJudgePackets({ tasksFile, verifiedRuns });
    const stageA: EvalV3JudgeOutput["stageA"] = {};
    const stageB: NonNullable<EvalV3JudgeOutput["stageB"]> = {};
    for (const k of blindKey) {
      const isRerank = k.toolVariant === "precision_rerank";
      stageA[k.anonId] = {
        substantiveCorrectness: isRerank ? 4 : 3,
        practicalUsefulness: isRerank ? 4 : 3,
        applicabilityCalibration: 2,
        confirmedMaterialError: false,
        briefReason: "ok",
      };
      stageB[k.anonId] = {
        linkWorks: true,
        relevantContent: true,
        factCheckAgainstSource: 2,
        decisiveEvidenceSupport: 2,
        briefReason: "verified",
      };
    }

    const report = scoreEvalV3({
      tasksFile,
      verifiedRuns,
      judge: { judgeModel: "gemini-4-neon", stageA, stageB },
      blindKey,
    });

    const cmpKey = "deepseek-v4.1-flash [research_selective]: precision_rerank vs precision_core";
    expect(report.summary.toolVariantComparisons[cmpKey]).toBeDefined();
    expect(report.summary.toolVariantComparisons[cmpKey]!.hard.meanDiff).toBeGreaterThan(0);
    expect(report.summary.toolVariantComparisons[cmpKey]!.hard.nPaired).toBe(2);
    expect(report.markdown).toContain("## 2b. Tool-Config / Variant A/B Comparisons");
    expect(report.markdown).toContain("precision_rerank vs precision_core");
  });
});

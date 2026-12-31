import { describe, expect, it } from "vitest";
import { RETRIEVAL_BENCH_CASES, runRetrievalBench } from "../evals/v3/retrieval-bench.js";
import type { RerankScorer } from "../src/core/rerank.js";

describe("$0 Deterministic Retrieval-Only Benchmark (12 fixed queries)", () => {
  it("achieves high Hit@3, routing accuracy, and Pass-2 buzzword recall across all 12 cases", async () => {
    expect(RETRIEVAL_BENCH_CASES).toHaveLength(12);

    const baseline = await runRetrievalBench({
      reserveFreshSlots: false,
      useAltQueries: false,
    });
    const precision = await runRetrievalBench({
      reserveFreshSlots: true,
      useAltQueries: true,
    });

    expect(precision.routingAccuracy).toBe(100);
    expect(precision.pass2RecallRate).toBe(100);
    expect(precision.hitAt3Rate).toBeGreaterThanOrEqual(baseline.hitAt3Rate);
    expect(precision.mrr).toBeGreaterThanOrEqual(baseline.mrr);
    // Fresh-gem case RB03 must rank inside the returned top-8 results
    const rb03Precision = precision.perCase.find((c) => c.id === "RB03")!;
    expect(rb03Precision.rank).not.toBeNull();
    expect(rb03Precision.rank!).toBeLessThanOrEqual(8);
    expect(precision.hitAt3Rate).toBeGreaterThanOrEqual(80);
  });

  it("measures semantic reranker lift cleanly on wording-mismatched case RB12", async () => {
    const semanticMock: RerankScorer = {
      modelId: "mock/semantic-cross-encoder",
      async scorePairs(query, docs) {
        return docs.map((d) => {
          if (query.includes("wrong user pushback") && d.includes("Sycophancy")) return 0.97;
          if (d.includes("pushback-ui")) return 0.08;
          return 0.5;
        });
      },
    };

    const withoutRerank = await runRetrievalBench({ reserveFreshSlots: true, useAltQueries: true });
    const withRerank = await runRetrievalBench({
      reserveFreshSlots: true,
      useAltQueries: true,
      rerankScorer: semanticMock,
    });

    const rb12With = withRerank.perCase.find((c) => c.id === "RB12")!;
    expect(rb12With.rank).toBe(1);
    expect(withRerank.mrr).toBeGreaterThanOrEqual(withoutRerank.mrr);
  });
});

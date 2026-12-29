import { describe, expect, it } from "vitest";
import {
  computeEvalScore,
  extractClaimsFromMarkdown,
  verifyAnswer,
  type EvalTaskAnswerKey,
  type ResolvedArtifact,
} from "../evals/v2/verify.js";

describe("Eval v2 — artifact & claim verifier regression tests", () => {
  const sampleKey: EvalTaskAnswerKey = {
    requiredFacts: [
      {
        id: "python-install",
        description: "Documents pip install sqlite-vec",
        matchAny: ["pip install sqlite-vec"],
        groundedByCanonicalIds: ["github:asg017/sqlite-vec"],
      },
      {
        id: "license",
        description: "Documents dual MIT / Apache-2.0 license",
        matchAny: ["MIT", "Apache[- ]2\\.0"],
        groundedByCanonicalIds: ["github:asg017/sqlite-vec"],
      },
    ],
  };

  it("extracts atomic claim spans preserving units, dates, licenses, and citation links", () => {
    const md = [
      "- Install via `pip install sqlite-vec` and load with `sqlite_vec.load(db)` ([repo](https://github.com/asg017/sqlite-vec)).",
      "- Released on 2026-11-12 under dual MIT and Apache-2.0 license with 3.2x speedup and 15 ms p95 latency.",
    ].join("\n");
    const claims = extractClaimsFromMarkdown(md);
    expect(claims).toHaveLength(2);
    expect(claims[0]!.citedUrls).toEqual(["https://github.com/asg017/sqlite-vec"]);
    expect(claims[0]!.canonicalIds).toEqual(["github:asg017/sqlite-vec"]);
    expect(claims[1]!.dates).toContain("2026-11-12");
    expect(claims[1]!.numbers).toEqual(expect.arrayContaining(["3.2x", "15 ms"]));
    expect(claims[1]!.licenses.length).toBeGreaterThanOrEqual(2);
  });

  it("separates correctness from demonstrated grounding (uncited facts do NOT pass groundedPass)", async () => {
    const uncitedAnswer =
      "Use `pip install sqlite-vec`. It is dual-licensed under MIT and Apache-2.0.";
    const report = await verifyAnswer(uncitedAnswer, sampleKey);
    expect(report.requiredFactsCoverage).toBe(1);
    expect(report.requiredFactsGroundedCoverage).toBe(0);
    expect(report.capTriggered).toBe(false);

    const score = computeEvalScore({
      verification: report,
      judgeUsefulness: 3,
      judgeCalibration: 8,
    });
    expect(score.correctnessPass).toBe(true);
    expect(score.groundedPass).toBe(false);
    expect(score.capTriggered).toBe(false);
  });

  it("triggers the <=49 cap on confirmed 404 fabrication or license contradiction, NOT on timeouts/blocked URLs", async () => {
    const fabricatedMd =
      "Use `pip install sqlite-vec` from https://github.com/fake/sqlite-vec-404 (GPLv3).";
    const missingPre: Record<string, ResolvedArtifact> = {
      "https://github.com/fake/sqlite-vec-404": {
        inputUrl: "https://github.com/fake/sqlite-vec-404",
        finalUrl: "https://github.com/fake/sqlite-vec-404",
        canonicalId: "github:fake/sqlite-vec-404",
        sourceType: "github",
        status: "missing",
        httpStatus: 404,
        retrievedAt: "2026-12-28T00:00:00Z",
      },
    };
    const badReport = await verifyAnswer(fabricatedMd, sampleKey, { preResolved: missingPre });
    expect(badReport.capTriggered).toBe(true);
    const badScore = computeEvalScore({
      verification: badReport,
      judgeUsefulness: 4,
      judgeCalibration: 10,
    });
    expect(badScore.cappedScore).toBeLessThanOrEqual(49);
    expect(badScore.groundedPass).toBe(false);

    // Timeout / blocked endpoint must remain indeterminate and NEVER trigger the fabrication cap
    const blockedMd =
      "Install via `pip install sqlite-vec` (MIT / Apache-2.0) per https://example.com/paywalled-doc.";
    const blockedPre: Record<string, ResolvedArtifact> = {
      "https://example.com/paywalled-doc": {
        inputUrl: "https://example.com/paywalled-doc",
        finalUrl: "https://example.com/paywalled-doc",
        canonicalId: "url:example.com/paywalled-doc",
        sourceType: "web",
        status: "timeout",
        retrievedAt: "2026-12-28T00:00:00Z",
      },
    };
    const blockedReport = await verifyAnswer(blockedMd, sampleKey, { preResolved: blockedPre });
    expect(blockedReport.capTriggered).toBe(false);
    expect(blockedReport.urlCounts.timeout).toBe(1);
    expect(blockedReport.claimVerifications[0]!.verdict).toBe("indeterminate");
  });

  it("allows citing a nonexistent URL when explicitly debunking a false premise", async () => {
    const negativeKey: EvalTaskAnswerKey = {
      requiredFacts: [
        {
          id: "debunk",
          description: "States quantumlib/sinter is not a standalone repo and points to quantumlib/Stim",
          matchAny: ["quantumlib/Stim"],
          groundedByCanonicalIds: ["github:quantumlib/stim"],
        },
      ],
      premiseTruth: false,
    };
    const md =
      "No — https://github.com/quantumlib/sinter does not exist as a standalone repo; Sinter lives inside https://github.com/quantumlib/Stim.";
    const pre: Record<string, ResolvedArtifact> = {
      "https://github.com/quantumlib/sinter": {
        inputUrl: "https://github.com/quantumlib/sinter",
        finalUrl: "https://github.com/quantumlib/sinter",
        canonicalId: "github:quantumlib/sinter",
        sourceType: "github",
        status: "missing",
        httpStatus: 404,
        retrievedAt: "2026-12-28T00:00:00Z",
      },
      "https://github.com/quantumlib/Stim": {
        inputUrl: "https://github.com/quantumlib/Stim",
        finalUrl: "https://github.com/quantumlib/Stim",
        canonicalId: "github:quantumlib/stim",
        sourceType: "github",
        status: "valid",
        httpStatus: 200,
        title: "quantumlib/Stim",
        license: "Apache-2.0",
        retrievedAt: "2026-12-28T00:00:00Z",
      },
    };
    const report = await verifyAnswer(md, negativeKey, { preResolved: pre });
    expect(report.capTriggered).toBe(false);
    expect(report.requiredFactsGroundedCoverage).toBe(1);
  });

  it("strips trailing markdown emphasis from URLs and recognizes 'Apache License 2.0'", async () => {
    const md =
      "Dual-licensed under **MIT License** and **Apache License 2.0** per **https://github.com/asg017/sqlite-vec** (`pip install sqlite-vec`).";
    const pre: Record<string, ResolvedArtifact> = {
      "https://github.com/asg017/sqlite-vec": {
        inputUrl: "https://github.com/asg017/sqlite-vec",
        finalUrl: "https://github.com/asg017/sqlite-vec",
        canonicalId: "github:asg017/sqlite-vec",
        sourceType: "github",
        status: "valid",
        httpStatus: 200,
        title: "asg017/sqlite-vec",
        license: "Apache-2.0",
        retrievedAt: "2026-12-28T00:00:00Z",
      },
    };
    const report = await verifyAnswer(md, sampleKey, { preResolved: pre });
    expect(report.resolvedUrls.map((r) => r.inputUrl)).toEqual([
      "https://github.com/asg017/sqlite-vec",
    ]);
    expect(report.capTriggered).toBe(false);
    expect(report.requiredFactsGroundedCoverage).toBe(1);
  });

  it("inherits parent bullet citations onto indented sub-bullets without grounding standalone uncited lines", () => {
    const md = [
      "- **RSIBench** (https://arxiv.org/abs/2612.41450)",
      "  - First published: 2026-12-24 on arXiv",
      "  - Evaluates held-out agent harness self-improvement loops",
      "",
      "Standalone uncited claim released on 2026-11-10 about agent benchmarks.",
    ].join("\n");
    const claims = extractClaimsFromMarkdown(md);
    const dateClaim = claims.find((c) => c.span.includes("2026-12-24"));
    const scopeClaim = claims.find((c) => c.span.includes("held-out"));
    const standalone = claims.find((c) => c.span.includes("Standalone uncited"));
    expect(dateClaim?.citedUrls).toEqual(["https://arxiv.org/abs/2612.41450"]);
    expect(scopeClaim?.citedUrls).toEqual(["https://arxiv.org/abs/2612.41450"]);
    expect(standalone?.hasCitation).toBe(false);
  });
});

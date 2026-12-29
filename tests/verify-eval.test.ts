import { describe, expect, it } from "vitest";
import {
  canonicalizeUrlToId,
  computeEvalScore,
  computeFastScore,
  computeLandscapeScore,
  computeRoutingScore,
  extractClaimsFromMarkdown,
  formatVerificationCard,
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

  it("canonicalizes distinct YouTube watch, short, and youtu.be URLs without collapsing video IDs", () => {
    expect(canonicalizeUrlToId("https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42s")).toEqual({
      canonicalId: "youtube:dQw4w9WgXcQ",
      sourceType: "youtube",
    });
    expect(canonicalizeUrlToId("https://youtu.be/abcDEF12345?si=foo")).toEqual({
      canonicalId: "youtube:abcDEF12345",
      sourceType: "youtube",
    });
    expect(canonicalizeUrlToId("https://youtube.com/shorts/xyz98765432")).toEqual({
      canonicalId: "youtube:xyz98765432",
      sourceType: "youtube",
    });
  });

  it("scores Track 1 (Fast) with <=2s pass, length penalty, decisive-fact grounding, and judge URL validation", async () => {
    const fastKey: EvalTaskAnswerKey = {
      decisiveFactIds: ["latest-stable"],
      requiredFacts: [
        {
          id: "stale",
          description: "States 1.53.5 is outdated",
          weight: 1,
          matchAny: ["not the latest|outdated"],
        },
        {
          id: "latest-stable",
          description: "Reports 1.55.1 as latest stable",
          weight: 2,
          matchAny: ["1\\.55\\.1"],
          groundedByCanonicalIds: ["crates:tokio"],
        },
      ],
      anchors: [
        {
          factId: "latest-stable",
          url: "https://crates.io/crates/tokio",
          excerpt: "tokio newest stable version is 1.55.1 (2026-12-27).",
          retrievedAt: "2026-12-29T05:17:00Z",
        },
      ],
    };
    const pre: Record<string, ResolvedArtifact> = {
      "https://crates.io/crates/tokio": {
        inputUrl: "https://crates.io/crates/tokio",
        finalUrl: "https://crates.io/crates/tokio",
        canonicalId: "crates:tokio",
        sourceType: "crates",
        status: "valid",
        httpStatus: 200,
        title: "tokio",
        excerpt: "tokio 1.55.1",
        retrievedAt: "2026-12-29T05:17:00Z",
      },
    };
    const concise = "No — `1.53.5` is outdated. Pin `tokio` `1.55.1` (released 2026-12-27) per https://crates.io/crates/tokio.";
    const report = await verifyAnswer(concise, fastKey, { preResolved: pre, wordLimit: 75 });
    const card = formatVerificationCard(report, { anchors: fastKey.anchors });
    expect(card).toContain("/ 75");
    expect(card).toContain("Frozen ground-truth anchor excerpts");

    const passScore = computeFastScore({
      verification: report,
      answerKey: fastKey,
      judge: {
        usefulness: 4,
        calibration: 10,
        factVerdicts: {
          stale: { correct: true, supportedByUrls: ["https://crates.io/crates/tokio"] },
          "latest-stable": { correct: true, supportedByUrls: ["https://crates.io/crates/tokio"] },
        },
      },
      wordLimit: 75,
      maxCitations: 2,
      toolLatencyMs: 910,
    });
    expect(passScore.cappedScore).toBe(100);
    expect(passScore.fastPass).toBe(true);
    expect(passScore.fastWithin2sPass).toBe(true);
    expect(passScore.invalidEvidenceUrls).toEqual([]);

    // Judge referencing a URL the candidate never validly cited must NOT ground the decisive fact
    const badRefScore = computeFastScore({
      verification: report,
      answerKey: fastKey,
      judge: {
        usefulness: 4,
        calibration: 10,
        factVerdicts: {
          stale: { correct: true, supportedByUrls: ["https://crates.io/crates/tokio"] },
          "latest-stable": { correct: true, supportedByUrls: ["https://example.com/uncited"] },
        },
      },
      wordLimit: 75,
      maxCitations: 2,
      toolLatencyMs: 910,
    });
    expect(badRefScore.fastPass).toBe(false);
    expect(badRefScore.invalidEvidenceUrls).toEqual(["https://example.com/uncited"]);

    // Missing factVerdicts must NEVER fall back to loose regex matching and award credit
    const missingVerdictScore = computeFastScore({
      verification: report,
      answerKey: fastKey,
      judge: { usefulness: 4, calibration: 10 },
      wordLimit: 75,
      maxCitations: 2,
      toolLatencyMs: 910,
    });
    expect(missingVerdictScore.factCorrectness).toBe(0);
    expect(missingVerdictScore.fastPass).toBe(false);

    // Uncited subpath on the same GitHub repo must NOT match via repo canonical ID
    const ghPre: Record<string, ResolvedArtifact> = {
      "https://github.com/tokio-rs/tokio": {
        inputUrl: "https://github.com/tokio-rs/tokio",
        finalUrl: "https://github.com/tokio-rs/tokio",
        canonicalId: "github:tokio-rs/tokio",
        sourceType: "github",
        status: "valid",
        httpStatus: 200,
        retrievedAt: "2026-12-29T05:17:00Z",
      },
    };
    const ghReport = await verifyAnswer(
      "Pin `1.55.1` per https://github.com/tokio-rs/tokio.",
      fastKey,
      { preResolved: ghPre, wordLimit: 75 },
    );
    const subpathRefScore = computeFastScore({
      verification: ghReport,
      answerKey: fastKey,
      judge: {
        usefulness: 4,
        calibration: 10,
        factVerdicts: {
          stale: { correct: true, supportedByUrls: ["https://github.com/tokio-rs/tokio"] },
          "latest-stable": {
            correct: true,
            supportedByUrls: ["https://github.com/tokio-rs/tokio/releases/tag/tokio-1.55.1"],
          },
        },
      },
      wordLimit: 75,
      maxCitations: 2,
      toolLatencyMs: 900,
    });
    expect(subpathRefScore.fastPass).toBe(false);
    expect(subpathRefScore.invalidEvidenceUrls).toEqual([
      "https://github.com/tokio-rs/tokio/releases/tag/tokio-1.55.1",
    ]);

    // Slow tool (>2000ms) still gets fastPass, NOT fastWithin2sPass
    const slowScore = computeFastScore({
      verification: report,
      answerKey: fastKey,
      judge: {
        usefulness: 4,
        calibration: 10,
        factVerdicts: {
          stale: { correct: true, supportedByUrls: ["https://crates.io/crates/tokio"] },
          "latest-stable": { correct: true, supportedByUrls: ["https://crates.io/crates/tokio"] },
        },
      },
      wordLimit: 75,
      maxCitations: 2,
      toolLatencyMs: 2600,
    });
    expect(slowScore.fastPass).toBe(true);
    expect(slowScore.fastWithin2sPass).toBe(false);
  });

  it("scores Track 2 (Slow Landscape) pillars, BeyondTop3 attribution, and missedVisibleMapPillars", async () => {
    const landKey: EvalTaskAnswerKey = {
      requiredFacts: [],
      pillars: [
        { id: "crdt", description: "CRDT libraries", exampleCanonicalIds: ["github:loro-dev/loro"] },
        { id: "ot", description: "OT", exampleCanonicalIds: ["github:prosemirror/prosemirror-collab"] },
        { id: "rebase", description: "Authoritative rebase", exampleCanonicalIds: ["github:rocicorp/mono"] },
        { id: "sync", description: "Local-first sync", exampleCanonicalIds: ["github:electric-sql/electric"] },
      ],
    };
    const md = [
      "CRDTs like Loro (https://github.com/loro-dev/loro) work offline via state merges.",
      "OT engines like ProseMirror (https://github.com/prosemirror/prosemirror-collab) transform ops centrally.",
      "Authoritative rebase systems like Zero (https://github.com/rocicorp/mono) replay optimistic mutations.",
      "For deeper theory see https://arxiv.org/abs/2612.43014 and talk https://www.youtube.com/watch?v=abcDEF12345.",
    ].join(" ");
    const mk = (url: string, canonicalId: string, sourceType: ResolvedArtifact["sourceType"]): ResolvedArtifact => ({
      inputUrl: url,
      finalUrl: url,
      canonicalId,
      sourceType,
      status: "valid",
      httpStatus: 200,
      retrievedAt: "2026-12-29T00:00:00Z",
    });
    const pre: Record<string, ResolvedArtifact> = {
      "https://github.com/loro-dev/loro": mk("https://github.com/loro-dev/loro", "github:loro-dev/loro", "github"),
      "https://github.com/prosemirror/prosemirror-collab": mk(
        "https://github.com/prosemirror/prosemirror-collab",
        "github:prosemirror/prosemirror-collab",
        "github",
      ),
      "https://github.com/rocicorp/mono": mk("https://github.com/rocicorp/mono", "github:rocicorp/mono", "github"),
      "https://arxiv.org/abs/2612.43014": mk("https://arxiv.org/abs/2612.43014", "arxiv:2612.43014", "arxiv"),
      "https://www.youtube.com/watch?v=abcDEF12345": mk(
        "https://www.youtube.com/watch?v=abcDEF12345",
        "youtube:abcDEF12345",
        "youtube",
      ),
    };
    const report = await verifyAnswer(md, landKey, { preResolved: pre, wordLimit: 350 });
    const score = computeLandscapeScore({
      verification: report,
      answerKey: landKey,
      judge: {
        usefulness: 4,
        calibration: 9,
        pillarVerdicts: {
          crdt: { credit: 1, supportedByUrls: ["https://github.com/loro-dev/loro"] },
          ot: { credit: 1, supportedByUrls: ["https://github.com/prosemirror/prosemirror-collab"] },
          // Rebase came from visibleMapIds outside deepDiveIds -> counts toward BeyondTop3!
          rebase: { credit: 1, supportedByUrls: ["https://github.com/rocicorp/mono"] },
          // Sync missed even though electric-sql was in visibleMapIds -> missedVisibleMapPillars = 1
          sync: { credit: 0 },
        },
        evidenceRoles: {
          research: ["https://arxiv.org/abs/2612.43014"],
          implementation: ["https://github.com/loro-dev/loro"],
          practitioner: ["https://www.youtube.com/watch?v=abcDEF12345"],
        },
        tradeOffVerdicts: [{ valid: true }, { valid: true }],
        gapVerdicts: [true, true],
      },
      toolTrace: [
        {
          tool: "research_brief",
          visibleMapIds: [
            "github:loro-dev/loro",
            "github:prosemirror/prosemirror-collab",
            "github:rocicorp/mono",
            "github:electric-sql/electric",
          ],
          deepDiveIds: ["github:loro-dev/loro", "github:prosemirror/prosemirror-collab"],
        },
      ],
    });
    expect(score.supportedPillars).toBe(3);
    expect(score.beyondTop3Pillars).toBe(1);
    expect(score.missedVisibleMapPillars).toBe(1);
    expect(score.evidenceBreadth).toBe(1);
    expect(score.landscapePass).toBe(true);
  });

  it("scores Track 3 (Skill Routing) first action, call budget, and over/under-search", () => {
    expect(computeRoutingScore({ expectedRoute: "no_tool", toolTrace: [] })).toMatchObject({
      firstActionCorrect: true,
      disciplinePass: true,
      overSearched: false,
      underSearched: false,
    });
    expect(
      computeRoutingScore({
        expectedRoute: "pulse",
        toolTrace: [{ tool: "run_command", command: "research pulse 'ruff latest version'" }],
      }),
    ).toMatchObject({
      observedFirstAction: "pulse",
      firstActionCorrect: true,
      disciplinePass: true,
    });
    expect(
      computeRoutingScore({
        expectedRoute: "pulse",
        toolTrace: [{ tool: "run_command", command: "research brief 'ruff latest version'" }],
      }),
    ).toMatchObject({
      observedFirstAction: "brief",
      firstActionCorrect: false,
      disciplinePass: false,
      overSearched: true,
    });
    expect(
      computeRoutingScore({
        expectedRoute: "brief",
        toolTrace: [
          { tool: "run_command", command: "research brief 'local-first sync'" },
          { tool: "run_command", command: "research inspect github:loro-dev/loro" },
        ],
      }),
    ).toMatchObject({
      observedFirstAction: "brief",
      firstActionCorrect: true,
      disciplinePass: true,
      totalCalls: 2,
    });
    expect(
      computeRoutingScore({
        expectedRoute: "brief",
        toolTrace: [{ tool: "research_pulse" }],
      }),
    ).toMatchObject({
      observedFirstAction: "pulse",
      disciplinePass: false,
      underSearched: true,
    });
    // Incomplete trace (toolCalls > trace.length or missing toolTrace) must fail disciplinePass
    expect(
      computeRoutingScore({
        expectedRoute: "pulse",
        toolTrace: [{ tool: "research_pulse" }],
        toolCalls: 4,
      }),
    ).toMatchObject({
      disciplinePass: false,
      totalCalls: 4,
      overSearched: true,
    });
    expect(
      computeRoutingScore({
        expectedRoute: "no_tool",
      }),
    ).toMatchObject({
      observedFirstAction: "other",
      firstActionCorrect: false,
      disciplinePass: false,
    });
  });
});

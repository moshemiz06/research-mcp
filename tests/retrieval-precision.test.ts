import { describe, expect, it } from "vitest";
import { ResearchEngine } from "../src/core/engine.js";
import { clusterAndRankArtifacts, extractKeyPeople } from "../src/core/linker.js";
import { formatBriefOutput } from "../src/format.js";
import { inferDomain, inferIntent, SourceRegistry } from "../src/sources/registry.js";
import type { ResearchArtifact, SearchQuery, SourceAdapter, SourceId } from "../src/types.js";
import { extractExpansionTerms, normalizeAltQueries } from "../src/utils/query.js";

function makeArtifact(overrides: Partial<ResearchArtifact> & { id: string; title: string }): ResearchArtifact {
  return {
    kind: "repo",
    source: "github",
    url: `https://example.com/${overrides.id}`,
    summary: "",
    authors: [],
    metrics: {},
    tags: [],
    links: [],
    canonicalKeys: [overrides.id],
    ...overrides,
  };
}

function makeMockAdapter(
  id: SourceId,
  domains: Array<"ai" | "science" | "math" | "software" | "general">,
  handler: (q: SearchQuery) => ResearchArtifact[],
): SourceAdapter {
  return {
    id,
    name: `Mock ${id}`,
    description: `Mock ${id}`,
    domains,
    async getStatus() {
      return { id, name: `Mock ${id}`, available: true, configured: true, domains };
    },
    async search(q) {
      return { source: id, artifacts: handler(q), durationMs: 5 };
    },
  };
}

describe("PR 1: Retrieval Precision Upgrades", () => {
  it("infers domains and query intents accurately and routes sources by intent", async () => {
    expect(inferDomain("steerable user preferences in llms")).toBe("ai");
    expect(inferDomain("duckdb migration breaking change v1.2")).toBe("software");

    expect(inferIntent("duckdb migration breaking change v1.2")).toBe("release_bug");
    expect(inferIntent("personal alignment eval benchmarks and datasets")).toBe("benchmark_eval");
    expect(inferIntent("what is the practitioner consensus on vllm in production")).toBe("community_consensus");
    expect(inferIntent("recent arxiv paper citations on pluralistic alignment")).toBe("paper_deep");
    expect(inferIntent("personal alignment")).toBe("exploratory");

    const registry = new SourceRegistry([
      makeMockAdapter("github", ["ai", "software", "general"], () => []),
      makeMockAdapter("github_issues", ["software", "ai", "general"], () => []),
      makeMockAdapter("packages", ["software", "general"], () => []),
      makeMockAdapter("openalex", ["ai", "science", "math", "general"], () => []),
      makeMockAdapter("huggingface", ["ai", "general"], () => []),
      makeMockAdapter("datasets", ["ai", "science", "general"], () => []),
      makeMockAdapter("hackernews", ["ai", "software", "general"], () => []),
      makeMockAdapter("blogs", ["ai", "software", "general"], () => []),
    ]);

    const bugRoute = await registry.selectAdapters({
      query: "sqlite migration breaking change bug",
      domain: "auto",
    });
    expect(bugRoute.resolvedIntent).toBe("release_bug");
    expect(bugRoute.selected.map((a) => a.id)).toContain("github_issues");
    expect(bugRoute.selected.map((a) => a.id)).not.toContain("openalex");

    const evalRoute = await registry.selectAdapters({
      query: "personal alignment benchmarks and datasets",
      domain: "auto",
    });
    expect(evalRoute.resolvedIntent).toBe("benchmark_eval");
    expect(evalRoute.selected.map((a) => a.id)).toContain("huggingface");
    expect(evalRoute.selected.map((a) => a.id)).toContain("datasets");
  });

  it("normalizes alternate phrasings and matches relevance across primary + altQueries", () => {
    const alts = normalizeAltQueries("personal alignment", [
      "personal alignment",
      "  pluralistic alignment ",
      "personalized RLHF",
      "PLURALISTIC ALIGNMENT",
      "steerable preferences",
      "extra fourth ignored",
    ]);
    expect(alts).toEqual(["pluralistic alignment", "personalized RLHF", "steerable preferences"]);

    const nowMs = Date.parse("2026-12-30T00:00:00Z");
    const altHit = makeArtifact({
      id: "arxiv:2612.00001",
      kind: "paper",
      source: "arxiv",
      title: "Pluralistic Alignment with Steerable Reward Models",
      summary: "Value-diverse alignment across user groups.",
      publishedAt: "2026-12-15",
    });

    const withoutAlts = clusterAndRankArtifacts([altHit], {
      query: "personal alignment",
      sort: "relevance",
      nowMs,
    });
    const withAlts = clusterAndRankArtifacts([altHit], {
      query: "personal alignment",
      altQueries: ["pluralistic alignment"],
      sort: "relevance",
      nowMs,
    });

    expect(withAlts[0]!.relevance).toBeGreaterThan(withoutAlts[0]!.relevance);
    expect(withAlts[0]!.relevance).toBeGreaterThanOrEqual(0.9);
  });

  it("gates popularity by relevance and reserves fresh gem slots for new high-match work", () => {
    const nowMs = Date.parse("2026-12-30T00:00:00Z");

    const oldFamousLoose = makeArtifact({
      id: "github:giant/famous-ml",
      title: "giant/famous-ml",
      summary: "General machine learning framework with basic alignment helper.",
      publishedAt: "2021-01-01",
      updatedAt: "2022-06-01",
      metrics: { stars: 65_000 },
      sourceRank: 0,
    });

    const brandNewExact = makeArtifact({
      id: "github:indie/personal-alignment-kit",
      title: "indie/personal-alignment-kit",
      summary: "Personal alignment toolkit for per-user preference modeling.",
      publishedAt: "2026-12-10",
      updatedAt: "2026-12-28",
      metrics: { stars: 18 },
      sourceRank: 4,
    });

    const ranked = clusterAndRankArtifacts([oldFamousLoose, brandNewExact], {
      query: "personal alignment",
      sort: "relevance",
      nowMs,
    });
    expect(ranked[0]!.primary.id).toBe("github:indie/personal-alignment-kit");

    // Verify reserved fresh slots kick in for limit >= 8 when older popular hits fill top ranks
    const olderClassics = Array.from({ length: 8 }, (_, i) =>
      makeArtifact({
        id: `github:classic/personal-alignment-${i}`,
        title: `classic/personal-alignment-${i}`,
        summary: "Personal alignment benchmark and suite.",
        publishedAt: "2023-01-01",
        updatedAt: "2023-02-01",
        metrics: { stars: 40_000 - i * 1000 },
        sourceRank: i,
      }),
    );
    const freshGem = makeArtifact({
      id: "github:newlab/personal-alignment-2026",
      title: "newlab/personal-alignment-2026",
      summary: "Personal alignment preference tuning for local models.",
      publishedAt: "2026-12-20",
      updatedAt: "2026-12-25",
      metrics: { stars: 12 },
      sourceRank: 12,
    });

    const withFreshSlots = clusterAndRankArtifacts([...olderClassics, freshGem], {
      query: "personal alignment",
      sort: "relevance",
      limit: 8,
      nowMs,
      reserveFreshSlots: true,
    });
    const gemEntry = withFreshSlots.find((c) => c.primary.id === "github:newlab/personal-alignment-2026");
    expect(gemEntry).toBeDefined();
    expect(gemEntry?.isFreshGem).toBe(true);
  });

  it("extracts Pass-2 expansion buzzwords from structured tags and recurring title phrases", () => {
    const terms = extractExpansionTerms(
      "personal alignment",
      [
        {
          title: "Pluralistic Alignment: A Roadmap for Value-Diverse LLMs",
          tags: ["Pluralistic Alignment", "Artificial Intelligence", "RLHF"],
          source: "openalex",
          relevance: 0.72,
        },
        {
          title: "Pluralistic Alignment Benchmarks for Multi-User Preference Modeling",
          tags: ["Pluralistic Alignment", "Steerable Preferences"],
          source: "huggingface",
          relevance: 0.8,
        },
      ],
      { maxTerms: 2 },
    );

    expect(terms.length).toBeGreaterThanOrEqual(1);
    expect(terms[0]!.toLowerCase()).toContain("pluralistic");
  });

  it("extracts recurring key people/orgs across multiple clusters", () => {
    const clusters = clusterAndRankArtifacts(
      [
        makeArtifact({
          id: "arxiv:2612.11111",
          kind: "paper",
          source: "arxiv",
          title: "Personal Alignment via Sparse Steerable LoRA",
          authors: ["Taylor Sorensen", "Jane Doe"],
          publishedAt: "2026-12-10",
        }),
        makeArtifact({
          id: "github:tsorensen/personal-alignment-eval",
          kind: "repo",
          source: "github",
          title: "tsorensen/personal-alignment-eval",
          summary: "Personal alignment evaluation harness",
          authors: ["Taylor Sorensen"],
          publishedAt: "2026-12-12",
        }),
        makeArtifact({
          id: "blog:noise",
          kind: "webpage",
          source: "blogs",
          title: "Personal Alignment Notes",
          authors: ["Some Blog"],
          publishedAt: "2026-12-12",
        }),
      ],
      { query: "personal alignment", sort: "relevance" },
    );

    const people = extractKeyPeople(clusters);
    expect(people).toHaveLength(1);
    expect(people[0]!.name).toBe("Taylor Sorensen");
    expect(people[0]!.count).toBe(2);
    expect(people[0]!.sources).toEqual(expect.arrayContaining(["arxiv", "github"]));
  });

  it("runs multi-phrasing and Pass-2 buzzword search in engine.brief() and formats new sections", async () => {
    const seenGithubQueries: string[] = [];
    const registry = new SourceRegistry([
      makeMockAdapter("openalex", ["ai", "general"], () => [
        makeArtifact({
          id: "openalex:W1",
          kind: "paper",
          source: "openalex",
          title: "Pluralistic Alignment for Personalized Assistants",
          summary: "Personal alignment study across diverse users.",
          authors: ["Taylor Sorensen"],
          tags: ["Pluralistic Alignment", "Steerable Preferences"],
          publishedAt: "2026-12-01",
        }),
        makeArtifact({
          id: "openalex:W2",
          kind: "paper",
          source: "openalex",
          title: "Pluralistic Alignment Evaluation Suite",
          summary: "Personal alignment evaluation benchmark.",
          authors: ["Taylor Sorensen"],
          tags: ["Pluralistic Alignment"],
          publishedAt: "2026-12-05",
        }),
      ]),
      makeMockAdapter("github", ["ai", "general"], (q) => {
        seenGithubQueries.push(q.query);
        if (q.query.toLowerCase().includes("pluralistic")) {
          return [
            makeArtifact({
              id: "github:lab/pluralistic-eval",
              kind: "repo",
              source: "github",
              title: "lab/pluralistic-eval",
              summary: "Open benchmark for pluralistic alignment.",
              authors: ["Taylor Sorensen"],
              publishedAt: "2026-12-20",
              metrics: { stars: 45 },
            }),
          ];
        }
        return [];
      }),
    ]);

    const engine = new ResearchEngine(registry);
    // Stub inspect so the unit test stays 100% offline/hermetic
    engine.inspect = async (target: string) => ({
      target,
      kind: "paper",
      source: "openalex",
      title: target,
      url: `https://example.com/${target}`,
      links: [
        {
          type: "huggingface",
          url: "https://huggingface.co/datasets/uw-nlp/pluralistic-bench",
          label: "HF Dataset",
          canonicalKey: "hf:dataset:uw-nlp/pluralistic-bench",
        },
      ],
      canonicalKeys: [target],
      sections: [{ heading: "Abstract", content: "Pluralistic alignment findings." }],
    });

    const brief = await engine.brief({
      query: "personal alignment",
      altQueries: ["personalized RLHF"],
      domain: "ai",
      inspectTop: 1,
      enableTrailHop: true,
      enableTwoPass: true,
    });

    expect(seenGithubQueries).toContain("personal alignment");
    expect(seenGithubQueries).toContain("personalized RLHF");
    expect(seenGithubQueries.some((q) => q.toLowerCase().includes("pluralistic"))).toBe(true);
    expect(brief.discoveredTerms?.some((t) => t.toLowerCase().includes("pluralistic"))).toBe(true);
    expect(brief.keyPeople?.some((p) => p.name === "Taylor Sorensen")).toBe(true);
    expect(brief.trailDiscoveries?.linkedArtifacts[0]?.url).toContain("pluralistic-bench");

    const rendered = formatBriefOutput(brief);
    expect(rendered).toContain("Pass-2 discovered terms:");
    expect(rendered).toContain("Key recurring people / orgs:");
    expect(rendered).toContain("1-Hop Trail Discoveries");
    expect(rendered).toContain("pluralistic-bench");
  });

  it("preserves Pass-2 buzzword discoveries even when Round 1 completely fills `limit` and isolates cache by SAPHO_ENABLE_ARDIA", async () => {
    const registry = new SourceRegistry([
      makeMockAdapter("openalex", ["ai", "general"], () =>
        Array.from({ length: 6 }, (_, i) =>
          makeArtifact({
            id: `openalex:W${i}`,
            kind: "paper",
            source: "openalex",
            title: `Pluralistic Alignment Study ${i}`,
            summary: "Personal alignment modeling for diverse user values.",
            authors: ["Author A"],
            tags: ["Pluralistic Alignment"],
            publishedAt: "2026-10-01",
            sourceRank: i,
          }),
        ),
      ),
      makeMockAdapter("github", ["ai", "general"], (q) => {
        if (q.query.toLowerCase().includes("pluralistic")) {
          return [
            makeArtifact({
              id: "github:org/pluralistic-toolkit",
              kind: "repo",
              source: "github",
              title: "org/pluralistic-toolkit",
              summary: "Open-source toolkit for pluralistic alignment.",
              publishedAt: "2026-12-20",
              metrics: { stars: 60 },
            }),
          ];
        }
        return [];
      }),
    ]);

    const engine = new ResearchEngine(registry);
    engine.inspect = async (target: string) => ({
      target,
      kind: "paper",
      source: "openalex",
      title: target,
      url: `https://example.com/${target}`,
      links: [],
      canonicalKeys: [target],
      sections: [{ heading: "Abstract", content: "Summary." }],
    });

    // Round 1 returns 6 papers filling limit=5; Pass 2 github hit MUST survive into brief output
    const brief = await engine.brief({
      query: "personal alignment",
      domain: "ai",
      limit: 5,
      inspectTop: 1,
      enableTwoPass: true,
      enableTrailHop: false,
    });
    const allIds = [
      ...brief.deepDives.map((d) => d.cluster.primary.id),
      ...brief.additionalResults.map((c) => c.primary.id),
    ];
    expect(allIds).toContain("github:org/pluralistic-toolkit");

    // Verify SAPHO_ENABLE_ARDIA isolates cache entries
    let calls = 0;
    const cacheEngine = new ResearchEngine(
      new SourceRegistry([
        makeMockAdapter("github", ["ai", "general"], () => {
          calls += 1;
          return [makeArtifact({ id: `github:org/hit-${calls}`, title: "personal alignment" })];
        }),
      ]),
    );
    const prev = process.env.SAPHO_ENABLE_ARDIA;
    const prevLegacy = process.env.RESEARCH_MCP_ENABLE_ARDIA;
    try {
      delete process.env.SAPHO_ENABLE_ARDIA;
      delete process.env.RESEARCH_MCP_ENABLE_ARDIA;
      await cacheEngine.search({ query: "personal alignment", domain: "ai" });
      await cacheEngine.search({ query: "personal alignment", domain: "ai" });
      expect(calls).toBe(1);
      process.env.SAPHO_ENABLE_ARDIA = "1";
      await cacheEngine.search({ query: "personal alignment", domain: "ai" });
      expect(calls).toBe(2);
    } finally {
      if (prev === undefined) delete process.env.SAPHO_ENABLE_ARDIA;
      else process.env.SAPHO_ENABLE_ARDIA = prev;
      if (prevLegacy === undefined) delete process.env.RESEARCH_MCP_ENABLE_ARDIA;
      else process.env.RESEARCH_MCP_ENABLE_ARDIA = prevLegacy;
    }
  });
});

import { describe, expect, it } from "vitest";
import { ResearchEngine } from "../src/core/engine.js";
import {
  formatBriefOutput,
  formatInspectionOutput,
  formatPulseOutput,
  formatSearchOutput,
} from "../src/format.js";
import { buildArxivSearchQuery } from "../src/sources/arxiv.js";
import { SourceRegistry } from "../src/sources/registry.js";
import type {
  AdapterStatus,
  ResearchArtifact,
  SearchQuery,
  SourceAdapter,
  SourceSearchResult,
} from "../src/types.js";
import { countContentWords, distillLongQuery } from "../src/utils/query.js";

function makeFakeAdapter(
  id: SourceAdapter["id"],
  seenQueries: string[],
  responder?: (q: SearchQuery) => ResearchArtifact[],
): SourceAdapter {
  return {
    id,
    name: `Mock ${id}`,
    description: "mock",
    domains: ["ai", "software", "general"],
    async getStatus(): Promise<AdapterStatus> {
      return {
        id,
        name: `Mock ${id}`,
        available: true,
        configured: true,
        domains: ["ai", "software", "general"],
      };
    },
    async search(query: SearchQuery): Promise<SourceSearchResult> {
      seenQueries.push(query.query);
      return {
        source: id,
        artifacts: responder ? responder(query) : [],
        durationMs: 5,
      };
    },
  };
}

describe("Eval v3 improvements: long-query distillation", () => {
  it("distills 10+ word queries into complementary leading and trailing core phrasings", () => {
    const q =
      "training-free staged prefix pruning test-time scaling whole-response verifier multi-stage drift";
    expect(countContentWords(q)).toBeGreaterThanOrEqual(7);

    const distilled = distillLongQuery(q);
    expect(distilled.length).toBe(2);
    // Generic modifier "training-free" should be filtered out
    expect(distilled[0]!.toLowerCase()).not.toContain("training-free");
    // Trailing high-signal concepts ("verifier", "drift") must survive in variant 2
    expect(distilled[1]!.toLowerCase()).toContain("verifier");
    expect(distilled[1]!.toLowerCase()).toContain("drift");
    // Each variant stays concise (<= 4 words)
    for (const v of distilled) {
      expect(v.split(/\s+/).length).toBeLessThanOrEqual(4);
    }
  });

  it("leaves short queries, URLs, and explicit arXiv/DOI IDs untouched", () => {
    expect(distillLongQuery("staged conditional resampling")).toEqual([]);
    expect(distillLongQuery("rusqlite libsql turso mvcc")).toEqual([]);
    expect(distillLongQuery("https://arxiv.org/abs/2612.27736")).toEqual([]);
    expect(
      distillLongQuery("verify arXiv 2612.27736 staged prefix pruning verifier drift mechanism"),
    ).toEqual([]);
  });

  it("drops generic modifiers across the full query in buildArxivSearchQuery", () => {
    const q =
      "late 2026 training-free open-weight frozen staged prefix pruning whole-response verifier drift";
    const sq = buildArxivSearchQuery(
      q,
      { query: q, domain: "ai", recency: "any", sort: "relevance", limit: 8 },
      { maxTerms: 4 },
    );
    expect(sq).not.toContain("training-free");
    expect(sq).not.toContain("open-weight");
    expect(sq).not.toContain("frozen");
    expect(sq).toContain("all:staged");
    expect(sq).toContain("all:prefix");
  });

  it("auto-fans out distilled phrasings in search() on long queries, but not on short ones", async () => {
    const seenLong: string[] = [];
    const registryLong = new SourceRegistry([makeFakeAdapter("arxiv", seenLong)]);
    const engineLong = new ResearchEngine(registryLong);

    const longQ =
      "training-free staged prefix pruning test-time scaling whole-response verifier multi-stage drift";
    const resLong = await engineLong.search({
      query: longQ,
      sources: ["arxiv"],
      noCache: true,
    });
    expect(resLong.autoDistilledQueries?.length).toBe(2);
    expect(seenLong.length).toBe(3); // primary + 2 auto-distilled
    expect(seenLong.some((q) => q.toLowerCase().includes("drift"))).toBe(true);

    const seenShort: string[] = [];
    const registryShort = new SourceRegistry([makeFakeAdapter("arxiv", seenShort)]);
    const engineShort = new ResearchEngine(registryShort);
    const resShort = await engineShort.search({
      query: "staged conditional resampling",
      sources: ["arxiv"],
      noCache: true,
    });
    expect(resShort.autoDistilledQueries).toBeUndefined();
    expect(seenShort).toEqual(["staged conditional resampling"]);
  });

  it("shortens overlong queries in pulse() without adding extra adapter calls", async () => {
    const seen: string[] = [];
    const registry = new SourceRegistry([makeFakeAdapter("arxiv", seen)]);
    const engine = new ResearchEngine(registry);

    const longQ =
      "training-free staged prefix pruning test-time scaling whole-response verifier multi-stage drift";
    const pulse = await engine.pulse({ query: longQ, domain: "math", noCache: true });

    expect(pulse.query).toBe(longQ);
    expect(pulse.autoDistilledQuery).toBeTruthy();
    expect(seen.length).toBe(1);
    expect(seen[0]!.split(/\s+/).length).toBeLessThanOrEqual(4);
  });
});

describe("Eval v3 improvements: citation-ready output formatting", () => {
  it("appends a Cite footer with canonical URL and primary linked URLs on inspect", () => {
    const rendered = formatInspectionOutput({
      target: "crates:rusqlite",
      kind: "package",
      source: "packages",
      title: "rusqlite (0.44.0)",
      url: "https://crates.io/crates/rusqlite",
      links: [
        { type: "github", url: "https://github.com/rusqlite/rusqlite", label: "Repository" },
        { type: "other", url: "https://example.com/blog", label: "Blog" },
      ],
      canonicalKeys: ["crates:rusqlite", "github:rusqlite/rusqlite"],
      sections: [{ heading: "README", content: "Long README body..." }],
    });

    expect(rendered).toContain("**Cite**: https://crates.io/crates/rusqlite");
    expect(rendered).toContain("Repository: https://github.com/rusqlite/rusqlite");
    expect(rendered.trimEnd().endsWith("https://github.com/rusqlite/rusqlite")).toBe(true);
  });

  it("shows CLI-aligned tips, citation reminder, and long-query hint in search/pulse/brief", () => {
    const emptyLongSearch = formatSearchOutput({
      query:
        "training-free staged prefix pruning test-time scaling whole-response verifier multi-stage drift",
      autoDistilledQueries: ["staged prefix pruning test-time", "scaling whole-response verifier drift"],
      resolvedDomain: "ai",
      sourcesQueried: ["arxiv"],
      skippedUnconfigured: ["x"],
      sourceStats: [{ source: "arxiv", count: 0, durationMs: 20 }],
      totalArtifacts: 0,
      clusters: [],
    });
    expect(emptyLongSearch).toContain("Auto-shortened long query:");
    expect(emptyLongSearch).toContain("sapho sources");
    expect(emptyLongSearch).toContain("long queries often miss strict APIs");
    expect(emptyLongSearch).not.toContain("list_sources");

    const pulseText = formatPulseOutput({
      query: "rusqlite latest version",
      resolvedDomain: "software",
      sourcesQueried: ["packages"],
      durationMs: 120,
      warnings: [],
      clusters: [
        {
          primary: {
            id: "crates:rusqlite",
            kind: "package",
            source: "packages",
            title: "crate: rusqlite (0.44.0)",
            url: "https://crates.io/crates/rusqlite",
            summary: "Ergonomic wrapper for SQLite",
            authors: [],
            metrics: {},
            tags: [],
            links: [],
            canonicalKeys: ["crates:rusqlite"],
          },
          corroborations: [],
          sources: ["packages"],
          canonicalKeys: ["crates:rusqlite"],
          allLinks: [],
          relevance: 1,
          score: 10,
        },
      ],
    });
    expect(pulseText).toContain("Cite full `https://` URLs");

    // Brief preserves citation footer even when truncated to maxChars
    const briefText = formatBriefOutput({
      query: "staged conditional resampling",
      resolvedDomain: "ai",
      sourcesQueried: ["arxiv"],
      totalArtifacts: 1,
      maxChars: 500,
      warnings: [],
      deepDives: [
        {
          cluster: {
            primary: {
              id: "arxiv:2612.27736",
              kind: "paper",
              source: "arxiv",
              title: "Inference Scaling",
              url: "https://arxiv.org/abs/2612.27736",
              summary: "A".repeat(1200),
              authors: [],
              metrics: {},
              tags: [],
              links: [],
              canonicalKeys: ["arxiv:2612.27736"],
            },
            corroborations: [],
            sources: ["arxiv"],
            canonicalKeys: ["arxiv:2612.27736"],
            allLinks: [],
            relevance: 1,
            score: 10,
          },
        },
      ],
      additionalResults: [],
    });
    expect(briefText).toContain("Cite full `https://` URLs");
    expect(briefText.length).toBeLessThanOrEqual(505);
  });

  it("never crashes extractKeyPeople when an upstream API returns malformed non-string authors", async () => {
    const seen: string[] = [];
    const malformedAdapter = makeFakeAdapter("openreview", seen, () => [
      {
        id: "openreview:abc",
        kind: "paper",
        source: "openreview",
        title: "Staged Conditional Resampling",
        url: "https://openreview.net/forum?id=abc",
        summary: "Test-time scaling with verifiers.",
        authors: [null as unknown as string, { name: "Ada Lovelace" } as unknown as string, "Grace Hopper"],
        metrics: {},
        tags: [],
        links: [],
        canonicalKeys: ["openreview:abc"],
      },
    ]);
    const engine = new ResearchEngine(new SourceRegistry([malformedAdapter]));
    const res = await engine.search({
      query: "staged conditional resampling",
      sources: ["openreview"],
      noCache: true,
    });
    expect(res.clusters.length).toBe(1);
  });
});

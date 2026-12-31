import { describe, expect, it } from "vitest";
import { parseLiveBenchCsv } from "../src/sources/benchmarks.js";
import { DEFAULT_BLOG_FEEDS } from "../src/sources/blogs.js";
import { DEFAULT_DOCS_SOURCES, matchDocsVendors, parseLlmsTxt } from "../src/sources/docs.js";
import { extractExplicitRepos } from "../src/sources/github-releases.js";
import { matchLobstersTags } from "../src/sources/lobsters.js";
import { SourceRegistry } from "../src/sources/registry.js";

describe("PR 2: High-Signal Missing Sources", () => {
  it("registers all 4 new zero-key adapters in SourceRegistry and routes them by intent", async () => {
    const registry = new SourceRegistry();
    expect(registry.get("github_releases")).toBeDefined();
    expect(registry.get("docs")).toBeDefined();
    expect(registry.get("lobsters")).toBeDefined();
    expect(registry.get("benchmarks")).toBeDefined();

    const releaseRoute = await registry.selectAdapters({
      query: "duckdb v1.2 breaking change release notes",
      domain: "auto",
    });
    expect(releaseRoute.resolvedIntent).toBe("release_bug");
    expect(releaseRoute.selected.map((a) => a.id)).toEqual(
      expect.arrayContaining(["github_releases", "docs", "lobsters"]),
    );

    const benchRoute = await registry.selectAdapters({
      query: "best open-weights coding model swe-bench leaderboard",
      domain: "auto",
    });
    expect(benchRoute.resolvedIntent).toBe("benchmark_eval");
    expect(benchRoute.selected.map((a) => a.id)).toContain("benchmarks");
  });

  it("extracts explicit GitHub owner/repo slugs cleanly while ignoring non-repo slashes", () => {
    expect(
      extractExplicitRepos(
        "check duckdb/duckdb and vllm-project/vllm CI/CD js/ts cjs/umd cjs/esm read/write v1/v2 10/20",
      ),
    ).toEqual(["duckdb/duckdb", "vllm-project/vllm"]);
  });

  it("parses llms.txt markdown link indexes with section headings and matches vendor aliases", () => {
    const sample = `
# Anthropic Docs

## Prompt Caching
- [Prompt caching guide](https://docs.anthropic.com/en/docs/build-with-claude/prompt-caching): Reduce cost and latency with prompt caching.
- [Batch API](/en/docs/build-with-claude/batch-processing) - Async 50% discount batches.

## Changelogs
- [API Release Notes](https://docs.anthropic.com/en/release-notes/api): Latest API updates.
`;
    const parsed = parseLlmsTxt(sample, "https://docs.anthropic.com/llms.txt");
    expect(parsed).toHaveLength(3);
    expect(parsed[0]).toEqual({
      title: "Prompt caching guide",
      url: "https://docs.anthropic.com/en/docs/build-with-claude/prompt-caching",
      description: "Reduce cost and latency with prompt caching.",
      section: "Prompt Caching",
    });
    expect(parsed[1]!.url).toBe("https://docs.anthropic.com/en/docs/build-with-claude/batch-processing");
    expect(parsed[2]!.section).toBe("Changelogs");

    const vendors = matchDocsVendors("anthropic prompt caching and cloudflare workers", DEFAULT_DOCS_SOURCES);
    expect(vendors.map((v) => v.name)).toEqual(
      expect.arrayContaining(["Anthropic Docs", "Cloudflare Developers"]),
    );
    expect(matchDocsVendors("riemann hypothesis zeta zeros", DEFAULT_DOCS_SOURCES)).toHaveLength(0);
  });

  it("parses LiveBench CSV rows into overall, coding, math, and reasoning averages", () => {
    const csv = [
      "model,AMPS_Hard,code_generation,python,math_comp,spatial,zebra_puzzle",
      "model-alpha,90,80,70,80,60,80",
      "model-beta,50,60,50,40,50,50",
    ].join("\n");

    const rows = parseLiveBenchCsv(csv);
    expect(rows).toHaveLength(2);
    expect(rows[0]!.model).toBe("model-alpha");
    expect(rows[0]!.coding).toBe(75);
    expect(rows[0]!.math).toBe(85);
    expect(rows[0]!.reasoning).toBe(70);
    expect(rows[0]!.overall).toBeGreaterThan(rows[1]!.overall);
  });

  it("maps Lobste.rs query terms to known system/programming tags and includes expanded blog feeds", () => {
    expect(matchLobstersTags("rust compiler performance")).toEqual(
      expect.arrayContaining(["rust", "compilers"]),
    );
    expect(DEFAULT_BLOG_FEEDS.length).toBeGreaterThanOrEqual(20);
    expect(DEFAULT_BLOG_FEEDS.some((f) => f.name.includes("PyTorch"))).toBe(true);
    expect(DEFAULT_BLOG_FEEDS.some((f) => f.name.includes("BAIR"))).toBe(true);
    expect(DEFAULT_BLOG_FEEDS.some((f) => f.name.includes("Qwen"))).toBe(true);
  });
});

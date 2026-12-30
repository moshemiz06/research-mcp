import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { runCli } from "../src/cli.js";
import { ResearchEngine } from "../src/core/engine.js";
import { extractMatchingBlocks } from "../src/core/inspectors.js";
import { clusterAndRankArtifacts } from "../src/core/linker.js";
import { addWatch, loadRadarState, runRadar } from "../src/core/radar.js";
import { formatBriefOutput, formatInspectionOutput, formatPulseOutput } from "../src/format.js";
import { buildArxivSearchQuery } from "../src/sources/arxiv.js";
import { BlogsAdapter, resetBlogMemoryCache } from "../src/sources/blogs.js";
import { parseGhHostsYamlToken } from "../src/sources/github.js";
import { HackerNewsAdapter } from "../src/sources/hackernews.js";
import { normalizeRedditPost } from "../src/sources/reddit.js";
import { SourceRegistry } from "../src/sources/registry.js";
import { unwrapArdiaJson } from "../src/sources/x.js";
import { parseVttTranscript, parseYouTubeSearchHtml } from "../src/sources/youtube.js";
import type { ResearchArtifact, SearchQuery, SourceAdapter, SourceId } from "../src/types.js";
import { DiskTtlCache, HostBackoff } from "../src/utils/cache.js";
import {
  classifyUrl,
  dedupeLinks,
  normalizeArxivId,
  normalizeGithubRepo,
} from "../src/utils/identifiers.js";
import { extractComparisonEntities } from "../src/utils/query.js";

describe("regression suite from code review", () => {
  it("unwraps Ardia CLI 0.2.x {success,data:{value,logs},error} envelopes and throws on failure", () => {
    const ok = unwrapArdiaJson<{ answer: string }>(
      JSON.stringify({
        success: true,
        data: { value: { answer: "hello" }, logs: [] },
        error: null,
      }),
    );
    expect(ok).toEqual({ answer: "hello" });

    expect(() =>
      unwrapArdiaJson(
        JSON.stringify({
          success: false,
          data: null,
          error: { message: "Tab closed" },
        }),
      ),
    ).toThrow("Tab closed");
  });

  it("scores exact multi-word phrase matches symmetrically (machine learning, MCP, LLM, open source)", () => {
    const pairs: Array<[string, string]> = [
      ["machine learning", "A Practical Guide to Machine Learning"],
      ["Model Context Protocol", "Building a Model Context Protocol Server"],
      ["Large Language Models", "Evaluating Large Language Models on Code"],
      ["open source", "An Open Source Toolkit for Science"],
    ];

    for (const [query, title] of pairs) {
      const art: ResearchArtifact = {
        id: `test:${query}`,
        kind: "paper",
        source: "arxiv",
        title,
        url: "https://example.com/1",
        summary: title,
        authors: [],
        metrics: {},
        tags: [],
        links: [],
        canonicalKeys: [`test:${query}`],
        sourceRank: 0,
      };
      const clusters = clusterAndRankArtifacts([art], { query, sort: "relevance" });
      expect(clusters).toHaveLength(1);
      expect(clusters[0]!.relevance).toBeGreaterThanOrEqual(0.95);
    }
  });

  it("does not falsely fuzzy-merge unrelated papers with generic prefixes, distinct versions, em-dash subtitles, or distinct arXiv IDs", () => {
    const mk = (id: string, title: string, key: string): ResearchArtifact => ({
      id,
      kind: "paper",
      source: "arxiv",
      title,
      url: `https://arxiv.org/abs/${id}`,
      summary: title,
      authors: [],
      metrics: {},
      tags: [],
      links: [],
      canonicalKeys: [key],
      sourceRank: 0,
    });

    const c1 = clusterAndRankArtifacts(
      [
        mk("1", "Deep Learning: Forest Mapping", "arxiv:2601.00001"),
        mk("2", "Deep Learning: Cardiac Imaging", "arxiv:2601.00002"),
      ],
      { query: "deep learning", sort: "relevance" },
    );
    expect(c1).toHaveLength(2);

    const c2 = clusterAndRankArtifacts(
      [
        mk("3", "Llama 2: Open Foundation Models", "arxiv:2307.09288"),
        mk("4", "Llama 3: Open Foundation Models", "arxiv:2407.21783"),
      ],
      { query: "llama foundation models", sort: "relevance" },
    );
    expect(c2).toHaveLength(2);

    const c3 = clusterAndRankArtifacts(
      [
        mk("5", "A Survey of Modern Database Systems — Storage Engines", "arxiv:2602.00001"),
        mk("6", "A Survey of Modern Database Systems — Query Optimizers", "arxiv:2602.00002"),
      ],
      { query: "database systems survey", sort: "relevance" },
    );
    expect(c3).toHaveLength(2);
  });

  it("validates GitHub hosts, handles git+https URLs, rejects IEEE DOIs as arXiv IDs, and preserves distinct paper links", () => {
    expect(normalizeGithubRepo("https://gitlab.com/acme/project")).toBeUndefined();
    expect(normalizeGithubRepo("git+https://github.com/MyOrg/OtherRepo.git")).toBe(
      "myorg/otherrepo",
    );
    expect(normalizeGithubRepo("git@github.com:MyOrg/OtherRepo.git")).toBe("myorg/otherrepo");

    expect(normalizeArxivId("10.1109/demo.2019.01234")).toBeUndefined();
    expect(normalizeArxivId("https://doi.org/10.1109/demo.2019.01234")).toBeUndefined();
    expect(normalizeArxivId("10.48550/arXiv.2606.13707")).toBe("2606.13707");

    const pdf = classifyUrl("https://arxiv.org/pdf/2606.13707.pdf");
    expect(pdf.link.type).toBe("pdf");
    expect(pdf.link.url).toBe("https://arxiv.org/pdf/2606.13707.pdf");

    const deduped = dedupeLinks([
      { type: "arxiv", url: "https://arxiv.org/abs/2606.13707", canonicalKey: "arxiv:2606.13707" },
      { type: "pdf", url: "https://arxiv.org/pdf/2606.13707.pdf", canonicalKey: "arxiv:2606.13707" },
      {
        type: "huggingface",
        url: "https://huggingface.co/papers/2606.13707",
        canonicalKey: "arxiv:2606.13707",
      },
    ]);
    expect(deduped).toHaveLength(3);
  });

  it("isolates throwing adapters via Promise.allSettled and enforces unified recency cutoff", async () => {
    const crashing: SourceAdapter = {
      id: "huggingface",
      name: "Crashing HF",
      description: "throws",
      domains: ["ai"],
      async getStatus() {
        return { id: "huggingface", name: "Crashing HF", available: true, configured: true, domains: ["ai"] };
      },
      async search() {
        throw new Error("simulated null crash");
      },
    };
    const healthy: SourceAdapter = {
      id: "github",
      name: "Healthy GH",
      description: "ok",
      domains: ["ai"],
      async getStatus() {
        return { id: "github", name: "Healthy GH", available: true, configured: true, domains: ["ai"] };
      },
      async search() {
        return {
          source: "github",
          durationMs: 2,
          artifacts: [
            {
              id: "github:org/stale",
              kind: "repo",
              source: "github",
              title: "org/stale",
              url: "https://github.com/org/stale",
              summary: "Old agent repo",
              authors: [],
              updatedAt: "2003-01-01T00:00:00Z",
              metrics: { stars: 10 },
              tags: [],
              links: [],
              canonicalKeys: ["github:org/stale"],
              sourceRank: 0,
            },
            {
              id: "github:org/fresh",
              kind: "repo",
              source: "github",
              title: "org/fresh",
              url: "https://github.com/org/fresh",
              summary: "Fresh agent orchestration repo",
              authors: [],
              updatedAt: new Date().toISOString(),
              metrics: { stars: 50 },
              tags: [],
              links: [],
              canonicalKeys: ["github:org/fresh"],
              sourceRank: 1,
            },
          ],
        };
      },
    };

    const engine = new ResearchEngine(new SourceRegistry([crashing, healthy]));
    const out = await engine.search({ query: "agent orchestration", domain: "ai", recency: "week" });
    expect(out.clusters.map((c) => c.primary.id)).toEqual(["github:org/fresh"]);
    expect(out.sourceStats.find((s) => s.source === "huggingface")?.warning).toContain(
      "simulated null crash",
    );
  });

  it("preserves concurrent watches, surfaces total outages without advancing lastCheckedAt, and throws on corrupt radar JSON", async () => {
    const dir = await mkdtemp(join(tmpdir(), "research-mcp-radar-reg-"));
    const statePath = join(dir, "state.json");
    try {
      await addWatch("topic one", { statePath });

      // Simulate a concurrent watch add happening DURING the search call
      const slowAdapter: SourceAdapter = {
        id: "github",
        name: "Slow GH",
        description: "slow",
        domains: ["general"],
        async getStatus() {
          return { id: "github", name: "Slow GH", available: true, configured: true, domains: ["general"] };
        },
        async search() {
          await addWatch("topic two", { statePath });
          return {
            source: "github",
            durationMs: 5,
            artifacts: [],
            warning: "network down",
          };
        },
      };

      const engine = new ResearchEngine(new SourceRegistry([slowAdapter]));
      const out = await runRadar(engine, { statePath, topic: "topic one" });
      expect(out.reports[0]!.allSourcesFailed).toBe(true);

      const saved = await loadRadarState(statePath);
      // Concurrent watch "topic two" survived, and failed "topic one" did not advance lastCheckedAt
      expect(saved.watches.map((w) => w.query).sort()).toEqual(["topic one", "topic two"]);
      expect(saved.watches.find((w) => w.query === "topic one")?.lastCheckedAt).toBeUndefined();

      // Corrupt JSON throws cleanly instead of silently wiping state
      await writeFile(statePath, "{not valid json", "utf8");
      await expect(loadRadarState(statePath)).rejects.toThrow("invalid JSON");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("strictly enforces the brief maxChars budget and validates CLI flags", async () => {
    const longText = "x".repeat(4000);
    const makeDive = (i: number) => ({
      cluster: {
        primary: {
          id: `arxiv:2601.0000${i}`,
          kind: "paper" as const,
          source: "arxiv" as const,
          title: `Paper ${i}: Agent Orchestration`,
          url: `https://arxiv.org/abs/2601.0000${i}`,
          summary: longText,
          authors: [],
          metrics: {},
          tags: [],
          links: [],
          canonicalKeys: [`arxiv:2601.0000${i}`],
        },
        corroborations: [],
        sources: ["arxiv" as const],
        canonicalKeys: [`arxiv:2601.0000${i}`],
        allLinks: [],
        relevance: 0.9,
        score: 5,
      },
      inspection: {
        target: `arxiv:2601.0000${i}`,
        kind: "paper" as const,
        source: "arxiv" as const,
        title: `Paper ${i}`,
        url: `https://arxiv.org/abs/2601.0000${i}`,
        links: [],
        canonicalKeys: [`arxiv:2601.0000${i}`],
        sections: [{ heading: "Abstract", content: longText }],
      },
    });

    const rendered = formatBriefOutput({
      query: "agent orchestration",
      resolvedDomain: "ai",
      sourcesQueried: ["arxiv"],
      totalArtifacts: 5,
      maxChars: 3000,
      deepDives: [makeDive(1), makeDive(2), makeDive(3), makeDive(4), makeDive(5)],
      additionalResults: [],
      warnings: [],
    });
    expect(rendered.length).toBeLessThanOrEqual(3000);

    await expect(runCli(["search", "test", "--sources", "--json"])).rejects.toThrow(
      'Flag "--sources" requires a value',
    );
    await expect(runCli(["watch", "add", "test", "--domain", "notadomain"])).rejects.toThrow(
      'Invalid --domain "notadomain"',
    );
  });

  it("extracts comparison entities, preserves flagship repos under multi-entity queries, and dampens 0-like social posts", () => {
    const ents = extractComparisonEntities("embedded SQLite libSQL Turso DuckDB vector sync");
    expect(ents.map((e) => e.raw)).toEqual(["libSQL", "Turso", "DuckDB"]);
    expect(ents.find((e) => e.raw === "DuckDB")?.distinctive).toBe(true);

    const vllmEnts = extractComparisonEntities("vLLM SGLang TensorRT-LLM quantization");
    expect(vllmEnts.map((e) => e.raw)).toEqual(["vLLM", "SGLang", "TensorRT-LLM"]);

    const nowIso = new Date().toISOString();
    const ranked = clusterAndRankArtifacts(
      [
        {
          id: "bsky:noise1",
          kind: "post",
          source: "bluesky",
          title: "TIL Turso libSQL SQLite embedded vector sync — @random.bsky.social",
          url: "https://bsky.app/profile/random.bsky.social/post/1",
          summary: "Turso libSQL SQLite DuckDB embedded vector sync thought",
          authors: ["@random.bsky.social"],
          publishedAt: nowIso,
          metrics: { likes: 0, reposts: 0, comments: 0 },
          tags: [],
          links: [{ type: "discussion", url: "https://bsky.app/profile/random.bsky.social/post/1" }],
          canonicalKeys: ["bsky:noise1"],
          sourceRank: 0,
        },
        {
          id: "github:duckdb/duckdb",
          kind: "repo",
          source: "github",
          title: "duckdb/duckdb",
          url: "https://github.com/duckdb/duckdb",
          summary: "DuckDB is an analytical in-process SQL database management system",
          authors: ["duckdb"],
          publishedAt: "2020-01-01T00:00:00Z",
          updatedAt: nowIso,
          metrics: { stars: 44_000 },
          tags: ["C++", "sql", "database"],
          links: [{ type: "github", url: "https://github.com/duckdb/duckdb", canonicalKey: "github:duckdb/duckdb" }],
          canonicalKeys: ["github:duckdb/duckdb"],
          sourceRank: 1,
        },
        {
          id: "github:tursodatabase/libsql",
          kind: "repo",
          source: "github",
          title: "tursodatabase/libsql",
          url: "https://github.com/tursodatabase/libsql",
          summary: "libSQL is a fork of SQLite that is both Open Source, and Open Contributions.",
          authors: ["tursodatabase"],
          publishedAt: "2022-01-01T00:00:00Z",
          updatedAt: nowIso,
          metrics: { stars: 17_500 },
          tags: ["Rust", "sqlite"],
          links: [{ type: "github", url: "https://github.com/tursodatabase/libsql", canonicalKey: "github:tursodatabase/libsql" }],
          canonicalKeys: ["github:tursodatabase/libsql"],
          sourceRank: 2,
        },
      ],
      { query: "embedded SQLite libSQL Turso DuckDB vector sync", sort: "relevance" },
    );

    // Both flagship repos must survive the relevance floor and outrank the 0-like Bluesky post
    expect(ranked[0]!.primary.kind).toBe("repo");
    expect(ranked[1]!.primary.kind).toBe("repo");
    const ids = ranked.map((c) => c.primary.id);
    expect(ids.slice(0, 2).sort()).toEqual(["github:duckdb/duckdb", "github:tursodatabase/libsql"]);
  });

  it("persists and expires DiskTtlCache entries safely and renders license/install metadata in inspect output", async () => {
    const dir = await mkdtemp(join(tmpdir(), "research-mcp-diskcache-"));
    try {
      const cache = new DiskTtlCache<{ value: number }>({
        namespace: "test",
        dir,
        defaultTtlMs: 60_000,
        enabled: true,
      });
      expect(await cache.get("missing")).toBeUndefined();
      await cache.set("k1", { value: 42 });
      expect(await cache.get("k1")).toEqual({ value: 42 });
      await cache.set("expired", { value: 1 }, -10);
      expect(await cache.get("expired")).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }

    const formatted = formatInspectionOutput({
      target: "crates:libsql",
      kind: "package",
      source: "packages",
      title: "crate: libsql (0.9.0)",
      url: "https://crates.io/crates/libsql",
      links: [],
      canonicalKeys: ["crates:libsql"],
      sections: [],
      meta: { license: "MIT", installCommand: "cargo add libsql" },
    });
    expect(formatted).toContain("- **License**: MIT");
    expect(formatted).toContain("- **Install**: `cargo add libsql`");
  });

  it("extracts matching markdown sections with --grep, prunes oversized disk cache, trips host backoff, and parses gh hosts.yml", async () => {
    const doc = [
      "# Huge Model Card",
      "Intro boilerplate paragraph ".repeat(40),
      "## Retrieval Usage",
      "Use this exact query instruction prefix for short queries:",
      "```python\ninstruction = 'Represent this sentence for searching relevant passages:'\n```",
      "## License",
      "MIT License",
    ].join("\n\n");
    const grepped = extractMatchingBlocks(doc, "instruction|prefix", 1200);
    expect(grepped).toContain("## Retrieval Usage");
    expect(grepped).toContain("Represent this sentence for searching relevant passages:");
    expect(grepped).not.toContain("Intro boilerplate paragraph");

    const token = parseGhHostsYamlToken(
      "github.com:\n    user: alice\n    oauth_token: gho_test_token_123\n    git_protocol: https\n",
    );
    expect(token).toBe("gho_test_token_123");

    // Multi-account hosts.yml must return undefined so we fall back to `gh auth token`
    const multiAccount = parseGhHostsYamlToken(
      "github.com:\n    users:\n        alice:\n            oauth_token: gho_alice\n        bob:\n            oauth_token: gho_bob\n    user: bob\n",
    );
    expect(multiAccount).toBeUndefined();

    // Long single block with match near end must window around the match instead of truncating it away
    const longSingleBlock = `${"filler word ".repeat(200)}TARGET_MAGIC_TOKEN is here at the end.`;
    const windowed = extractMatchingBlocks(longSingleBlock, "TARGET_MAGIC_TOKEN", 250);
    expect(windowed).toContain("TARGET_MAGIC_TOKEN");

    // Oversized batch inspect (>5 targets) must throw explicitly instead of silently dropping targets
    const testEngine = new ResearchEngine(new SourceRegistry([]));
    await expect(
      testEngine.inspectBatch(["a/1", "a/2", "a/3", "a/4", "a/5", "a/6"]),
    ).rejects.toThrow("up to 5 targets");

    const dir = await mkdtemp(join(tmpdir(), "research-mcp-backoff-"));
    try {
      const backoff = new HostBackoff({ dir: join(dir, "backoff"), enabled: true });
      expect(await backoff.getActive("openalex")).toBeUndefined();
      await backoff.trip("openalex", 30_000, "HTTP 429");
      const active = await backoff.getActive("openalex");
      expect(active?.reason).toBe("HTTP 429");

      const cache = new DiskTtlCache<number>({
        namespace: "prune",
        dir: join(dir, "cache"),
        defaultTtlMs: 60_000,
        maxFiles: 3,
        enabled: true,
      });
      await cache.set("a", 1);
      await cache.set("b", 2);
      await cache.set("c", 3);
      await cache.set("d", 4);
      // After exceeding maxFiles=3, pruning trims down to <=3
      const pruned = await cache.pruneIfOversized();
      expect(pruned).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("spreads multi-entity brief deep dives across distinct compared entities", async () => {
    const nowIso = new Date().toISOString();
    const adapter: SourceAdapter = {
      id: "github",
      name: "Mock GH",
      description: "mock",
      domains: ["software", "general"],
      async getStatus() {
        return { id: "github", name: "Mock GH", available: true, configured: true, domains: ["software"] };
      },
      async search() {
        return {
          source: "github",
          durationMs: 5,
          artifacts: [
            {
              id: "github:yjs/yjs",
              kind: "repo",
              source: "github",
              title: "yjs/yjs",
              url: "https://github.com/yjs/yjs",
              summary: "Yjs CRDT framework",
              authors: ["yjs"],
              updatedAt: nowIso,
              metrics: { stars: 22_000 },
              tags: ["crdt"],
              links: [],
              canonicalKeys: ["github:yjs/yjs"],
              sourceRank: 0,
            },
            {
              id: "github:yjs/y-websocket",
              kind: "repo",
              source: "github",
              title: "yjs/y-websocket",
              url: "https://github.com/yjs/y-websocket",
              summary: "Yjs websocket provider",
              authors: ["yjs"],
              updatedAt: nowIso,
              metrics: { stars: 15_000 },
              tags: ["crdt"],
              links: [],
              canonicalKeys: ["github:yjs/y-websocket"],
              sourceRank: 1,
            },
            {
              id: "github:automerge/automerge",
              kind: "repo",
              source: "github",
              title: "automerge/automerge",
              url: "https://github.com/automerge/automerge",
              summary: "Automerge CRDT in Rust and TypeScript",
              authors: ["automerge"],
              updatedAt: nowIso,
              metrics: { stars: 5000 },
              tags: ["crdt"],
              links: [],
              canonicalKeys: ["github:automerge/automerge"],
              sourceRank: 2,
            },
            {
              id: "github:loro-dev/loro",
              kind: "repo",
              source: "github",
              title: "loro-dev/loro",
              url: "https://github.com/loro-dev/loro",
              summary: "Loro Rust CRDT with TS bindings",
              authors: ["loro-dev"],
              updatedAt: nowIso,
              metrics: { stars: 6000 },
              tags: ["crdt"],
              links: [],
              canonicalKeys: ["github:loro-dev/loro"],
              sourceRank: 3,
            },
          ],
        };
      },
    };

    const engine = new ResearchEngine(new SourceRegistry([adapter]));
    // Stub inspect so the test stays 100% offline
    engine.inspect = async (target: string) => ({
      target,
      kind: "repo",
      source: "github",
      title: target,
      url: `https://github.com/${target.replace(/^github:/, "")}`,
      links: [],
      canonicalKeys: [target],
      sections: [],
    });

    const out = await engine.brief({
      query: "Yjs Automerge Loro Rust TypeScript CRDT",
      domain: "software",
      includeSaved: false,
      inspectTop: 3,
    });
    const inspectedIds = out.deepDives.map((d) => d.cluster.primary.id).sort();
    expect(inspectedIds).toEqual([
      "github:automerge/automerge",
      "github:loro-dev/loro",
      "github:yjs/yjs",
    ]);
  });

  it("parses YouTube search HTML, deduplicates VTT transcripts, normalizes Reddit posts, and formats categorized Landscape + Fast Pulse outputs", () => {
    const fakeYtHtml = `<script>var ytInitialData = ${JSON.stringify({
      contents: {
        twoColumnSearchResultsRenderer: {
          primaryContents: {
            sectionListRenderer: {
              contents: [
                {
                  itemSectionRenderer: {
                    contents: [
                      {
                        videoRenderer: {
                          videoId: "abc12345678",
                          title: { runs: [{ text: "Building Fast CRDTs in Rust" }] },
                          ownerText: { runs: [{ text: "SystemsConf" }] },
                          lengthText: { simpleText: "32:10" },
                          viewCountText: { simpleText: "14,200 views" },
                          publishedTimeText: { simpleText: "2 months ago" },
                          descriptionSnippet: { runs: [{ text: "Deep dive into Loro and Yjs internals." }] },
                        },
                      },
                    ],
                  },
                },
              ],
            },
          },
        },
      },
    })};</script>`;
    const vids = parseYouTubeSearchHtml(fakeYtHtml, 5);
    expect(vids).toHaveLength(1);
    expect(vids[0]!.videoId).toBe("abc12345678");
    expect(vids[0]!.views).toBe(14200);
    expect(vids[0]!.channel).toBe("SystemsConf");

    const vtt = [
      "WEBVTT",
      "Kind: captions",
      "Language: en",
      "",
      "00:00:01.000 --> 00:00:03.000",
      "Welcome to the talk on speculative decoding",
      "",
      "00:00:03.000 --> 00:00:05.000",
      "Welcome to the talk on speculative decoding and KV caches.",
      "",
      "00:00:05.000 --> 00:00:07.000",
      "<c>Next we show a 2.4x speedup.</c>",
    ].join("\n");
    const transcript = parseVttTranscript(vtt);
    expect(transcript).toBe("Welcome to the talk on speculative decoding and KV caches. Next we show a 2.4x speedup.");

    const reddit = normalizeRedditPost(
      {
        id: "1abcde",
        title: "Comparing Loro vs Yjs in production",
        subreddit: "rust",
        author: "builder42",
        score: 185,
        num_comments: 44,
        permalink: "/r/rust/comments/1abcde/comparing_loro_vs_yjs/",
        selftext: "Check out https://github.com/loro-dev/loro",
        created_utc: 1760000000,
      },
      0,
    );
    expect(reddit?.id).toBe("reddit:1abcde");
    expect(reddit?.canonicalKeys).toContain("github:loro-dev/loro");
    expect(reddit?.title).toBe("[r/rust] Comparing Loro vs Yjs in production");

    const pulseText = formatPulseOutput({
      query: "rust crdt",
      resolvedDomain: "software",
      sourcesQueried: ["github", "youtube"],
      durationMs: 420,
      warnings: [],
      clusters: [
        {
          primary: {
            id: "youtube:abc12345678",
            kind: "video",
            source: "youtube",
            title: "Building Fast CRDTs in Rust",
            url: "https://www.youtube.com/watch?v=abc12345678",
            summary: "Deep dive into Loro and Yjs internals.",
            authors: ["SystemsConf"],
            metrics: {},
            tags: ["youtube"],
            links: [],
            canonicalKeys: ["youtube:abc12345678"],
          },
          corroborations: [],
          sources: ["youtube"],
          canonicalKeys: ["youtube:abc12345678"],
          allLinks: [],
          relevance: 0.9,
          score: 5,
        },
      ],
    });
    expect(pulseText).toContain("# Fast Pulse:");
    expect(pulseText).toContain("Building Fast CRDTs in Rust");

    const briefText = formatBriefOutput({
      query: "rust crdt",
      resolvedDomain: "software",
      sourcesQueried: ["github", "youtube"],
      totalArtifacts: 2,
      maxChars: 5000,
      warnings: [],
      deepDives: [
        {
          cluster: {
            primary: {
              id: "github:loro-dev/loro",
              kind: "repo",
              source: "github",
              title: "loro-dev/loro",
              url: "https://github.com/loro-dev/loro",
              summary: "Rust CRDT library",
              authors: ["loro-dev"],
              metrics: { stars: 6500 },
              tags: ["rust"],
              links: [],
              canonicalKeys: ["github:loro-dev/loro"],
            },
            corroborations: [],
            sources: ["github"],
            canonicalKeys: ["github:loro-dev/loro"],
            allLinks: [],
            relevance: 0.95,
            score: 8,
          },
        },
      ],
      additionalResults: [
        {
          primary: {
            id: "youtube:abc12345678",
            kind: "video",
            source: "youtube",
            title: "Building Fast CRDTs in Rust",
            url: "https://www.youtube.com/watch?v=abc12345678",
            summary: "Deep dive into Loro and Yjs internals.",
            authors: ["SystemsConf"],
            metrics: {},
            tags: ["youtube"],
            links: [],
            canonicalKeys: ["youtube:abc12345678"],
          },
          corroborations: [],
          sources: ["youtube"],
          canonicalKeys: ["youtube:abc12345678"],
          allLinks: [],
          relevance: 0.85,
          score: 5,
        },
      ],
    });
    expect(briefText).toContain("## Landscape Map (Broader Field Overview)");
    expect(briefText).toContain("### Open-Source Code & Packages");
    expect(briefText).toContain("### Talks, Videos & Community Discussions");
  });

  it("shows both original publication and revision dates in pulse and preserves top-3 abstract details", () => {
    const longAbstract =
      "A".repeat(260) + " raises KVzip accuracy at 20% memory from 80.4% to 89.2% with 10% extra one-time compute.";
    const pulseText = formatPulseOutput({
      query: "EngiAgent HAPC",
      resolvedDomain: "ai",
      sourcesQueried: ["arxiv"],
      durationMs: 420,
      warnings: [],
      clusters: [
        {
          primary: {
            id: "arxiv:2605.02289",
            kind: "paper",
            source: "arxiv",
            title: "EngiAgent: Multi-Agent Engineering",
            url: "https://arxiv.org/abs/2605.02289",
            summary: longAbstract,
            authors: ["Author"],
            publishedAt: "2026-05-04T07:26:12Z",
            updatedAt: "2026-12-27T12:42:26Z",
            metrics: {},
            tags: [],
            links: [],
            canonicalKeys: ["arxiv:2605.02289"],
          },
          corroborations: [],
          sources: ["arxiv"],
          canonicalKeys: ["arxiv:2605.02289"],
          allLinks: [],
          relevance: 0.95,
          score: 9,
        },
      ],
    });
    expect(pulseText).toContain("pub 2026-05-04 (rev 2026-12-27)");
    expect(pulseText).toContain("80.4% to 89.2%");
    expect(pulseText).toContain("10% extra one-time compute");
  });

  it("allocates Landscape Map entries round-robin across populated categories instead of starving later buckets", () => {
    const makePaper = (i: number) => ({
      primary: {
        id: `arxiv:2612.000${i}`,
        kind: "paper" as const,
        source: "arxiv" as const,
        title: `Long Research Paper Title Number ${i} On Distributed Sync`,
        url: `https://arxiv.org/abs/2612.000${i}`,
        summary: "Detailed abstract text describing distributed synchronization architecture and empirical benchmarks.",
        authors: [],
        metrics: {},
        tags: [],
        links: [],
        canonicalKeys: [`arxiv:2612.000${i}`],
      },
      corroborations: [],
      sources: ["arxiv" as const],
      canonicalKeys: [`arxiv:2612.000${i}`],
      allLinks: [],
      relevance: 0.9,
      score: 7,
    });
    const repo = {
      primary: {
        id: "github:loro-dev/loro",
        kind: "repo" as const,
        source: "github" as const,
        title: "loro-dev/loro",
        url: "https://github.com/loro-dev/loro",
        summary: "Rust CRDT library with WASM bindings.",
        authors: [],
        metrics: { stars: 7000 },
        tags: [],
        links: [],
        canonicalKeys: ["github:loro-dev/loro"],
      },
      corroborations: [],
      sources: ["github" as const],
      canonicalKeys: ["github:loro-dev/loro"],
      allLinks: [],
      relevance: 0.9,
      score: 8,
    };
    const video = {
      primary: {
        id: "youtube:abc12345678",
        kind: "video" as const,
        source: "youtube" as const,
        title: "Local-First Sync Trade-offs Talk",
        url: "https://www.youtube.com/watch?v=abc12345678",
        summary: "Production lessons from shipping CRDT sync.",
        authors: [],
        metrics: {},
        tags: [],
        links: [],
        canonicalKeys: ["youtube:abc12345678"],
      },
      corroborations: [],
      sources: ["youtube" as const],
      canonicalKeys: ["youtube:abc12345678"],
      allLinks: [],
      relevance: 0.85,
      score: 6,
    };
    const rendered = formatBriefOutput({
      query: "local first sync",
      resolvedDomain: "software",
      sourcesQueried: ["arxiv", "github", "youtube"],
      totalArtifacts: 17,
      maxChars: 3600,
      warnings: [],
      deepDives: [{ cluster: makePaper(1) }],
      additionalResults: [
        ...Array.from({ length: 14 }, (_, idx) => makePaper(idx + 2)),
        repo,
        video,
      ],
    });
    expect(rendered).toContain("### Papers & Preprints (15)");
    expect(rendered).toContain("### Open-Source Code & Packages (1)");
    expect(rendered).toContain("github:loro-dev/loro");
    expect(rendered).toContain("### Talks, Videos & Community Discussions (1)");
    expect(rendered).toContain("youtube:abc12345678");
  });

  it("distills arXiv core terms, pushes submittedDate range into query, and boosts fresh relevant papers in pulse", () => {
    const fixedNow = new Date("2026-12-29T12:00:00Z");
    const since = new Date("2025-12-29T12:00:00Z");
    const sq = buildArxivSearchQuery(
      "binary quantization text embeddings RAG retrieval empirical evidence",
      { query: "binary quantization text embeddings RAG retrieval empirical evidence", domain: "ai", recency: "any", sort: "relevance", limit: 8 },
      { maxTerms: 3, submittedSince: since, now: fixedNow },
    );
    expect(sq).toBe("(all:binary AND all:quantization AND all:embeddings) AND submittedDate:[202512291200 TO 202612301200]");

    const oldPaper: ResearchArtifact = {
      id: "hf:paper:1901.01695",
      kind: "paper",
      source: "huggingface",
      title: "Binary Quantization of Text Embeddings for Retrieval",
      url: "https://huggingface.co/papers/1901.01695",
      summary: "Classic 2019 study on binary quantization of text embeddings.",
      authors: [],
      publishedAt: "2019-01-07T00:00:00Z",
      metrics: { upvotes: 0 },
      tags: [],
      links: [],
      canonicalKeys: ["arxiv:1901.01695"],
      sourceRank: 0,
    };
    const freshPaper: ResearchArtifact = {
      id: "arxiv:2612.43014",
      kind: "paper",
      source: "arxiv",
      title: "Small Vectors, Lost Meaning: Why Embedding Compression Reverses Negation",
      url: "https://arxiv.org/abs/2612.43014",
      summary: "Empirical study of binary quantization of text embeddings in RAG showing 30% negation flips.",
      authors: [],
      publishedAt: "2026-12-26T00:00:00Z",
      metrics: {},
      tags: [],
      links: [],
      canonicalKeys: ["arxiv:2612.43014"],
      sourceRank: 0,
    };
    const irrelevantFreshPaper: ResearchArtifact = {
      id: "arxiv:2612.99999",
      kind: "paper",
      source: "arxiv",
      title: "Quantum Compilation for Retail Pricing",
      url: "https://arxiv.org/abs/2612.99999",
      summary: "Unrelated 2026 paper about quantum circuits.",
      authors: [],
      publishedAt: "2026-12-28T00:00:00Z",
      metrics: {},
      tags: [],
      links: [],
      canonicalKeys: ["arxiv:2612.99999"],
      sourceRank: 0,
    };

    const ranked = clusterAndRankArtifacts([oldPaper, freshPaper, irrelevantFreshPaper], {
      query: "binary quantization text embeddings RAG",
      sort: "relevance",
      nowMs: fixedNow.getTime(),
      preferFresh: true,
    });
    expect(ranked[0]!.primary.id).toBe("arxiv:2612.43014");
    expect(ranked.map((c) => c.primary.id)).not.toContain("arxiv:2612.99999");
  });

  it("includes blogs, youtube, and bluesky in pulse and propagates deadlineMs to adapters", async () => {
    const receivedQueries = new Map<SourceId, SearchQuery>();
    const makeStub = (id: SourceId): SourceAdapter => ({
      id,
      name: `Stub ${id}`,
      description: "stub",
      domains: ["ai", "software", "science", "math", "general"],
      async getStatus() {
        return {
          id,
          name: `Stub ${id}`,
          available: true,
          configured: true,
          domains: ["ai", "software", "science", "math", "general"],
        };
      },
      async search(q) {
        receivedQueries.set(id, q);
        return {
          source: id,
          durationMs: 2,
          artifacts: [
            {
              id: `${id}:codex-cache`,
              kind: id === "youtube" ? "video" : id === "bluesky" ? "post" : "webpage",
              source: id,
              title: `Codex Prompt Cache Update (${id})`,
              url: `https://example.com/${id}/codex-cache`,
              summary: "Codex keeps prompt cache warm for active sessions.",
              authors: [],
              metrics: id === "bluesky" ? { likes: 25 } : {},
              tags: [],
              links: [],
              canonicalKeys: [`${id}:codex-cache`],
              sourceRank: 0,
            },
          ],
        };
      },
    });

    const ids: SourceId[] = [
      "github",
      "huggingface",
      "arxiv",
      "packages",
      "blogs",
      "youtube",
      "hackernews",
      "bluesky",
    ];
    const engine = new ResearchEngine(new SourceRegistry(ids.map(makeStub)));
    const out = await engine.pulse({
      query: "codex prompt cache",
      domain: "ai",
      noCache: true,
    });

    expect(out.sourcesQueried).toEqual(
      expect.arrayContaining(["blogs", "youtube", "bluesky", "hackernews", "github"]),
    );
    for (const id of ids) {
      expect(receivedQueries.get(id)?.deadlineMs).toBe(1_550);
    }
  });

  it("parallelizes HackerNews lexical + relaxed queries under tight deadlineMs and respects remaining budget", async () => {
    const adapter = new HackerNewsAdapter();

    // 1. Tight deadline: both lexical & relaxed fire concurrently; lexical hits come first, unseen relaxed merged
    let inFlight = 0;
    let maxInFlight = 0;
    const requestedQueries: string[] = [];
    const resolvers: Array<() => void> = [];

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      const q = url.searchParams.get("query") ?? "";
      requestedQueries.push(q);
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);

      // Hold until both concurrent requests are in flight
      if (resolvers.length === 0) {
        await new Promise<void>((resolve) => {
          resolvers.push(resolve);
        });
      } else {
        resolvers.splice(0).forEach((r) => r());
      }
      inFlight -= 1;

      const isLexical = q === "codex prompt cache forever";
      const hits = isLexical
        ? [{ objectID: "101", title: "Codex Prompt Cache Forever", points: 120, num_comments: 30 }]
        : [
            { objectID: "101", title: "Codex Prompt Cache Forever", points: 120, num_comments: 30 },
            { objectID: "202", title: "Codex Prompt Caching Architecture", points: 80, num_comments: 15 },
          ];
      return new Response(JSON.stringify({ hits }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    try {
      const res = await adapter.search({
        query: "codex prompt cache forever",
        domain: "ai",
        recency: "any",
        sort: "relevance",
        limit: 8,
        deadlineMs: 1_550,
      });
      expect(maxInFlight).toBe(2);
      expect(requestedQueries.sort()).toEqual(["codex prompt", "codex prompt cache forever"]);
      expect(res.artifacts.map((a) => a.id)).toEqual(["hn:101", "hn:202"]);
      expect(res.warning).toBeUndefined();

      // 2. Tight deadline fallback when lexical request fails but relaxed succeeds
      fetchSpy.mockImplementation(async (input) => {
        const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
        const q = url.searchParams.get("query") ?? "";
        if (q === "codex prompt cache forever") {
          throw new Error("simulated lexical timeout");
        }
        return new Response(
          JSON.stringify({
            hits: [{ objectID: "303", title: "Codex Prompt Notes", points: 55, num_comments: 10 }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      });

      const fallbackRes = await adapter.search({
        query: "codex prompt cache forever",
        domain: "ai",
        recency: "any",
        sort: "relevance",
        limit: 8,
        deadlineMs: 1_550,
      });
      expect(fallbackRes.artifacts.map((a) => a.id)).toEqual(["hn:303"]);
      expect(fallbackRes.warning).toBeUndefined();

      // 3. Normal deadline (> 2500ms): skips relaxed query if remaining budget < 700ms
      let fakeNow = 100_000;
      const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => fakeNow);
      let normalCalls = 0;
      fetchSpy.mockImplementation(async () => {
        normalCalls += 1;
        // Simulate lexical request consuming 2,600ms out of a 3,000ms budget (400ms remaining < 700ms)
        fakeNow += 2_600;
        return new Response(
          JSON.stringify({
            hits: [{ objectID: "404", title: "Only One Hit", points: 10, num_comments: 2 }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      });
      try {
        const budgetRes = await adapter.search({
          query: "codex prompt cache forever",
          domain: "ai",
          recency: "any",
          sort: "relevance",
          limit: 8,
          deadlineMs: 3_000,
        });
        expect(normalCalls).toBe(1);
        expect(budgetRes.artifacts.map((a) => a.id)).toEqual(["hn:404"]);
      } finally {
        nowSpy.mockRestore();
      }
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("serves stale BlogsAdapter disk cache immediately under tight deadlineMs without blocking normal refresh", async () => {
    const dir = await mkdtemp(join(tmpdir(), "research-mcp-blogs-stale-"));
    const prevCacheHome = process.env.XDG_CACHE_HOME;
    const prevConfigHome = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CACHE_HOME = join(dir, "cache");
    process.env.XDG_CONFIG_HOME = join(dir, "config");
    resetBlogMemoryCache();

    const cacheDir = join(process.env.XDG_CACHE_HOME, "research-mcp");
    await mkdir(cacheDir, { recursive: true });
    await writeFile(
      join(cacheDir, "blogs-cache.json"),
      JSON.stringify({
        updatedAt: Date.now() - 24 * 60 * 60 * 1000, // 24h old (past 6h TTL)
        entries: [
          {
            feedName: "Simon Willison",
            title: "Codex Prompt Cache Notes",
            url: "https://simonwillison.net/2026/Oct/codex-cache/",
            summary: "Notes on Codex prompt cache warming behavior.",
            publishedAt: "2026-10-25T12:00:00.000Z",
            tags: ["ai", "software"],
          },
        ],
      }),
      "utf8",
    );

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      return new Response(
        `<?xml version="1.0"?><rss><channel><item><title>Fresh Codex Prompt Cache Post</title><link>https://example.com/fresh-codex</link><description>Updated Codex prompt cache details.</description><pubDate>Tue, 29 Dec 2026 12:00:00 GMT</pubDate></item></channel></rss>`,
        { status: 200, headers: { "content-type": "application/xml" } },
      );
    });

    try {
      const adapter = new BlogsAdapter();

      // 1. Tight deadline (pulse): serves stale disk cache immediately without fetching feeds
      const pulseRes = await adapter.search({
        query: "codex prompt cache",
        domain: "ai",
        recency: "any",
        sort: "relevance",
        limit: 5,
        deadlineMs: 1_550,
      });
      expect(pulseRes.backend).toBe("stale disk cache");
      expect(pulseRes.artifacts).toHaveLength(1);
      expect(pulseRes.artifacts[0]!.title).toContain("Codex Prompt Cache Notes");
      expect(fetchSpy).not.toHaveBeenCalled();

      // 2. Subsequent normal search (no tight deadline) still refreshes feeds because stale entries didn't set in-memory TTL
      const searchRes = await adapter.search({
        query: "codex prompt cache",
        domain: "ai",
        recency: "any",
        sort: "relevance",
        limit: 5,
        deadlineMs: 5_500,
      });
      expect(fetchSpy).toHaveBeenCalled();
      expect(searchRes.backend).toBe("fresh fetch");
      expect(searchRes.artifacts.some((a) => a.title.includes("Fresh Codex Prompt Cache Post"))).toBe(true);
    } finally {
      fetchSpy.mockRestore();
      resetBlogMemoryCache();
      if (prevCacheHome === undefined) delete process.env.XDG_CACHE_HOME;
      else process.env.XDG_CACHE_HOME = prevCacheHome;
      if (prevConfigHome === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = prevConfigHome;
      await rm(dir, { recursive: true, force: true });
    }
  });
});

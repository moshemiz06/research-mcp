import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  defaultBookmarksPath,
  defaultDataDir,
  findRelevantBookmarks,
  loadBookmarkStore,
  removeBookmark,
  saveBookmark,
  searchBookmarks,
  syncBookmarks,
} from "../src/core/bookmarks.js";
import { ResearchEngine } from "../src/core/engine.js";
import { createResearchServer } from "../src/server.js";
import { SourceRegistry } from "../src/sources/registry.js";
import type { InspectionResult, SourceAdapter } from "../src/types.js";

const origDataDir = process.env.RESEARCH_MCP_DATA_DIR;
const origXdgDataHome = process.env.XDG_DATA_HOME;
const origEnableArdia = process.env.RESEARCH_MCP_ENABLE_ARDIA;
const origGithubToken = process.env.GITHUB_TOKEN;

afterEach(() => {
  if (origDataDir === undefined) delete process.env.RESEARCH_MCP_DATA_DIR;
  else process.env.RESEARCH_MCP_DATA_DIR = origDataDir;

  if (origXdgDataHome === undefined) delete process.env.XDG_DATA_HOME;
  else process.env.XDG_DATA_HOME = origXdgDataHome;

  if (origEnableArdia === undefined) delete process.env.RESEARCH_MCP_ENABLE_ARDIA;
  else process.env.RESEARCH_MCP_ENABLE_ARDIA = origEnableArdia;

  if (origGithubToken === undefined) delete process.env.GITHUB_TOKEN;
  else process.env.GITHUB_TOKEN = origGithubToken;

  vi.restoreAllMocks();
});

describe("bookmarks data directory resolution", () => {
  it("prefers RESEARCH_MCP_DATA_DIR over XDG_DATA_HOME", () => {
    process.env.RESEARCH_MCP_DATA_DIR = "/tmp/custom-research-data";
    process.env.XDG_DATA_HOME = "/tmp/xdg-data";
    expect(defaultDataDir()).toBe("/tmp/custom-research-data");
    expect(defaultBookmarksPath()).toBe("/tmp/custom-research-data/bookmarks.json");

    delete process.env.RESEARCH_MCP_DATA_DIR;
    expect(defaultDataDir()).toBe("/tmp/xdg-data/research-mcp");
    expect(defaultBookmarksPath()).toBe("/tmp/xdg-data/research-mcp/bookmarks.json");
  });
});

describe("bookmark store CRUD, enrichment, and search", () => {
  it("enriches a bookmark on save and extracts linked artifacts", async () => {
    const dir = await mkdtemp(join(tmpdir(), "research-mcp-bm-enrich-"));
    const storePath = join(dir, "bookmarks.json");

    try {
      const mockInspect = vi.fn(async (): Promise<InspectionResult> => ({
        target: "https://x.com/builder/status/1234567890",
        kind: "post",
        source: "x",
        title: "Minimal GRPO trainer for reasoning models",
        url: "https://x.com/builder/status/1234567890",
        summary: "Clean single-file GRPO implementation with verifiable math rewards.",
        tags: ["rl", "grpo"],
        links: [
          {
            type: "github",
            url: "https://github.com/acme/mini-grpo",
            canonicalKey: "github:acme/mini-grpo",
          },
          {
            type: "arxiv",
            url: "https://arxiv.org/abs/2501.12345",
            canonicalKey: "arxiv:2501.12345",
          },
        ],
        canonicalKeys: ["github:acme/mini-grpo", "arxiv:2501.12345"],
        sections: [],
      }));

      const saved = await saveBookmark("https://x.com/builder/status/1234567890", {
        note: "Great reference for our post-training loop",
        tags: ["post-training", "RL"],
        project: "reasoner",
        storePath,
        inspectFn: mockInspect,
      });

      expect(mockInspect).toHaveBeenCalledOnce();
      expect(saved.created).toBe(true);
      expect(saved.enriched).toBe(true);
      expect(saved.warning).toBeUndefined();
      expect(saved.bookmark.id).toBe("x:1234567890");
      expect(saved.bookmark.title).toBe("Minimal GRPO trainer for reasoning models");
      expect(saved.bookmark.note).toBe("Great reference for our post-training loop");
      expect(saved.bookmark.project).toBe("reasoner");
      // Case-insensitive tag dedupe preserves first spelling
      expect(saved.bookmark.tags).toEqual(["post-training", "RL", "grpo"]);
      expect(saved.bookmark.canonicalKeys).toContain("github:acme/mini-grpo");
      expect(saved.bookmark.canonicalKeys).toContain("arxiv:2501.12345");
      expect(saved.bookmark.linkedArtifacts).toHaveLength(2);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("falls back gracefully when inspection fails or times out", async () => {
    const dir = await mkdtemp(join(tmpdir(), "research-mcp-bm-fallback-"));
    const storePath = join(dir, "bookmarks.json");

    try {
      const failingInspect = vi.fn(async () => {
        throw new Error("network unreachable");
      });

      const res = await saveBookmark("https://example.com/blog/agent-memory?utm_source=hn", {
        note: "Read later for memory compaction ideas",
        tags: ["memory"],
        storePath,
        inspectFn: failingInspect,
      });

      expect(res.created).toBe(true);
      expect(res.enriched).toBe(false);
      expect(res.warning).toContain("network unreachable");
      expect(res.bookmark.id).toMatch(/^bm:[a-f0-9]{12}$/);
      expect(res.bookmark.note).toBe("Read later for memory compaction ideas");
      expect(res.bookmark.tags).toEqual(["memory"]);
      expect(res.bookmark.canonicalKeys).toContain("url:example.com/blog/agent-memory");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("upserts idempotently, merges tags, and preserves human notes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "research-mcp-bm-upsert-"));
    const storePath = join(dir, "bookmarks.json");

    try {
      const first = await saveBookmark("https://github.com/org/agent-harness", {
        note: "Benchmark baseline for multi-agent evals",
        tags: ["agents", "evals"],
        project: "eval-suite",
        enrich: false,
        storePath,
      });
      expect(first.created).toBe(true);
      expect(first.bookmark.id).toBe("github:org/agent-harness");

      // Re-save using canonical ID form without note/project: should preserve note & project and merge tags
      const second = await saveBookmark("github:org/agent-harness", {
        tags: ["evals", "benchmark"],
        enrich: false,
        storePath,
      });
      expect(second.created).toBe(false);
      expect(second.bookmark.note).toBe("Benchmark baseline for multi-agent evals");
      expect(second.bookmark.project).toBe("eval-suite");
      expect(second.bookmark.tags).toEqual(["agents", "evals", "benchmark"]);

      const store = await loadBookmarkStore(storePath);
      expect(store.bookmarks).toHaveLength(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("searches locally with stemming/synonyms, filters by tag/project/origin, and enforces strict surfacing gate", async () => {
    const dir = await mkdtemp(join(tmpdir(), "research-mcp-bm-search-"));
    const storePath = join(dir, "bookmarks.json");

    try {
      await saveBookmark("https://github.com/acme/orchestrator-eval", {
        title: "Acme Orchestrator Eval",
        summary: "Multi-agent orchestration evaluation harness with tool latency benchmarks",
        note: "Compare against our delegation scheduler",
        tags: ["agents", "orchestration", "eval"],
        project: "swarm-v2",
        enrich: false,
        storePath,
      });

      await saveBookmark("https://arxiv.org/abs/2511.15755", {
        title: "Fast Rust SQLite Vector Index",
        summary: "Disk-backed HNSW vector indexing in Rust for embedded databases",
        note: "Maybe useful for local semantic cache",
        tags: ["rust", "database"],
        project: "storage",
        enrich: false,
        storePath,
      });

      // Stemmed & synonym search ("benchmarking" -> "benchmark"/"eval", "delegation" -> "orchestr")
      const byQuery = await searchBookmarks({
        query: "agent orchestration benchmarking",
        storePath,
      });
      expect(byQuery.matches).toHaveLength(1);
      expect(byQuery.matches[0]!.bookmark.id).toBe("github:acme/orchestrator-eval");

      // Filter by project and tag
      const byFilter = await searchBookmarks({
        project: "storage",
        tag: "rust",
        storePath,
      });
      expect(byFilter.matches).toHaveLength(1);
      expect(byFilter.matches[0]!.bookmark.id).toBe("arxiv:2511.15755");

      // Strict surfacing gate: relevant query matches, unrelated query returns nothing
      const relevant = await findRelevantBookmarks("agent orchestration eval", { storePath });
      expect(relevant).toHaveLength(1);
      expect(relevant[0]!.bookmark.id).toBe("github:acme/orchestrator-eval");

      const offTopic = await findRelevantBookmarks("protein folding diffusion transformer", {
        storePath,
      });
      expect(offTopic).toHaveLength(0);

      // Remove by URL
      const removed = await removeBookmark("https://arxiv.org/abs/2511.15755", storePath);
      expect(removed?.id).toBe("arxiv:2511.15755");

      const afterRemove = await loadBookmarkStore(storePath);
      expect(afterRemove.bookmarks).toHaveLength(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("syncBookmarks (GitHub stars & opt-in X bookmarks)", () => {
  it("syncs GitHub stars via HTTP and preserves existing manual notes, projects, and custom tags", async () => {
    const dir = await mkdtemp(join(tmpdir(), "research-mcp-bm-sync-gh-"));
    const storePath = join(dir, "bookmarks.json");

    try {
      // Pre-save one repo manually with a human note & project
      await saveBookmark("github:vercel/ai", {
        note: "Use streamText pattern for tool calling",
        tags: ["my-custom-tag"],
        project: "chat-app",
        enrich: false,
        storePath,
      });

      process.env.GITHUB_TOKEN = "test-token-123";
      const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        new Response(
          JSON.stringify([
            {
              full_name: "vercel/ai",
              html_url: "https://github.com/vercel/ai",
              description: "The AI Toolkit for TypeScript. See https://arxiv.org/abs/2501.00001",
              homepage: "https://sdk.vercel.ai",
              language: "TypeScript",
              topics: ["ai", "sdk"],
              stargazers_count: 12000,
            },
            {
              full_name: "astral-sh/uv",
              html_url: "https://github.com/astral-sh/uv",
              description: "An extremely fast Python package and project manager, written in Rust.",
              homepage: "https://docs.astral.sh/uv",
              language: "Rust",
              topics: ["python", "packaging"],
              stargazers_count: 45000,
            },
          ]),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );

      const syncRes = await syncBookmarks({ github: true, limit: 50, storePath });
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(syncRes.totalAdded).toBe(1);
      expect(syncRes.totalUpdated).toBe(1);
      expect(syncRes.totalStored).toBe(2);
      expect(syncRes.warnings).toHaveLength(0);

      const store = await loadBookmarkStore(storePath);
      const vercel = store.bookmarks.find((b) => b.id === "github:vercel/ai")!;
      expect(vercel.note).toBe("Use streamText pattern for tool calling");
      expect(vercel.project).toBe("chat-app");
      expect(vercel.origin).toBe("manual");
      expect(vercel.tags).toEqual(["my-custom-tag", "TypeScript", "ai", "sdk"]);
      expect(vercel.canonicalKeys).toContain("arxiv:2501.00001");

      const uv = store.bookmarks.find((b) => b.id === "github:astral-sh/uv")!;
      expect(uv.origin).toBe("github_star");
      expect(uv.tags).toEqual(["Rust", "python", "packaging"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("warns cleanly on opt-in X sync when RESEARCH_MCP_ENABLE_ARDIA is not set, and imports mocked X rows", async () => {
    const dir = await mkdtemp(join(tmpdir(), "research-mcp-bm-sync-x-"));
    const storePath = join(dir, "bookmarks.json");

    try {
      delete process.env.RESEARCH_MCP_ENABLE_ARDIA;
      const disabledRes = await syncBookmarks({ github: false, x: true, storePath });
      expect(disabledRes.totalAdded).toBe(0);
      expect(disabledRes.warnings.some((w) => w.includes("RESEARCH_MCP_ENABLE_ARDIA=1"))).toBe(
        true,
      );

      const mockedRes = await syncBookmarks({
        github: false,
        x: true,
        storePath,
        fetchXBookmarksFn: async () => ({
          rows: [
            {
              url: "https://x.com/researcher/status/99887766",
              handle: "researcher",
              author: "A. Researcher",
              text: "We open-sourced our KV-cache compression repo: https://github.com/lab/kv-compress",
              publishedAt: "2026-01-15T12:00:00.000Z",
              links: ["https://github.com/lab/kv-compress"],
            },
          ],
        }),
      });
      expect(mockedRes.totalAdded).toBe(1);
      expect(mockedRes.warnings).toHaveLength(0);

      const store = await loadBookmarkStore(storePath);
      expect(store.bookmarks).toHaveLength(1);
      expect(store.bookmarks[0]!.id).toBe("x:99887766");
      expect(store.bookmarks[0]!.origin).toBe("x_bookmark");
      expect(store.bookmarks[0]!.canonicalKeys).toContain("github:lab/kv-compress");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("MCP bookmark tools & relevance-gated search surfacing", () => {
  it("exposes bookmark MCP tools and surfaces matching saved bookmarks in research_search", async () => {
    const dir = await mkdtemp(join(tmpdir(), "research-mcp-bm-mcp-"));
    process.env.RESEARCH_MCP_DATA_DIR = dir;

    const mockGithub: SourceAdapter = {
      id: "github",
      name: "GitHub (mock)",
      description: "mock",
      domains: ["ai", "software", "general"],
      async getStatus() {
        return {
          id: "github",
          name: "GitHub (mock)",
          available: true,
          configured: true,
          domains: ["ai", "software", "general"],
        };
      },
      async search(q) {
        return {
          source: "github",
          durationMs: 2,
          artifacts: [
            {
              id: "github:demo/orch-eval",
              kind: "repo",
              source: "github",
              title: "demo/orch-eval",
              url: "https://github.com/demo/orch-eval",
              summary: `Eval suite matching ${q.query}`,
              authors: ["demo"],
              metrics: { stars: 100 },
              tags: ["agents", "eval"],
              links: [],
              canonicalKeys: ["github:demo/orch-eval"],
              sourceRank: 0,
            },
          ],
        };
      },
    };

    const engine = new ResearchEngine(new SourceRegistry([mockGithub]));
    const server = createResearchServer(engine);
    const client = new Client({ name: "bm-test-client", version: "0.0.1" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    try {
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

      const saveRes = await client.callTool({
        name: "save_bookmark",
        arguments: {
          target: "https://github.com/acme/agent-orchestration-eval",
          note: "Reference harness for agent orchestration evaluation",
          tags: ["agents", "orchestration", "eval"],
          project: "evals",
          enrich: false,
        },
      });
      const saveText = (saveRes.content as Array<{ type: string; text: string }>)[0]?.text ?? "";
      expect(saveText).toContain("Saved bookmark");
      expect(saveText).toContain("github:acme/agent-orchestration-eval");

      const searchSavedRes = await client.callTool({
        name: "search_saved",
        arguments: { query: "orchestration eval", project: "evals" },
      });
      const savedText =
        (searchSavedRes.content as Array<{ type: string; text: string }>)[0]?.text ?? "";
      expect(savedText).toContain("acme/agent-orchestration-eval");
      expect(savedText).toContain("Reference harness");

      // Matching research_search surfaces "From Your Saved Bookmarks"
      const matchingSearch = await client.callTool({
        name: "research_search",
        arguments: { query: "agent orchestration eval" },
      });
      const matchText =
        (matchingSearch.content as Array<{ type: string; text: string }>)[0]?.text ?? "";
      expect(matchText).toContain("## From Your Saved Bookmarks");
      expect(matchText).toContain("acme/agent-orchestration-eval");

      // includeSaved: false suppresses saved bookmarks
      const noSavedSearch = await client.callTool({
        name: "research_search",
        arguments: { query: "agent orchestration eval", includeSaved: false },
      });
      const noSavedText =
        (noSavedSearch.content as Array<{ type: string; text: string }>)[0]?.text ?? "";
      expect(noSavedText).not.toContain("## From Your Saved Bookmarks");

      // Unrelated query does NOT leak saved bookmarks
      const unrelatedSearch = await client.callTool({
        name: "research_search",
        arguments: { query: "quantum error correction surface codes" },
      });
      const unrelatedText =
        (unrelatedSearch.content as Array<{ type: string; text: string }>)[0]?.text ?? "";
      expect(unrelatedText).not.toContain("## From Your Saved Bookmarks");

      // Remove bookmark
      const rmRes = await client.callTool({
        name: "remove_bookmark",
        arguments: { target: "github:acme/agent-orchestration-eval" },
      });
      const rmText = (rmRes.content as Array<{ type: string; text: string }>)[0]?.text ?? "";
      expect(rmText).toContain("Removed saved bookmark");
    } finally {
      await client.close();
      await server.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

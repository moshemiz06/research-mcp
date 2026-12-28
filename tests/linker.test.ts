import { describe, expect, it } from "vitest";
import { clusterAndRankArtifacts } from "../src/core/linker.js";
import type { ResearchArtifact } from "../src/types.js";

describe("cross-source clustering and ranking", () => {
  it("merges an arXiv paper, its HF paper entry, linked GitHub repo, and HN discussion into one cluster", () => {
    const artifacts: ResearchArtifact[] = [
      {
        id: "arxiv:2606.13707",
        kind: "paper",
        source: "arxiv",
        title: "Orchestra-o1: Agent Orchestration Eval",
        url: "https://arxiv.org/abs/2606.13707",
        summary: "We benchmark frontier and open-weights models on multi-agent orchestration.",
        authors: ["Alice Smith"],
        publishedAt: "2026-06-15T00:00:00Z",
        metrics: {},
        tags: ["cs.AI"],
        links: [{ type: "arxiv", url: "https://arxiv.org/abs/2606.13707", canonicalKey: "arxiv:2606.13707" }],
        canonicalKeys: ["arxiv:2606.13707"],
        sourceRank: 0,
      },
      {
        id: "hf:paper:2606.13707",
        kind: "paper",
        source: "huggingface",
        title: "Orchestra-o1: Agent Orchestration Eval",
        url: "https://huggingface.co/papers/2606.13707",
        summary: "Compares in-context skills vs RL fine-tuning for agent orchestration across models.",
        authors: ["Alice Smith"],
        publishedAt: "2026-06-15T00:00:00Z",
        metrics: { upvotes: 65, stars: 840 },
        tags: ["orchestration", "rl"],
        links: [
          { type: "huggingface", url: "https://huggingface.co/papers/2606.13707", canonicalKey: "arxiv:2606.13707" },
          { type: "github", url: "https://github.com/alice/orchestra-o1", canonicalKey: "github:alice/orchestra-o1" },
        ],
        canonicalKeys: ["arxiv:2606.13707", "github:alice/orchestra-o1"],
        sourceRank: 0,
      },
      {
        id: "github:alice/orchestra-o1",
        kind: "repo",
        source: "github",
        title: "alice/orchestra-o1",
        url: "https://github.com/alice/orchestra-o1",
        summary: "Official eval suite for Orchestra-o1 agent orchestration.",
        authors: ["alice"],
        updatedAt: "2026-12-20T00:00:00Z",
        metrics: { stars: 840, forks: 92 },
        tags: ["python", "agents"],
        links: [{ type: "github", url: "https://github.com/alice/orchestra-o1", canonicalKey: "github:alice/orchestra-o1" }],
        canonicalKeys: ["github:alice/orchestra-o1"],
        sourceRank: 1,
      },
      {
        id: "hn:999999",
        kind: "discussion",
        source: "hackernews",
        title: "Show HN: Orchestra-o1 agent orchestration benchmark",
        url: "https://news.ycombinator.com/item?id=999999",
        summary: "Links to https://github.com/alice/orchestra-o1",
        authors: ["alice"],
        publishedAt: "2026-12-21T00:00:00Z",
        metrics: { points: 240, comments: 88 },
        tags: ["show_hn"],
        links: [
          { type: "discussion", url: "https://news.ycombinator.com/item?id=999999" },
          { type: "github", url: "https://github.com/alice/orchestra-o1", canonicalKey: "github:alice/orchestra-o1" },
        ],
        canonicalKeys: ["hn:999999", "github:alice/orchestra-o1"],
        sourceRank: 0,
      },
      {
        id: "github:other/agent-helper",
        kind: "repo",
        source: "github",
        title: "other/agent-helper",
        url: "https://github.com/other/agent-helper",
        summary: "A small agent orchestration helper script.",
        authors: ["other"],
        metrics: { stars: 5 },
        tags: ["agents"],
        links: [{ type: "github", url: "https://github.com/other/agent-helper", canonicalKey: "github:other/agent-helper" }],
        canonicalKeys: ["github:other/agent-helper"],
        sourceRank: 3,
      },
    ];

    const clusters = clusterAndRankArtifacts(artifacts, {
      query: "agent orchestration eval",
      sort: "relevance",
      nowMs: Date.parse("2026-12-28T00:00:00Z"),
    });

    expect(clusters).toHaveLength(2);
    const top = clusters[0]!;
    expect(top.primary.kind).toBe("paper");
    expect(top.sources.sort()).toEqual(["arxiv", "github", "hackernews", "huggingface"]);
    expect(top.corroborations).toHaveLength(3);
    expect(top.score).toBeGreaterThan(clusters[1]!.score);
  });

  it("balances diversity so repos and datasets surface alongside papers", () => {
    const makeItem = (
      id: string,
      kind: ResearchArtifact["kind"],
      source: ResearchArtifact["source"],
      rank: number,
    ): ResearchArtifact => ({
      id,
      kind,
      source,
      title: `Agent orchestration ${id}`,
      url: `https://example.com/${id}`,
      summary: "Agent orchestration benchmark and code",
      authors: [],
      metrics: { stars: kind === "repo" ? 500 : undefined, citations: kind === "paper" ? 50 : undefined },
      tags: ["agent", "orchestration"],
      links: [],
      canonicalKeys: [id],
      sourceRank: rank,
    });

    const items = [
      makeItem("arxiv:1", "paper", "arxiv", 0),
      makeItem("arxiv:2", "paper", "arxiv", 1),
      makeItem("arxiv:3", "paper", "arxiv", 2),
      makeItem("arxiv:4", "paper", "arxiv", 3),
      makeItem("github:a/b", "repo", "github", 0),
      makeItem("hf:dataset:org/ds", "dataset", "huggingface", 1),
    ];

    const top4 = clusterAndRankArtifacts(items, {
      query: "agent orchestration",
      sort: "relevance",
      limit: 4,
    });
    const kinds = new Set(top4.map((c) => c.primary.kind));
    expect(kinds.has("paper")).toBe(true);
    expect(kinds.has("repo")).toBe(true);
    expect(kinds.has("dataset")).toBe(true);
  });

  it("merges OpenReview, arXiv, and HN hits via fuzzy title matching even without exact shared URLs", () => {
    const items: ResearchArtifact[] = [
      {
        id: "openreview:P1licWLgVf",
        kind: "paper",
        source: "openreview",
        title: "TANGO: Task-Adaptive Agent Orchestration Across the Multi-Agent Lifecycle",
        url: "https://openreview.net/forum?id=P1licWLgVf",
        summary: "Meta-agent orchestration across reasoning tasks.",
        authors: ["Author A"],
        metrics: {},
        tags: ["ICLR"],
        links: [],
        canonicalKeys: ["openreview:P1licWLgVf"],
        sourceRank: 0,
      },
      {
        id: "arxiv:2609.99999",
        kind: "paper",
        source: "arxiv",
        title: "TANGO: Task-Adaptive Agent Orchestration across the Multi-Agent Lifecycle",
        url: "https://arxiv.org/abs/2609.99999",
        summary: "Task-adaptive agent orchestration.",
        authors: ["Author A"],
        metrics: {},
        tags: ["cs.AI"],
        links: [],
        canonicalKeys: ["arxiv:2609.99999"],
        sourceRank: 1,
      },
      {
        id: "hn:555555",
        kind: "discussion",
        source: "hackernews",
        title: "Show HN: TANGO: Task-Adaptive Agent Orchestration Framework",
        url: "https://news.ycombinator.com/item?id=555555",
        summary: "Discussion of TANGO agent orchestration.",
        authors: ["builder"],
        metrics: { points: 90, comments: 25 },
        tags: ["show_hn"],
        links: [],
        canonicalKeys: ["hn:555555"],
        sourceRank: 0,
      },
    ];

    const clusters = clusterAndRankArtifacts(items, {
      query: "agent orchestration",
      sort: "relevance",
    });
    expect(clusters).toHaveLength(1);
    expect(clusters[0]!.sources.sort()).toEqual(["arxiv", "hackernews", "openreview"]);
  });

  it("filters weak/off-topic noise below the relevance floor instead of promoting it for diversity", () => {
    const names = ["Alpha", "Beta", "Gamma", "Delta"];
    const makeStrong = (i: number): ResearchArtifact => ({
      id: `arxiv:strong-${i}`,
      kind: "paper",
      source: "arxiv",
      title: `${names[i - 1]}: Reinforcement Learning for Multi-Agent Orchestration`,
      url: `https://arxiv.org/abs/2601.0000${i}`,
      summary: "We evaluate reinforcement learning and orchestration benchmarks.",
      authors: [],
      metrics: { citations: 20 },
      tags: ["cs.AI"],
      links: [],
      canonicalKeys: [`arxiv:strong-${i}`],
      sourceRank: i,
    });

    const offTopicHn: ResearchArtifact = {
      id: "hn:noise",
      kind: "discussion",
      source: "hackernews",
      title: "Show HN: Cookie Recipe Manager for Bakeries",
      url: "https://news.ycombinator.com/item?id=noise",
      summary: "A web app for tracking sourdough recipes and oven timers.",
      authors: ["baker"],
      metrics: { points: 200, comments: 50 },
      tags: ["show_hn"],
      links: [],
      canonicalKeys: ["hn:noise"],
      sourceRank: 0,
    };

    const clusters = clusterAndRankArtifacts(
      [makeStrong(1), makeStrong(2), makeStrong(3), makeStrong(4), offTopicHn],
      { query: "RL agent orchestration eval", sort: "relevance", limit: 4 },
    );

    expect(clusters.every((c) => c.primary.id !== "hn:noise")).toBe(true);
    // Synonym & stem matching: "RL" matches "Reinforcement Learning", "eval" matches "evaluate"
    expect(clusters[0]!.relevance).toBeGreaterThanOrEqual(0.8);
  });
});

import { describe, expect, it } from "vitest";
import { parseArxivFeed } from "../src/sources/arxiv.js";
import { parseFeedXml } from "../src/sources/blogs.js";
import { reconstructAbstract } from "../src/sources/openalex.js";
import { buildRedditThreadInspection } from "../src/sources/reddit.js";
import { inferDomain } from "../src/sources/registry.js";
import { stripMarkdownBoilerplate } from "../src/utils/http.js";
import {
  expandQueryConcepts,
  relaxLexicalQuery,
  stemToken,
  toLexicalQuery,
} from "../src/utils/query.js";

describe("parsers and domain routing", () => {
  it("parses arXiv Atom XML and extracts embedded GitHub links", () => {
    const sampleXml = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:arxiv="http://arxiv.org/schemas/atom">
  <entry>
    <id>http://arxiv.org/abs/2511.15755v1</id>
    <published>2025-11-19T06:06:11Z</published>
    <updated>2025-11-20T06:06:11Z</updated>
    <title>Multi-Agent LLM Orchestration</title>
    <summary>We release our eval harness at https://github.com/acme/agent-eval.</summary>
    <author><name>Jane Doe</name></author>
    <arxiv:comment>Code: https://github.com/acme/agent-eval</arxiv:comment>
    <category term="cs.AI" />
  </entry>
</feed>`;
    const papers = parseArxivFeed(sampleXml);
    expect(papers).toHaveLength(1);
    expect(papers[0]!.id).toBe("arxiv:2511.15755");
    expect(papers[0]!.authors).toEqual(["Jane Doe"]);
    expect(papers[0]!.canonicalKeys).toContain("github:acme/agent-eval");
  });

  it("reconstructs OpenAlex inverted-index abstracts in word order", () => {
    const text = reconstructAbstract({
      Agents: [0],
      orchestrate: [1],
      better: [2],
      with: [3],
      "RL.": [4],
    });
    expect(text).toBe("Agents orchestrate better with RL.");
  });

  it("infers domains accurately", () => {
    expect(inferDomain("agent orchestration RL fine-tuning benchmark")).toBe("ai");
    expect(inferDomain("lean4 formalization algebraic topology theorem")).toBe("math");
    expect(inferDomain("CRISPR protein folding assay")).toBe("science");
    expect(inferDomain("typescript sqlite parser library")).toBe("software");
    expect(inferDomain("history of printing presses")).toBe("general");
  });

  it("distills conversational queries into tight lexical terms and relaxes cleanly", () => {
    expect(
      toLexicalQuery("I am interested in making agents better at orchestration with RL vs skills"),
    ).toBe("agents orchestration RL skills");
    expect(relaxLexicalQuery("agent orchestration eval benchmark")).toBe("agent orchestration");
    expect(toLexicalQuery("stars:>250 language:rust")).toBe("stars:>250 language:rust");
  });

  it("stems technical terms and expands synonyms cleanly", () => {
    expect(stemToken("orchestration")).toBe(stemToken("orchestrating"));
    expect(stemToken("evals")).toBe(stemToken("evaluation"));
    const concepts = expandQueryConcepts("RL evals for LLM orchestration");
    const rlGroup = concepts.find((g) => g.has("rl"));
    expect(rlGroup?.has("reinforcement")).toBe(true);
    const evalGroup = concepts.find((g) => g.has("eval"));
    expect(evalGroup?.has("benchmark")).toBe(true);
  });

  it("strips Markdown badge walls and parses RSS/Atom blog feeds", () => {
    const cleaned = stripMarkdownBoilerplate(
      `<div align="center"><img src="logo.png"/></div>\n[![CI](https://img.shields.io/badge/ci-pass-green)](https://ci)\n# Real Title\nActual technical overview.`,
    );
    expect(cleaned).not.toContain("shields.io");
    expect(cleaned).toContain("# Real Title");

    const rss = `<?xml version="1.0"?><rss version="2.0"><channel><item><title>Building Effective Agents</title><link>https://example.com/agents</link><description><![CDATA[<p>Practical patterns for agent orchestration.</p>]]></description><pubDate>Mon, 01 Dec 2025 00:00:00 GMT</pubDate></item></channel></rss>`;
    const parsed = parseFeedXml(rss, { name: "Test Blog", url: "https://example.com/rss", tags: ["ai"] });
    expect(parsed).toHaveLength(1);
    expect(parsed[0]!.title).toBe("Building Effective Agents");
    expect(parsed[0]!.summary).toContain("Practical patterns");
  });

  it("builds structured Reddit thread inspections and filters bot/deleted comments", () => {
    const res = buildRedditThreadInspection(
      "abc123",
      {
        title: "Speculative decoding benchmarks",
        subreddit: "LocalLLaMA",
        author: "researcher1",
        score: 142,
        num_comments: 38,
        permalink: "/r/LocalLLaMA/comments/abc123/speculative_decoding_benchmarks/",
        selftext: "Compare results with https://github.com/acme/spec-decode.",
        created_utc: 1735400000,
        comments: [
          { author: "AutoModerator", score: 1, body: "Welcome to the sub!" },
          { author: "someone", score: 2, body: "[deleted]" },
          {
            author: "builder",
            score: 45,
            body: "Also check arxiv:2511.15755 for draft model sizing.",
          },
        ],
      },
      4000,
      "ardia-reddit",
    );

    expect(res.target).toBe("reddit:abc123");
    expect(res.title).toBe("[r/LocalLLaMA] Speculative decoding benchmarks");
    expect(res.url).toBe("https://www.reddit.com/r/LocalLLaMA/comments/abc123/speculative_decoding_benchmarks/");
    expect(res.metrics).toEqual({ points: 142, comments: 38 });
    expect(res.canonicalKeys).toContain("github:acme/spec-decode");
    expect(res.canonicalKeys).toContain("arxiv:2511.15755");
    expect(res.meta?.backend).toBe("ardia-reddit");
    const commentsSection = res.sections.find((s) => s.heading.startsWith("Top Comments"));
    expect(commentsSection?.heading).toBe("Top Comments (1 shown)");
    expect(commentsSection?.content).toContain("u/builder");
    expect(commentsSection?.content).not.toContain("AutoModerator");
  });
});

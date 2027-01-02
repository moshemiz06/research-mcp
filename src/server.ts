import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { ResearchEngine } from "./core/engine.js";
import {
  formatBriefOutput,
  formatInspectionOutput,
  formatPulseOutput,
  formatRelatedOutput,
  formatSearchOutput,
  formatSourcesOutput,
  formatTrendingOutput,
} from "./format.js";
import { recordUsage, type SourceTelemetryStat } from "./utils/telemetry.js";

const SOURCE_IDS = [
  "github",
  "github_issues",
  "github_releases",
  "huggingface",
  "arxiv",
  "openreview",
  "openalex",
  "europepmc",
  "semanticscholar",
  "lesswrong",
  "datasets",
  "benchmarks",
  "stackexchange",
  "blogs",
  "docs",
  "hackernews",
  "lobsters",
  "bluesky",
  "packages",
  "youtube",
  "reddit",
  "x",
  "exa",
] as const;

const DOMAINS = ["auto", "ai", "science", "math", "software", "general"] as const;
const INTENTS = [
  "auto",
  "exploratory",
  "release_bug",
  "benchmark_eval",
  "paper_deep",
  "community_consensus",
] as const;
const RECENCY = ["day", "week", "month", "year", "any"] as const;
const SORT_MODES = ["relevance", "recent", "popular"] as const;

export function createResearchServer(engine = new ResearchEngine()): McpServer {
  const server = new McpServer(
    {
      name: "sapho",
      version: "0.1.0",
    },
    {
      instructions: [
        "Sapho gives you stateless, live research across GitHub, Hugging Face, arXiv, OpenReview, OpenAlex (+ Crossref fallback), Europe PMC, curated engineering blogs, LessWrong, Kaggle/Zenodo, StackExchange, YouTube (with descriptions/transcripts), Hacker News, Bluesky, npm/crates/PyPI, and optional Reddit, X/Twitter & Exa backends.",
        "Use two gears: call `sapho_pulse` (~0.7s) for quick reality checks on current versions, releases, models, papers, or fast-moving claims; call `sapho_brief` for a categorized landscape map (~20 items balanced across papers, code, models/datasets, blogs, and talks/community) plus deep dives when exploring a topic, comparing approaches, or brainstorming a project.",
        "Follow up with `inspect_artifact` (with optional `path` or `grep`) and `find_related` to verify specifics and surface trade-offs before synthesizing. Keep queries concise (2–5 core terms, using `altQueries` for synonyms) and always cite the full canonical `https://` URLs returned by Sapho rather than bare IDs or package names.",
      ].join(" "),
    },
  );

  server.registerTool(
    "sapho_pulse",
    {
      title: "Fast Reality Check (System 1 Pulse)",
      description:
        "Fast (~1s), compact reality-check snapshot across top live sources with no heavy deep-dives. Use during normal everyday work whenever you want a quick freshness check on any fast-moving topic, consensus, release, model, library, or claim.",
      inputSchema: {
        query: z.string().min(1).describe("Concise search query for a fast live pulse."),
        domain: z.enum(DOMAINS).default("auto").describe("Domain routing hint."),
        recency: z.enum(RECENCY).default("any").describe("Optional recency filter."),
        limit: z.number().int().min(3).max(12).default(8).describe("Number of compact hits (default: 8)."),
      },
    },
    async (args) => {
      const started = Date.now();
      const result = await engine.pulse({
        query: args.query,
        domain: args.domain,
        recency: args.recency,
        limit: args.limit,
      });
      const text = formatPulseOutput(result);
      await recordUsage({
        surface: "mcp",
        command: "pulse",
        query: args.query,
        domain: result.resolvedDomain,
        durationMs: Date.now() - started,
        cacheHit: result.cacheHit,
        resultCount: result.clusters.length,
        outputChars: text.length,
        topIds: result.clusters.slice(0, 3).map((c) => c.primary.id),
        sourceStats: result.sourceStats?.map(
          (s): SourceTelemetryStat => ({ source: s.source, count: s.count, ms: s.durationMs, warn: s.warning }),
        ),
        warnings: result.warnings,
      });
      return {
        content: [{ type: "text", text }],
      };
    },
  );

  server.registerTool(
    "sapho_brief",
    {
      title: "Full Research Landscape & Brief (System 2)",
      description:
        "Slow-mode compound research dossier: maps ~20 results grouped by category (Papers, Open-Source Code, Models & Datasets, Blogs, Talks/Community) so you see the full field, then auto-inspects the top 3-4 flagship artifacts in parallel within a token budget.",
      inputSchema: {
        query: z.string().min(1).describe("Topic, technique, benchmark, or problem to research."),
        altQueries: z
          .array(z.string().min(1))
          .max(3)
          .optional()
          .describe(
            "Recommended for conceptual topics: 1-3 alternate phrasings or domain synonyms (e.g., ['pluralistic alignment', 'personalized RLHF']) run in parallel for wider recall.",
          ),
        domain: z.enum(DOMAINS).default("auto").describe("Domain hint (default: auto)."),
        intent: z
          .enum(INTENTS)
          .default("auto")
          .describe("Optional task intent routing hint (auto detects release/bug, benchmark/eval, paper deep-dive, or community consensus)."),
        sources: z.array(z.enum(SOURCE_IDS)).optional().describe("Optional explicit source IDs."),
        includeX: z.boolean().default(false).describe("Also query X/Twitter if available."),
        rerank: z
          .boolean()
          .optional()
          .describe("Optional: apply local ONNX cross-encoder semantic reranker (default: env SAPHO_RERANK)."),
        recency: z.enum(RECENCY).default("any").describe("Recency window."),
        sort: z.enum(SORT_MODES).default("relevance").describe("Ranking mode."),
        limit: z.number().int().min(3).max(30).default(20).describe("Total clusters to include in the landscape map."),
        inspectTop: z.number().int().min(1).max(5).default(3).describe("Top clusters to deep-inspect."),
        maxChars: z.number().int().min(1500).max(30000).default(14000).describe("Total character budget."),
        language: z.string().optional().describe("Optional GitHub language filter."),
        arxivCategory: z.string().optional().describe("Optional arXiv category filter."),
        xHandles: z.array(z.string()).optional().describe("Optional X/Twitter handles when X is enabled."),
      },
    },
    async (args) => {
      const started = Date.now();
      const result = await engine.brief({
        query: args.query,
        altQueries: args.altQueries,
        domain: args.domain,
        intent: args.intent,
        sources: args.sources,
        includeX: args.includeX,
        rerank: args.rerank,
        recency: args.recency,
        sort: args.sort,
        limit: args.limit,
        inspectTop: args.inspectTop,
        maxChars: args.maxChars,
        filters: {
          language: args.language,
          arxivCategory: args.arxivCategory,
          xHandles: args.xHandles,
        },
      });
      const text = formatBriefOutput(result);
      const allIds = [
        ...result.deepDives.map((d) => d.cluster.primary.id),
        ...result.additionalResults.map((c) => c.primary.id),
      ];
      await recordUsage({
        surface: "mcp",
        command: "brief",
        query: args.query,
        domain: result.resolvedDomain,
        durationMs: Date.now() - started,
        cacheHit: result.cacheHit,
        resultCount: allIds.length,
        totalArtifacts: result.totalArtifacts,
        outputChars: text.length,
        topIds: allIds.slice(0, 3),
        sourceStats: result.sourceStats?.map(
          (s): SourceTelemetryStat => ({ source: s.source, count: s.count, ms: s.durationMs, warn: s.warning }),
        ),
        warnings: result.warnings,
      });
      return {
        content: [{ type: "text", text }],
      };
    },
  );

  server.registerTool(
    "sapho_search",
    {
      title: "Search Research & Open-Source Ecosystems",
      description:
        "Fan out a research query across GitHub, Hugging Face (papers, models, datasets, Spaces), arXiv, OpenAlex, Hacker News, Bluesky, npm/crates.io, and configured X/Exa backends. Deduplicates and cross-links papers, repos, models, and discussions into ranked clusters.",
      inputSchema: {
        query: z.string().min(1).describe("Topic, technique, benchmark, or problem to research."),
        altQueries: z
          .array(z.string().min(1))
          .max(3)
          .optional()
          .describe(
            "Optional 1-3 alternate phrasings or domain synonyms searched in parallel to avoid keyword blind spots.",
          ),
        domain: z
          .enum(DOMAINS)
          .default("auto")
          .describe("Domain hint for automatic source selection (default: auto)."),
        intent: z
          .enum(INTENTS)
          .default("auto")
          .describe("Optional task intent routing hint (default: auto)."),
        sources: z
          .array(z.enum(SOURCE_IDS))
          .optional()
          .describe("Optional explicit list of sources to query instead of automatic domain routing."),
        includeX: z
          .boolean()
          .default(false)
          .describe("Also query X/Twitter (e.g., via local Ardia Grok or configured X API) in addition to fast API sources."),
        rerank: z
          .boolean()
          .optional()
          .describe("Optional: apply local ONNX cross-encoder semantic reranker (default: env SAPHO_RERANK)."),
        recency: z
          .enum(RECENCY)
          .default("any")
          .describe("Filter for recent work: day, week, month, year, or any."),
        sort: z
          .enum(SORT_MODES)
          .default("relevance")
          .describe("Ranking preference: relevance, recent, or popular."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(30)
          .default(15)
          .describe("Maximum number of clustered results to return (1-30)."),
        language: z
          .string()
          .optional()
          .describe("Optional programming language filter for GitHub (e.g., python, typescript, rust)."),
        arxivCategory: z
          .string()
          .optional()
          .describe("Optional arXiv category filter (e.g., cs.AI, cs.CL, math.NT, quant-ph)."),
        xHandles: z
          .array(z.string())
          .optional()
          .describe("Optional X/Twitter handles to focus on when the X source is configured."),
      },
    },
    async (args) => {
      const started = Date.now();
      const result = await engine.search({
        query: args.query,
        altQueries: args.altQueries,
        domain: args.domain,
        intent: args.intent,
        sources: args.sources,
        includeX: args.includeX,
        rerank: args.rerank,
        recency: args.recency,
        sort: args.sort,
        limit: args.limit,
        filters: {
          language: args.language,
          arxivCategory: args.arxivCategory,
          xHandles: args.xHandles,
        },
      });
      const text = formatSearchOutput(result);
      await recordUsage({
        surface: "mcp",
        command: "search",
        query: args.query,
        domain: result.resolvedDomain,
        durationMs: Date.now() - started,
        cacheHit: result.cacheHit,
        resultCount: result.clusters.length,
        totalArtifacts: result.totalArtifacts,
        outputChars: text.length,
        topIds: result.clusters.slice(0, 3).map((c) => c.primary.id),
        sourceStats: result.sourceStats.map(
          (s): SourceTelemetryStat => ({ source: s.source, count: s.count, ms: s.durationMs, warn: s.warning }),
        ),
        warnings: result.sourceStats.filter((s) => s.warning).map((s) => `${s.source}: ${s.warning}`),
      });
      return {
        content: [{ type: "text", text }],
      };
    },
  );

  server.registerTool(
    "sapho_trending",
    {
      title: "Trending Papers, Repos & Discussions",
      description:
        "See what researchers and builders are posting right now across Hugging Face Daily Papers, high-momentum recent GitHub repos, Hacker News, and (when a topic is provided) Bluesky.",
      inputSchema: {
        topic: z
          .string()
          .optional()
          .describe("Optional topic filter (e.g., 'agent orchestration', 'rl', 'compiler')."),
        domain: z
          .enum(DOMAINS)
          .default("auto")
          .describe("Optional domain hint."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(30)
          .default(15)
          .describe("Maximum number of trending items to return."),
      },
    },
    async (args) => {
      const result = await engine.trending({
        topic: args.topic,
        domain: args.domain,
        limit: args.limit,
      });
      return {
        content: [{ type: "text", text: formatTrendingOutput(result) }],
      };
    },
  );

  server.registerTool(
    "inspect_artifact",
    {
      title: "Deep-Inspect a Repo, Paper, Model, Discussion, or URL",
      description:
        "Read the real substance of a discovered artifact: GitHub README + file tree + latest release; arXiv/HF paper abstract + AI summary + official GitHub repo + linked models/datasets + citations; HF model/dataset card; Hacker News top comments; or webpage text.",
      inputSchema: {
        target: z
          .string()
          .min(1)
          .describe(
            "URL or canonical ID from sapho_search (e.g., 'github:owner/repo', 'arxiv:2511.15755', 'hf:model:org/model', 'hn:12345', 'pypi:pydantic', or any https:// URL including .pdf).",
          ),
        path: z
          .string()
          .optional()
          .describe("For GitHub repos, optional file or directory path to inspect (e.g., 'evals/' or 'src/eval.py')."),
        grep: z
          .string()
          .optional()
          .describe("Optional regex or keyword filter to keep only matching sections/code blocks from long docs."),
        maxChars: z
          .number()
          .int()
          .min(1000)
          .max(25000)
          .default(8000)
          .describe("Maximum characters to include from long content like READMEs or paper text."),
        includeFullText: z
          .boolean()
          .default(false)
          .describe("For arXiv papers, fetch the HTML full-text excerpt (or fall back to PDF text extraction)."),
      },
    },
    async (args) => {
      const started = Date.now();
      try {
        const result = await engine.inspect(args.target, {
          path: args.path,
          grep: args.grep,
          maxChars: args.maxChars,
          includeFullText: args.includeFullText,
        });
        const text = formatInspectionOutput(result);
        await recordUsage({
          surface: "mcp",
          command: "inspect",
          query: args.target,
          durationMs: Date.now() - started,
          resultCount: result.sections.length,
          outputChars: text.length,
          topIds: [result.target],
        });
        return {
          content: [{ type: "text", text }],
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        await recordUsage({
          surface: "mcp",
          command: "inspect",
          query: args.target,
          durationMs: Date.now() - started,
          resultCount: 0,
          outputChars: 0,
          topIds: [],
          error: msg,
        });
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Failed to inspect "${args.target}": ${msg}`,
            },
          ],
        };
      }
    },
  );

  server.registerTool(
    "find_related",
    {
      title: "Traverse Citations, Linked Code & Discussions",
      description:
        "Given a paper (arXiv ID, DOI, or URL) or GitHub repository, find citing papers, referenced papers, linked official repos/models, community discussions (HN & Bluesky), and similar repositories.",
      inputSchema: {
        target: z
          .string()
          .min(1)
          .describe("Paper ID/URL (e.g., 'arxiv:2511.15755') or GitHub repo (e.g., 'github:owner/repo')."),
        limit: z
          .number()
          .int()
          .min(3)
          .max(15)
          .default(8)
          .describe("Maximum results per category (citing papers, references, discussions, repos)."),
      },
    },
    async (args) => {
      const started = Date.now();
      const result = await engine.findRelated(args.target, args.limit);
      const text = formatRelatedOutput(result);
      const totalNeighbors =
        result.citingPapers.length +
        result.referencedPapers.length +
        result.discussions.length +
        result.similarRepos.length;
      await recordUsage({
        surface: "mcp",
        command: "related",
        query: args.target,
        durationMs: Date.now() - started,
        resultCount: totalNeighbors,
        outputChars: text.length,
        topIds: [args.target],
        warnings: result.warnings,
      });
      return {
        content: [{ type: "text", text }],
      };
    },
  );

  server.registerTool(
    "list_sources",
    {
      title: "List Research Sources & Configuration",
      description:
        "Show all research sources, which ones are active out of the box, which backends are configured (e.g., GitHub auth, X/Twitter provider), and setup hints for optional API keys.",
      inputSchema: {},
    },
    async () => {
      const statuses = await engine.listSources();
      return {
        content: [{ type: "text", text: formatSourcesOutput(statuses) }],
      };
    },
  );

  // Built-in prompts so any MCP client can invoke structured research workflows directly
  server.registerPrompt(
    "prior_art_sweep",
    {
      title: "Prior-Art & Active Research Sweep",
      description:
        "Autonomously survey open-source repos, papers, benchmarks, and practitioner discussions relevant to an idea or project before building.",
      argsSchema: {
        idea: z.string().describe("The idea, problem, or project you want to research."),
        recency: z
          .enum(RECENCY)
          .optional()
          .describe("Optional recency focus (e.g., month or year)."),
      },
    },
    ({ idea, recency }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: [
              `Run a thorough prior-art and active-research sweep for: "${idea}".`,
              `1. Run \`sapho_search\` with 2-3 complementary query angles (e.g., implementations/evals, recent papers, practitioner discussions${recency ? `, recency="${recency}"` : ""}).`,
              `2. Call \`inspect_artifact\` on the 2-4 highest-signal repos, papers, or HN threads so your summary reflects real experimental details (not just titles).`,
              `3. Use \`find_related\` on the most pivotal paper or repo to surface linked code, citing follow-ups, and community critique.`,
              `4. Synthesize a crisp brief covering:`,
              `   - **What people already built** (repos/packages worth reusing or forking, with concrete links)`,
              `   - **Recent experiments, evals & papers** (methods compared, findings, metrics)`,
              `   - **Practitioner takeaways & pitfalls** (from discussions/issues)`,
              `   - **Suggested next step** for our project.`,
            ].join("\n"),
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    "radar_brief",
    {
      title: "What Builders & Researchers Posted Recently",
      description:
        "Surface fresh papers, repos, models, and discussions on a topic from the past week or month.",
      argsSchema: {
        topic: z.string().describe("Topic to scan (e.g., 'agent orchestration', 'rl fine-tuning', 'rust web frameworks')."),
      },
    },
    ({ topic }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: [
              `Give me a fresh radar brief on what builders and researchers are doing around: "${topic}".`,
              `1. Call \`sapho_trending\` with topic="${topic}" AND \`sapho_search\` with recency="month", sort="recent".`,
              `2. Inspect the top 2-3 most interesting new artifacts with \`inspect_artifact\`.`,
              `3. Present the 5-8 highest-signal discoveries with why each one matters and links to the actual code/paper/thread.`,
            ].join("\n"),
          },
        },
      ],
    }),
  );

  return server;
}

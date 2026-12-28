import { ResearchEngine } from "../src/core/engine.js";
import type { DomainCategory } from "../src/types.js";

interface EvalCase {
  name: string;
  query: string;
  expectedDomain: Exclude<DomainCategory, "auto">;
  /** At least one regex must match within the top-5 results (title + summary + url). */
  mustMatchAny: RegExp[];
  minAvgTop5Relevance: number;
  quick?: boolean;
}

const GOLDEN_CASES: EvalCase[] = [
  {
    name: "AI: Agent orchestration RL vs skills",
    query: "making agents better at orchestration with RL vs skills",
    expectedDomain: "ai",
    mustMatchAny: [/skillorchestra|toolorchestra|maestro|orchestrat/i],
    minAvgTop5Relevance: 0.45,
    quick: true,
  },
  {
    name: "AI: Agent orchestration evals",
    query: "agent orchestration eval benchmark",
    expectedDomain: "ai",
    mustMatchAny: [/ms-eval|perspectivegap|orchbench|claw-eval|orchestrat/i],
    minAvgTop5Relevance: 0.5,
    quick: true,
  },
  {
    name: "AI: GRPO post-training",
    query: "GRPO reinforcement learning post-training open weights",
    expectedDomain: "ai",
    mustMatchAny: [/grpo|deepseek|reinforcement|rlhf|verl|openrlhf|trl/i],
    minAvgTop5Relevance: 0.45,
  },
  {
    name: "AI: Mechanistic interpretability sparse autoencoders",
    query: "mechanistic interpretability sparse autoencoders LLM",
    expectedDomain: "ai",
    mustMatchAny: [/sparse autoencoder|sae|interpretability|circuit|monosemantic/i],
    minAvgTop5Relevance: 0.5,
  },
  {
    name: "AI: Speculative decoding",
    query: "speculative decoding LLM inference speedup",
    expectedDomain: "ai",
    mustMatchAny: [/speculative|eagle|medusa|draft model|decoding/i],
    minAvgTop5Relevance: 0.5,
  },
  {
    name: "AI: Context engineering & prompt evals",
    query: "LLM evals harness context engineering agents",
    expectedDomain: "ai",
    mustMatchAny: [/eval|harness|context|anthropic|promptfoo|inspect/i],
    minAvgTop5Relevance: 0.45,
  },
  {
    name: "Software: Rust SQLite / embedded DB",
    query: "rust sqlite embedded database library",
    expectedDomain: "software",
    mustMatchAny: [/rusqlite|libsql|turso|sqlx|sqlite/i],
    minAvgTop5Relevance: 0.5,
    quick: true,
  },
  {
    name: "Software: TypeScript MCP SDK",
    query: "typescript model context protocol server sdk",
    expectedDomain: "software",
    mustMatchAny: [/modelcontextprotocol|mcp|typescript-sdk|fastmcp/i],
    minAvgTop5Relevance: 0.45,
  },
  {
    name: "Software: CRDT local-first sync",
    query: "CRDT local-first collaborative editing library",
    expectedDomain: "software",
    mustMatchAny: [/automerge|yjs|loro|crdt|local-first/i],
    minAvgTop5Relevance: 0.45,
  },
  {
    name: "Software: Tree-sitter incremental parser",
    query: "incremental parser syntax tree compiler library",
    expectedDomain: "software",
    mustMatchAny: [/tree-sitter|lezer|parser|incremental/i],
    minAvgTop5Relevance: 0.45,
  },
  {
    name: "Science: CRISPR protein design",
    query: "CRISPR protein folding deep learning",
    expectedDomain: "science",
    mustMatchAny: [/crispr|alphafold|protein|esm|fold/i],
    minAvgTop5Relevance: 0.45,
    quick: true,
  },
  {
    name: "Science: Quantum error correction surface codes",
    query: "quantum error correction surface code threshold",
    expectedDomain: "science",
    mustMatchAny: [/surface code|quantum error|qec|stabilizer|threshold/i],
    minAvgTop5Relevance: 0.5,
  },
  {
    name: "Science: Single-cell RNA foundation models",
    query: "single cell RNA sequencing foundation model biology",
    expectedDomain: "science",
    mustMatchAny: [/scgpt|geneformer|single-cell|scrna|transcriptom/i],
    minAvgTop5Relevance: 0.45,
  },
  {
    name: "Math: Lean 4 formalization",
    query: "Lean4 theorem proving formalization mathlib",
    expectedDomain: "math",
    mustMatchAny: [/lean|mathlib|formaliz|theorem/i],
    minAvgTop5Relevance: 0.45,
    quick: true,
  },
  {
    name: "Math: Sheaf cohomology algebraic geometry",
    query: "sheaf cohomology algebraic geometry",
    expectedDomain: "math",
    mustMatchAny: [/sheaf|cohomology|algebraic geometry/i],
    minAvgTop5Relevance: 0.55,
  },
  {
    name: "Math: Optimal transport Wasserstein",
    query: "optimal transport stochastic differential equation Wasserstein",
    expectedDomain: "math",
    mustMatchAny: [/wasserstein|optimal transport|fokker-planck|sinkhorn/i],
    minAvgTop5Relevance: 0.5,
  },
];

async function main(): Promise<void> {
  const quickOnly = process.argv.includes("--quick");
  const cases = quickOnly ? GOLDEN_CASES.filter((c) => c.quick) : GOLDEN_CASES;
  const engine = new ResearchEngine();

  let passed = 0;
  let totalCrossLinked = 0;
  let totalTop5 = 0;

  console.log(`Running ${cases.length} golden relevance eval case(s)...\n`);

  for (const c of cases) {
    const started = Date.now();
    const out = await engine.search({ query: c.query, limit: 8 });
    const ms = Date.now() - started;
    const top5 = out.clusters.slice(0, 5);
    const avgRel =
      top5.length > 0
        ? top5.reduce((acc, item) => acc + item.relevance, 0) / top5.length
        : 0;
    const corpus = top5
      .map((item) => `${item.primary.title} ${item.primary.summary} ${item.primary.url}`)
      .join("\n");
    const matchedMust = c.mustMatchAny.some((re) => re.test(corpus));
    const domainOk = out.resolvedDomain === c.expectedDomain;
    const relOk = avgRel >= c.minAvgTop5Relevance;
    const crossLinked = top5.filter((x) => x.sources.length >= 2).length;
    totalCrossLinked += crossLinked;
    totalTop5 += top5.length;

    const ok = domainOk && matchedMust && relOk && top5.length >= 3;
    if (ok) passed += 1;

    const badge = ok ? "PASS" : "FAIL";
    console.log(
      `[${badge}] ${c.name} (${ms}ms) | domain=${out.resolvedDomain}${domainOk ? "" : ` (expected ${c.expectedDomain})`} | top5_rel=${avgRel.toFixed(2)} | must_hit=${matchedMust} | cross_linked=${crossLinked}/${top5.length} | kinds=${[...new Set(top5.map((x) => x.primary.kind))].join(",")}`,
    );
    if (!ok) {
      console.log(`       Top titles: ${top5.map((x) => x.primary.title.slice(0, 55)).join(" | ")}`);
    }
  }

  console.log(
    `\nSummary: ${passed}/${cases.length} passed | Cross-link rate in top-5: ${totalCrossLinked}/${totalTop5} (${totalTop5 ? Math.round((totalCrossLinked / totalTop5) * 100) : 0}%)`,
  );
  if (passed < cases.length) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

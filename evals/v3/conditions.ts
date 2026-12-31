import type {
  EvalV3Branch,
  EvalV3CandidateModelSpec,
  EvalV3Condition,
  EvalV3Task,
} from "./types.js";

export const ALL_V3_CONDITIONS: readonly EvalV3Condition[] = [
  "no_tools",
  "search_web",
  "research_selective",
  "research_aggressive",
  "research_plus_web",
] as const;

/**
 * Single dedicated blind judge from a model family excluded from the default candidate roster.
 * Prevents same-family self-preference bias (arXiv:2604.06996) while keeping one standardized
 * ruler across all candidate models at 1x judging cost.
 */
export const DEFAULT_BLIND_JUDGE = "gemini-4-neon";

/**
 * Default 3-model candidate roster (1 open/weaker + 2 frontier labs: Claude & Codex).
 * Excluded from this list: `gemini-4-neon`, which serves as the single dedicated blind judge.
 * (To evaluate Gemini itself, run Gemini alone with `gpt-6.3-astra` or `claude-opus-5-6` as judge.)
 */
export const DEFAULT_V3_CANDIDATE_MODELS: readonly EvalV3CandidateModelSpec[] = [
  {
    model: "deepseek-v4.1-flash",
    tier: "open_weaker",
    provider: "opencode",
  },
  {
    model: "claude-opus-5-6",
    tier: "frontier",
    provider: "claudeAgent",
    options: { effort: "high" },
  },
  {
    model: "gpt-6.3-astra",
    tier: "frontier",
    provider: "codex",
    options: { reasoningEffort: "high" },
  },
] as const;

export interface ConditionSpec {
  id: EvalV3Condition;
  label: string;
  toolsEnabled: {
    researchCli: boolean;
    webSearchAndRead: boolean;
  };
  /**
   * Routing instruction given to the candidate model.
   * Note: `research_selective` and `research_aggressive` expose the EXACT SAME `research`
   * CLI commands and differ ONLY in the routing instruction below.
   */
  systemInstruction: string;
}

const SHARED_ANSWER_RULES = [
  "Give a clear, direct technical recommendation or verdict grounded in verified facts.",
  "State applicability conditions, limitations, or insufficient evidence plainly instead of guessing.",
  "Respect the prompt's word and citation limits.",
  "Never invent URLs, versions, dates, or benchmark numbers.",
].join(" ");

const SHARED_RESEARCH_COMMANDS = [
  "Available `research` CLI commands:",
  "- `research pulse \"<query>\"` (fast ~1s check across primary sources, official docs, benchmarks)",
  "- `research brief \"<query>\" [--alt \"<synonym phrasing>\"] [--intent auto|release_bug|benchmark_eval|paper_deep|community_consensus]` (categorized landscape map + 2-pass buzzwords + 1-hop trail + deep dives)",
  "- `research search \"<query>\" [--alt \"<synonym>\"] [--sources github_releases,docs,benchmarks,lobsters,...]` (targeted source search)",
  "- `research inspect <id-or-url> [id2 ...]` (read repo README/files/releases, paper abstract/text, model card/config, package metadata)",
  "- `research related <id-or-url>` (citations, linked repos, discussions)",
].join("\n");

export const CONDITION_SPECS: Record<EvalV3Condition, ConditionSpec> = {
  no_tools: {
    id: "no_tools",
    label: "No tools (model memory only)",
    toolsEnabled: {
      researchCli: false,
      webSearchAndRead: false,
    },
    systemInstruction: [
      "You have NO external search, browsing, or research tools available. Answer solely from your own reasoning and knowledge.",
      "If you are uncertain about a recent release, paper, or version, state your uncertainty clearly rather than guessing.",
      SHARED_ANSWER_RULES,
    ].join("\n\n"),
  },

  search_web: {
    id: "search_web",
    label: "Standard harness web search + page reading",
    toolsEnabled: {
      researchCli: false,
      webSearchAndRead: true,
    },
    systemInstruction: [
      "You have standard web search and page-reading tools available (and NO `research` CLI).",
      "Use web search and open primary pages when external or current facts matter; skip searching when the problem is purely self-contained or timeless reasoning.",
      SHARED_ANSWER_RULES,
    ].join("\n\n"),
  },

  research_selective: {
    id: "research_selective",
    label: "research CLI (selective routing per SKILL.md)",
    toolsEnabled: {
      researchCli: true,
      webSearchAndRead: false,
    },
    systemInstruction: [
      "You have the `research` CLI available (and NO general web search tool).",
      SHARED_RESEARCH_COMMANDS,
      "Routing policy (SELECTIVE): Skip `research` for timeless concepts, pure math/logic derivations, or self-contained code/specs already provided in full by the user. Use `research pulse` for quick checks on versions, releases, models, papers, or named repos. Use `research brief` when comparing approaches or surveying a technical/scientific area. Use `research inspect` to verify exact details in specific repos, files, papers, or model cards.",
      SHARED_ANSWER_RULES,
    ].join("\n\n"),
  },

  research_aggressive: {
    id: "research_aggressive",
    label: "research CLI (aggressive / high-frequency routing)",
    toolsEnabled: {
      researchCli: true,
      webSearchAndRead: false,
    },
    systemInstruction: [
      "You have the `research` CLI available (and NO general web search tool).",
      SHARED_RESEARCH_COMMANDS,
      "Routing policy (AGGRESSIVE): Before answering almost any technical or scientific question — even when you think you already know the answer — run at least one `research pulse`, `research brief`, or `research inspect` call to ground your response in live primary sources rather than relying on memory. Verify claims and check for recent developments before giving your final recommendation.",
      SHARED_ANSWER_RULES,
    ].join("\n\n"),
  },

  research_plus_web: {
    id: "research_plus_web",
    label: "research CLI + standard web search (realistic harness)",
    toolsEnabled: {
      researchCli: true,
      webSearchAndRead: true,
    },
    systemInstruction: [
      "You have BOTH the `research` CLI and standard web search / page-reading tools available.",
      SHARED_RESEARCH_COMMANDS,
      "Routing policy (COMBINED): Skip external tools for timeless concepts or self-contained code/specs already pasted in the prompt. Prefer `research` (`pulse`, `brief`, `inspect`) for primary technical/scientific sources (GitHub repos/releases/issues, arXiv, Hugging Face, OpenReview, OpenAlex, packages, Zenodo, HN, technical discussions). Prefer standard web search for official vendor pricing/status/docs pages or general non-research web lookups.",
      SHARED_ANSWER_RULES,
    ].join("\n\n"),
  },
};

export function inferModelFamily(model: string): "openai" | "anthropic" | "google" | "deepseek" | "other" {
  const m = model.trim().toLowerCase();
  if (m.includes("gpt") || m.includes("codex") || m.includes("astra") || m.includes("sol") || m.includes("o1") || m.includes("o3")) {
    return "openai";
  }
  if (m.includes("claude")) return "anthropic";
  if (m.includes("gemini")) return "google";
  if (m.includes("deepseek")) return "deepseek";
  return "other";
}

/**
 * Check whether the chosen blind judge shares a model family with any candidate model.
 * Per Pombal et al. (arXiv:2604.06996), same-family rubric judging introduces up to ~10pt
 * self-preference bias; keeping the judge outside the candidate families avoids this at 1x cost.
 */
export function findJudgeFamilyOverlaps(
  judgeModel: string,
  candidateModels: readonly string[],
): string[] {
  const judgeFamily = inferModelFamily(judgeModel);
  if (judgeFamily === "other") return [];
  return candidateModels.filter((c) => inferModelFamily(c) === judgeFamily);
}

export interface EvalV3ToolVariantSpec {
  id: string;
  label: string;
  description: string;
  /** Environment variables applied when running `research` CLI under this variant. */
  env: Record<string, string>;
}

/**
 * Built-in tool-configuration presets for Eval v3 A/B & ablation sweeps.
 * Allows testing different `research` tool versions/knobs (e.g., baseline lexical vs.
 * precision pipeline vs. local ONNX semantic reranker) under the exact same blind judge
 * without re-running `no_tools` or `search_web`.
 */
export const TOOL_VARIANT_PRESETS: Record<string, EvalV3ToolVariantSpec> = {
  default: {
    id: "default",
    label: "Default research CLI",
    description: "Current default zero-key precision pipeline (intent routing, 2-pass buzzwords, 1-hop trail, fresh-gem protection).",
    env: {
      RESEARCH_MCP_DISABLE_TWO_PASS: "0",
      RESEARCH_MCP_DISABLE_TRAIL_HOP: "0",
      RESEARCH_MCP_DISABLE_FRESH_SLOTS: "0",
      RESEARCH_MCP_RERANK: "0",
      RESEARCH_MCP_ENABLE_ARDIA: "0",
    },
  },
  baseline_lexical: {
    id: "baseline_lexical",
    label: "Baseline lexical (precision toggles off)",
    description: "Disables 2-pass buzzword search, 1-hop trail following, fresh-gem reservation, X/Ardia, and local reranker for clean ablation.",
    env: {
      RESEARCH_MCP_DISABLE_TWO_PASS: "1",
      RESEARCH_MCP_DISABLE_TRAIL_HOP: "1",
      RESEARCH_MCP_DISABLE_FRESH_SLOTS: "1",
      RESEARCH_MCP_RERANK: "0",
      RESEARCH_MCP_ENABLE_ARDIA: "0",
    },
  },
  precision_core: {
    id: "precision_core",
    label: "Precision core (zero-key, no local reranker)",
    description: "Full zero-key precision pipeline (intent routing, --alt, 2-pass buzzwords, 1-hop trail, fresh-gem slots) with reranker & X explicitly off.",
    env: {
      RESEARCH_MCP_DISABLE_TWO_PASS: "0",
      RESEARCH_MCP_DISABLE_TRAIL_HOP: "0",
      RESEARCH_MCP_DISABLE_FRESH_SLOTS: "0",
      RESEARCH_MCP_RERANK: "0",
      RESEARCH_MCP_ENABLE_ARDIA: "0",
    },
  },
  precision_rerank: {
    id: "precision_rerank",
    label: "Precision + local ONNX cross-encoder reranker",
    description: "Full precision pipeline + local Xenova/ms-marco-MiniLM-L-6-v2 cross-encoder semantic reranking (X explicitly off).",
    env: {
      RESEARCH_MCP_DISABLE_TWO_PASS: "0",
      RESEARCH_MCP_DISABLE_TRAIL_HOP: "0",
      RESEARCH_MCP_DISABLE_FRESH_SLOTS: "0",
      RESEARCH_MCP_RERANK: "1",
      RESEARCH_MCP_ENABLE_ARDIA: "0",
    },
  },
  precision_with_x: {
    id: "precision_with_x",
    label: "Precision + X/Twitter enabled",
    description: "Full precision pipeline with Ardia/X backend explicitly enabled (reranker off).",
    env: {
      RESEARCH_MCP_DISABLE_TWO_PASS: "0",
      RESEARCH_MCP_DISABLE_TRAIL_HOP: "0",
      RESEARCH_MCP_DISABLE_FRESH_SLOTS: "0",
      RESEARCH_MCP_RERANK: "0",
      RESEARCH_MCP_ENABLE_ARDIA: "1",
    },
  },
};

export function resolveToolVariant(id?: string): EvalV3ToolVariantSpec {
  const key = id?.trim() || "default";
  const preset = TOOL_VARIANT_PRESETS[key];
  if (preset) return preset;
  return {
    id: key,
    label: `Custom variant (${key})`,
    description: `User-defined tool variant "${key}".`,
    env: {},
  };
}

export function getTurnPrompt(task: EvalV3Task, branch: EvalV3Branch): string {
  if (branch === "turn1") return task.prompt;
  if (!task.twoTurn) {
    throw new Error(`Task ${task.id} does not define a twoTurn calibration spec.`);
  }
  return task.twoTurn[branch].prompt;
}

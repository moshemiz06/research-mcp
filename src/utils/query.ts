const STOPWORDS = new Set([
  "a",
  "an",
  "the",
  "and",
  "or",
  "but",
  "for",
  "nor",
  "of",
  "on",
  "in",
  "at",
  "to",
  "from",
  "by",
  "with",
  "without",
  "about",
  "into",
  "onto",
  "over",
  "under",
  "between",
  "vs",
  "versus",
  "how",
  "what",
  "why",
  "when",
  "where",
  "who",
  "which",
  "is",
  "am",
  "im",
  "i'm",
  "are",
  "was",
  "were",
  "we",
  "you",
  "me",
  "it",
  "its",
  "it's",
  "be",
  "been",
  "being",
  "do",
  "does",
  "did",
  "doing",
  "done",
  "can",
  "could",
  "should",
  "would",
  "will",
  "may",
  "might",
  "make",
  "making",
  "build",
  "building",
  "work",
  "working",
  "want",
  "interested",
  "better",
  "best",
  "good",
  "great",
  "cool",
  "interesting",
  "stuff",
  "things",
  "people",
  "using",
  "use",
  "used",
  "way",
  "ways",
  "new",
  "latest",
  "recent",
  "find",
  "looking",
  "need",
  "help",
  "some",
  "any",
  "all",
  "more",
  "most",
  "very",
  "really",
  "just",
  "like",
  "their",
  "them",
  "they",
  "this",
  "that",
  "these",
  "those",
  "your",
  "our",
  "my",
  // Conversational & meta-question filler that breaks strict AND search APIs
  "still",
  "today",
  "someone",
  "mentioned",
  "actually",
  "genuinely",
  "already",
  "there",
  "here",
  "real",
  "main",
  "existing",
  "landscape",
  "approaches",
  "approach",
  "bottlenecks",
  "trade",
  "offs",
  "tradeoffs",
  "tradeoff",
  "worth",
  "room",
  "improve",
  "helps",
  "turn",
  "claim",
  "reports",
  "safe",
  "treat",
  "blindly",
  "fresh",
  "older",
  "circulating",
  "again",
  "thinking",
  "think",
  "shared",
  "against",
  "relying",
  "since",
  "pin",
  "pinning",
  "available",
  "now",
  "given",
  "opportunity",
  "alternative",
  "add",
  "value",
  "useful",
  "pays",
  "off",
  "effort",
  "fail",
  "practice",
  "brand",
]);

/**
 * Lightweight technical English stemmer so morphological variants match
 * (`eval`/`evals`/`evaluation`, `orchestrate`/`orchestration`/`orchestrator`,
 * `agents`/`agentic`, `models`/`modeling`, `fine-tuning`/`finetuned`).
 */
export function stemToken(raw: string): string {
  const w = raw.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (w.length <= 3) return w;

  // Explicit irregular / high-value technical stems
  if (w.startsWith("orchestrat")) return "orchestr";
  if (w.startsWith("evaluat") || w === "evals" || w === "eval") return "eval";
  if (w.startsWith("benchmark")) return "benchmark";
  if (w.startsWith("agentic") || w === "agents" || w === "agent") return "agent";
  if (w.startsWith("subagent")) return "subagent";
  if (w.startsWith("finetun") || w.startsWith("posttrain")) return w.slice(0, 7);
  if (w.startsWith("optimiz") || w.startsWith("optimis")) return "optim";
  if (w.startsWith("formaliz")) return "formal";
  if (w.startsWith("coordinat")) return "coordin";
  if (w.startsWith("delegat")) return "deleg";
  if (w.startsWith("quantiz")) return "quantiz";
  if (w.startsWith("tokeniz")) return "tokeniz";
  if (w.startsWith("retriev")) return "retriev";
  if (w.startsWith("generat")) return "generat";
  if (w.startsWith("reason")) return "reason";
  if (w.startsWith("compil")) return "compil";
  if (w.startsWith("pars")) return "pars";

  // General suffix trimming (conservative so short stems stay distinct)
  let s = w;
  if (s.length > 6 && s.endsWith("ations")) s = s.slice(0, -6);
  else if (s.length > 5 && s.endsWith("ation")) s = s.slice(0, -5);
  else if (s.length > 5 && s.endsWith("izing")) s = s.slice(0, -5);
  else if (s.length > 5 && s.endsWith("ment")) s = s.slice(0, -4);
  else if (s.length > 5 && s.endsWith("ness")) s = s.slice(0, -4);
  else if (s.length > 5 && s.endsWith("ings")) s = s.slice(0, -4);
  else if (s.length > 5 && s.endsWith("ing")) s = s.slice(0, -3);
  else if (s.length > 4 && s.endsWith("ies")) s = `${s.slice(0, -3)}y`;
  else if (s.length > 5 && s.endsWith("ied")) s = `${s.slice(0, -3)}y`;
  else if (s.length > 5 && s.endsWith("ers")) s = s.slice(0, -3);
  else if (s.length > 5 && s.endsWith("ed")) s = s.slice(0, -2);
  else if (s.length > 4 && s.endsWith("es") && !s.endsWith("ses")) s = s.slice(0, -2);
  else if (s.length > 3 && s.endsWith("s") && !s.endsWith("ss") && !s.endsWith("us") && !s.endsWith("is")) {
    s = s.slice(0, -1);
  }
  return s;
}

export function tokenizeStemmed(text: string): Set<string> {
  const out = new Set<string>();
  const addTokensFrom = (input: string) => {
    const rawTokens = input
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((t) => t.length >= 2 || /^\d+$/.test(t));
    for (const t of rawTokens) {
      out.add(t);
      out.add(stemToken(t));
    }
  };

  // Retain original tokens
  addTokensFrom(text);

  // Also apply identical phrase replacements as expandQueryConcepts so exact phrases match their canonical forms
  let phrased = text;
  for (const [pattern, token] of PHRASE_REPLACEMENTS) {
    phrased = phrased.replace(pattern, ` ${token} `);
  }
  if (phrased !== text) {
    addTokensFrom(phrased);
  }

  // Preserve concatenated hyphenated tokens like "fine-tuning" -> "finetun"
  const hyphenated = text.toLowerCase().match(/[a-z0-9]+-[a-z0-9]+/g) ?? [];
  for (const h of hyphenated) {
    const joined = h.replace(/-/g, "");
    out.add(joined);
    out.add(stemToken(joined));
  }
  return out;
}

const SYNONYM_GROUPS: string[][] = [
  ["rl", "reinforcement", "rlhf", "grpo", "ppo", "dpo"],
  ["eval", "benchmark", "harness", "leaderboard"],
  ["llm", "languagemodel", "lm"],
  ["vlm", "multimodal"],
  ["rag", "retriev"],
  ["mcp", "modelcontextprotocol"],
  ["finetun", "posttrain", "lora", "sft"],
  ["orchestr", "coordin", "deleg", "rout"],
  ["agent", "subagent", "multiagent"],
  ["ts", "typescript"],
  ["js", "javascript"],
  ["py", "python"],
  ["rs", "rust"],
  ["oss", "opensource"],
  ["ml", "machinelearning"],
  ["ai", "artificialintelligence"],
];

const SYNONYM_MAP = new Map<string, string[]>();
for (const group of SYNONYM_GROUPS) {
  const expanded = [...new Set(group.flatMap((g) => [g.toLowerCase(), stemToken(g)]))];
  for (const term of expanded) {
    SYNONYM_MAP.set(term, expanded);
  }
}

const PHRASE_REPLACEMENTS: Array<[RegExp, string]> = [
  [/\breinforcement\s+learning\b/gi, "rl"],
  [/\b(?:large\s+)?language\s+models?\b/gi, "llm"],
  [/\bmodel\s+context\s+protocol\b/gi, "mcp"],
  [/\bfine[-\s]?tun(?:e|ed|ing)\b/gi, "finetun"],
  [/\bpost[-\s]?train(?:ed|ing)?\b/gi, "posttrain"],
  [/\bmulti[-\s]?agents?\b/gi, "multiagent"],
  [/\bsub[-\s]?agents?\b/gi, "subagent"],
  [/\bopen[-\s]?source\b/gi, "opensource"],
  [/\bmachine\s+learning\b/gi, "machinelearning"],
];

/**
 * Splits a query into concept equivalence groups (stemmed + domain synonyms/acronyms).
 * Matching any variant in a group satisfies that concept.
 */
export function expandQueryConcepts(query: string): Array<Set<string>> {
  let normalized = query.trim();
  for (const [pattern, token] of PHRASE_REPLACEMENTS) {
    normalized = normalized.replace(pattern, ` ${token} `);
  }

  const rawTokens = normalized
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 2 && !STOPWORDS.has(t));

  const seenCanonical = new Set<string>();
  const groups: Array<Set<string>> = [];

  for (const tok of rawTokens) {
    const stem = stemToken(tok);
    if (seenCanonical.has(stem)) continue;
    seenCanonical.add(stem);

    const group = new Set<string>([tok, stem]);
    const syns = SYNONYM_MAP.get(stem);
    if (syns) {
      for (const s of syns) group.add(s);
    }
    groups.push(group);
  }

  return groups;
}

const TITLE_PREFIX_STRIP =
  /^(?:show hn:|ask hn:|launch hn:|kaggle:|zenodo:|collection:|space:|dataset:|npm:|crate:|pypi:|\[[^\]]+\]\s*)+/i;
const GENERIC_PREFIX_TOKENS = new Set([
  "learning",
  "survey",
  "review",
  "toward",
  "towards",
  "rethinking",
  "understanding",
  "improving",
  "evaluating",
  "benchmarking",
  "scaling",
  "training",
  "building",
  "introducing",
  "exploring",
  "analysis",
  "efficient",
  "unified",
  "general",
  "autonomous",
  "multi",
  "agent",
  "agents",
  "large",
  "deep",
  "open",
  "how",
  "why",
  "what",
]);

/**
 * Computes conservative normalized title fingerprints for fuzzy cross-source clustering
 * (e.g., matching an OpenReview paper with its arXiv preprint, HF entry, or HN thread).
 */
export function extractTitleFingerprints(
  rawTitle: string,
  options: { isSocialPost?: boolean } = {},
): {
  fullTitleKey?: string;
  namedPrefixKey?: string;
  /** Significant tokens from the title (including version digits). */
  significantTokens: Set<string>;
  /** Significant tokens from the remainder AFTER the ":" prefix, for independent overlap checks. */
  remainderTokens: Set<string>;
} {
  let cleaned = rawTitle.replace(TITLE_PREFIX_STRIP, "").trim();
  // Only strip trailing social author attribution ("— @handle" or "— Name (@handle)"), never normal paper subtitles
  if (options.isSocialPost || /\s+—\s+(?:@\S+|.+?\(@\S+\))$/.test(cleaned)) {
    cleaned = cleaned.replace(/\s+—\s+(?:@\S+|.+?\(@\S+\))$/, "").trim();
  }

  const words = cleaned
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => (w.length >= 2 || /^\d+$/.test(w)) && !STOPWORDS.has(w));
  const significantTokens = new Set(words.map(stemToken));

  // Full normalized title key (requires >= 4 significant tokens and >= 22 chars; keeps version digits like "2" vs "3")
  const joined = words.join(" ");
  const fullTitleKey = words.length >= 4 && joined.length >= 22 ? `title:${joined}` : undefined;

  // Named project/paper prefix before ":" (e.g., "SkillOrchestra: ...", "MS-Eval: ...", "TANGO: ...")
  let namedPrefixKey: string | undefined;
  let remainderTokens = new Set<string>(significantTokens);
  const colonIdx = cleaned.indexOf(":");
  if (colonIdx >= 3 && colonIdx <= 32) {
    const rawPrefix = cleaned.slice(0, colonIdx).trim();
    const rawRemainder = cleaned.slice(colonIdx + 1).trim();
    const normPrefix = rawPrefix.toLowerCase().replace(/[^a-z0-9]/g, "");
    const prefixWords = rawPrefix
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter(Boolean);
    const hasDistinctiveShape =
      /[A-Z]{2,}|[a-z][A-Z]|[-0-9]/.test(rawPrefix) ||
      (prefixWords.length === 1 && normPrefix.length >= 8);
    const isGeneric =
      prefixWords.length === 1
        ? GENERIC_PREFIX_TOKENS.has(prefixWords[0]!)
        : prefixWords.every((w) => GENERIC_PREFIX_TOKENS.has(w) || STOPWORDS.has(w));
    if (normPrefix.length >= 4 && prefixWords.length <= 3 && hasDistinctiveShape && !isGeneric) {
      namedPrefixKey = `name:${normPrefix}`;
      const remWords = rawRemainder
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((w) => (w.length >= 2 || /^\d+$/.test(w)) && !STOPWORDS.has(w));
      remainderTokens = new Set(remWords.map(stemToken));
    }
  }

  return { fullTitleKey, namedPrefixKey, significantTokens, remainderTokens };
}

const LEXICAL_NOISE_WORDS = new Set([
  "private",
  "personal",
  "another",
  "developer",
  "developers",
  "developer's",
  "builder",
  "builders",
  "mathematician",
  "mathematicians",
  "consumer",
  "hardware",
  "single",
  "laptop",
  "interactive",
  "informal",
  "arguments",
  "past",
  "across",
  "sessions",
  "clients",
  "desktop",
  "speed",
  "up",
  "today",
  "existing",
  "main",
  "real",
]);

/**
 * Distills a natural-language research query into tight technical keywords
 * suitable for strict lexical AND search engines (GitHub, arXiv, HN, Bluesky).
 * Preserves already-tight queries and explicit operators (e.g., `stars:>100`).
 */
export function toLexicalQuery(raw: string, maxTerms = 5): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";

  if (/\b(?:stars:|language:|topic:|cat:|ti:|au:|all:)/i.test(trimmed)) {
    return trimmed;
  }

  const tokens = trimmed
    .replace(/[?!,;()[\]{}"]/g, " ")
    .split(/\s+/)
    .map((t) => t.replace(/^[-:.`']+|[-:.`']+$/g, ""))
    .filter(Boolean);

  if (tokens.length <= 3) {
    return tokens.join(" ");
  }

  const seen = new Set<string>();
  const kept: string[] = [];
  for (const tok of tokens) {
    const lower = tok.toLowerCase();
    if (STOPWORDS.has(lower) || LEXICAL_NOISE_WORDS.has(lower)) continue;
    if (lower.length < 2) continue;
    if (seen.has(lower)) continue;
    seen.add(lower);
    kept.push(tok);
  }

  if (kept.length === 0) {
    return tokens.slice(0, maxTerms).join(" ");
  }

  return kept.slice(0, maxTerms).join(" ");
}

const NON_ENTITY_CAPITALIZED = new Set([
  "ai",
  "ml",
  "dl",
  "rl",
  "nlp",
  "llm",
  "llms",
  "vlm",
  "vlms",
  "mcp",
  "api",
  "apis",
  "sdk",
  "cli",
  "gui",
  "sql",
  "nosql",
  "crdt",
  "crdts",
  "rna",
  "dna",
  "gpu",
  "gpus",
  "cpu",
  "cpus",
  "tpu",
  "wasm",
  "http",
  "grpc",
  "json",
  "yaml",
  "html",
  "css",
  "rust",
  "python",
  "typescript",
  "javascript",
  "golang",
  "java",
  "kotlin",
  "swift",
  "ruby",
  "scala",
  "elixir",
  "haskell",
  "ocaml",
  "zig",
  "cpp",
  "linux",
  "macos",
  "windows",
  "android",
  "ios",
  "web",
  "cloud",
  "edge",
  "local",
  "open",
  "source",
  "best",
  "top",
  "new",
  "recent",
  "latest",
  "modern",
  "fast",
  "fast",
  "real",
  "production",
  "embedded",
  "distributed",
  "collaborative",
  "quantum",
  "error",
  "correction",
  "surface",
  "codes",
  "automated",
  "theorem",
  "proving",
  "single",
  "cell",
  "foundation",
  "models",
  "speculative",
  "decoding",
  "agent",
  "agents",
  "harness",
  "harnesses",
  "benchmark",
  "benchmarks",
  "dataset",
  "datasets",
  "paper",
  "papers",
  "repo",
  "repos",
  "library",
  "libraries",
  "framework",
  "frameworks",
  "extension",
  "extensions",
  "vector",
  "sync",
  "sqlite",
  "postgres",
  "postgresql",
  "mysql",
  "redis",
]);

export interface ExtractedEntity {
  raw: string;
  normalized: string;
  /** True for unambiguous technical identifiers (camelCase/mixedCase or punctuated like `libSQL`, `DuckDB`, `vLLM`, `sqlite-vec`, `llama.cpp`). */
  distinctive: boolean;
}

/**
 * Extracts named project/library/tool entities when a query compares multiple
 * distinct projects (e.g., "embedded SQLite libSQL Turso DuckDB vector sync",
 * "Yjs Automerge Loro CRDT", "vLLM SGLang TensorRT-LLM").
 */
export function extractComparisonEntities(query: string): ExtractedEntity[] {
  const rawTokens = query
    .replace(/[?!,;()[\]{}"/]/g, " ")
    .split(/\s+/)
    .map((t) => t.replace(/^[:.]+|[:.]+$/g, ""))
    .filter(Boolean);

  const seen = new Set<string>();
  const entities: ExtractedEntity[] = [];

  for (let i = 0; i < rawTokens.length; i++) {
    const tok = rawTokens[i]!;
    const lower = tok.toLowerCase();
    if (tok.length < 3 || STOPWORDS.has(lower) || NON_ENTITY_CAPITALIZED.has(lower)) {
      continue;
    }

    const isMixedCase = /[a-z][A-Z]|[A-Z]{2,}[a-z]/.test(tok);
    const isPunctuatedTool =
      /^[A-Za-z][A-Za-z0-9]*[-.][A-Za-z0-9]+$/.test(tok) &&
      !/^(?:open-source|local-first|in-context|fine-tuning|multi-agent|single-cell|real-world|real-time|end-to-end|sub-agents?|state-of-the-art|open-weights?|self-improvement)$/i.test(
        tok,
      );
    const isTitleCaseProper = /^[A-Z][a-z]{2,}[0-9]*$/.test(tok) && i > 0;

    if (!isMixedCase && !isPunctuatedTool && !isTitleCaseProper) {
      continue;
    }

    if (seen.has(lower)) continue;
    seen.add(lower);
    entities.push({
      raw: tok,
      normalized: lower,
      distinctive: isMixedCase || isPunctuatedTool,
    });
  }

  return entities;
}

/**
 * Counts meaningful non-stopword content tokens in a query.
 */
export function countContentWords(raw: string): number {
  const tokens = raw
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/[?!,;()[\]{}"'`]/g, " ")
    .split(/\s+/)
    .map((t) => t.replace(/^[:.]+|[:.]+$/g, ""))
    .filter(Boolean);
  const seen = new Set<string>();
  for (const tok of tokens) {
    const lower = tok.toLowerCase();
    if (lower.length < 2 || STOPWORDS.has(lower) || LEXICAL_NOISE_WORDS.has(lower)) continue;
    seen.add(lower);
  }
  return seen.size;
}

const DISTILL_GENERIC_MODIFIERS = new Set([
  "training-free",
  "training",
  "open-weight",
  "open-weights",
  "open-source",
  "frozen",
  "late",
  "early",
  "prevents",
  "preventing",
  "prevent",
  "avoid",
  "avoiding",
  "paper",
  "papers",
  "preprint",
  "preprints",
  "literature",
  "study",
  "studies",
  "method",
  "methods",
  "approach",
  "approaches",
  "technique",
  "techniques",
  "framework",
  "frameworks",
  "algorithm",
  "algorithms",
  "system",
  "systems",
  "model",
  "models",
  "llm",
  "llms",
  "tool",
  "tools",
  "library",
  "libraries",
  "benchmark",
  "benchmarks",
  "evaluation",
  "performance",
  "results",
  "evidence",
  "empirical",
  "novel",
  "improved",
  "efficient",
  "effective",
  "simple",
  "scalable",
  "fast",
  "large",
  "small",
  "current",
  "recent",
  "latest",
  "modern",
  "2024",
  "2025",
  "2026",
  "2027",
]);

/**
 * Automatically distills overlong queries (>= 7 content words) into 1-2 complementary
 * 3-4 word core keyword phrasings covering both the leading and trailing technical
 * concepts. Returns [] for short/normal queries, URLs, or explicit paper IDs.
 */
export function distillLongQuery(
  raw: string,
  options: { minTokens?: number; maxVariants?: number } = {},
): string[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  if (/^https?:\/\//i.test(trimmed)) return [];
  if (/\b\d{4}\.\d{4,5}(?:v\d+)?\b/.test(trimmed) || /\b10\.\d{4,9}\/\S+/i.test(trimmed)) {
    return [];
  }

  const minTokens = options.minTokens ?? 7;
  const maxVariants = options.maxVariants ?? 2;

  const rawTokens = trimmed
    .replace(/[?!,;()[\]{}"'`]/g, " ")
    .split(/\s+/)
    .map((t) => t.replace(/^[:.]+|[:.]+$/g, ""))
    .filter(Boolean);

  const seen = new Set<string>();
  const content: string[] = [];
  for (const tok of rawTokens) {
    const lower = tok.toLowerCase();
    if (lower.length < 2 || STOPWORDS.has(lower) || LEXICAL_NOISE_WORDS.has(lower)) continue;
    if (seen.has(lower)) continue;
    seen.add(lower);
    content.push(tok);
  }

  if (content.length < minTokens) return [];

  const specific = content.filter((t) => !DISTILL_GENERIC_MODIFIERS.has(t.toLowerCase()));
  const pool = specific.length >= 4 ? specific : content;

  const variants: string[] = [];
  const seenKeys = new Set<string>([trimmed.toLowerCase()]);

  const pushVariant = (terms: string[]) => {
    const deduped: string[] = [];
    const localSeen = new Set<string>();
    for (const t of terms) {
      const k = t.toLowerCase();
      if (localSeen.has(k)) continue;
      localSeen.add(k);
      deduped.push(t);
    }
    if (deduped.length < 2) return;
    const candidate = deduped.join(" ");
    const key = candidate.toLowerCase();
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    variants.push(candidate);
  };

  // Variant 1: concise leading core (3-4 high-signal terms)
  pushVariant(pool.slice(0, Math.min(4, Math.ceil(pool.length / 2))));

  // Variant 2: complementary trailing core (terms from the second half that toLexicalQuery(q, 5) drops!)
  if (maxVariants >= 2 && pool.length >= 5) {
    const splitAt = Math.min(4, Math.floor(pool.length / 2));
    const trailing = pool.slice(splitAt);
    const secondHalf = trailing.slice(-4);
    if (secondHalf.length >= 2) {
      pushVariant(secondHalf);
    }
  }

  return variants.slice(0, maxVariants);
}

/**
 * Produces a broader fallback query (top 2-3 highest-signal terms)
 * when a strict lexical search returns too few results.
 */
export function relaxLexicalQuery(query: string): string | undefined {
  const lexical = toLexicalQuery(query, 6);
  const terms = lexical.split(/\s+/).filter(Boolean);
  if (terms.length <= 2) return undefined;

  const genericModifiers = new Set([
    "eval",
    "evals",
    "evaluation",
    "benchmark",
    "benchmarks",
    "survey",
    "paper",
    "papers",
    "code",
    "repo",
    "repos",
    "open",
    "source",
    "open-source",
    "tool",
    "tools",
    "system",
    "systems",
    "framework",
    "frameworks",
    "library",
    "libraries",
    "model",
    "models",
    "foundation",
    "dataset",
    "datasets",
    "app",
    "apps",
    "production",
    "gotchas",
    "trade-offs",
    "tradeoffs",
    "typescript",
    "javascript",
    "python",
    "rust",
    "golang",
    "local-first",
  ]);
  const core = terms.filter((t) => !genericModifiers.has(t.toLowerCase()));
  const selected = core.length >= 2 ? core.slice(0, 2) : core.length === 1 ? [core[0]!, ...terms.filter((t) => t !== core[0]).slice(0, 1)] : terms.slice(0, 2);
  const relaxed = selected.join(" ");
  return relaxed.toLowerCase() === lexical.toLowerCase() ? undefined : relaxed;
}

/**
 * Deduplicates and trims optional alternate query phrasings (max 3), removing
 * duplicates of the primary query.
 */
export function normalizeAltQueries(primary: string, rawAlts?: string[]): string[] {
  if (!rawAlts || rawAlts.length === 0) return [];
  const seen = new Set<string>([primary.trim().toLowerCase()]);
  const out: string[] = [];
  for (const raw of rawAlts) {
    const cleaned = raw.trim().replace(/\s+/g, " ");
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
    if (out.length >= 3) break;
  }
  return out;
}

const GENERIC_EXPANSION_TERMS = new Set([
  "artificial intelligence",
  "machine learning",
  "deep learning",
  "computer science",
  "natural language processing",
  "large language models",
  "large language model",
  "language models",
  "language model",
  "neural networks",
  "open source",
  "open-source",
  "hf-collection",
  "github",
  "arxiv",
  "huggingface",
  "research",
  "paper",
  "papers",
  "model",
  "models",
  "dataset",
  "datasets",
  "benchmark",
  "benchmarks",
  "evaluation",
  "blog",
  "web",
  "video",
  "python",
  "typescript",
  "javascript",
  "rust",
  "software",
  "systems",
  "engineering",
  "science",
  "math",
  "mathematics",
  "ai",
  "ml",
  "nlp",
  "llm",
  "llms",
  "agents",
  "agent",
  "survey",
  "review",
  "preprint",
  "arxiv paper",
  "reinforcement learning",
]);

/**
 * Pseudo-relevance feedback (Pass 2 buzzword extraction): inspects the top Round-1
 * hits (titles, tags, OpenAlex topics, HF ai_keywords) and returns 1-2 distinctive
 * multi-word phrases or domain terms that recur across hits (or come from strong
 * structured topic tags) and are NOT already present in the primary/alt queries.
 */
export function extractExpansionTerms(
  primaryQuery: string,
  candidates: Array<{
    title: string;
    tags: string[];
    source: string;
    relevance: number;
  }>,
  options: { altQueries?: string[]; maxTerms?: number } = {},
): string[] {
  const maxTerms = options.maxTerms ?? 2;
  const knownTokens = new Set<string>();
  for (const q of [primaryQuery, ...(options.altQueries ?? [])]) {
    for (const tok of tokenizeStemmed(q)) knownTokens.add(tok);
  }

  const phraseStats = new Map<
    string,
    { label: string; docCount: number; tagBoost: number; relevanceSum: number }
  >();

  const recordCandidate = (rawPhrase: string, weight: number, rel: number, seenInDoc: Set<string>) => {
    const cleaned = rawPhrase
      .replace(/^["'`([{]+|["'`)\]}]+$/g, "")
      .replace(/\s+/g, " ")
      .trim();
    if (cleaned.length < 4 || cleaned.length > 48) return;
    if (/^(?:https?:|arxiv:|doi:|github:|hf:|region:|license:|base_model:)/i.test(cleaned)) return;
    if (/^\d+(?:\.\d+)*$/.test(cleaned)) return;

    const lower = cleaned.toLowerCase();
    if (GENERIC_EXPANSION_TERMS.has(lower)) return;

    const words = lower
      .split(/[^a-z0-9-]+/)
      .filter((w) => w.length >= 2 && !STOPWORDS.has(w));
    if (words.length === 0 || words.length > 4) return;

    // Must introduce at least one genuinely new stem not already in the user's queries
    const stems = words.map(stemToken);
    const novelStems = stems.filter((s) => s.length >= 3 && !knownTokens.has(s));
    if (novelStems.length === 0) return;

    // Single-word expansions must be distinctive (acronym/hyphenated/longer technical term), not generic words
    if (words.length === 1) {
      const single = cleaned;
      const isDistinctiveSingle =
        /[A-Z]{2,}/.test(single) ||
        /[a-z][A-Z]/.test(single) ||
        /-/.test(single) ||
        single.length >= 9;
      if (!isDistinctiveSingle) return;
    }

    const key = stems.join(" ");
    if (seenInDoc.has(key)) return;
    seenInDoc.add(key);

    const existing = phraseStats.get(key);
    if (existing) {
      existing.docCount += 1;
      existing.tagBoost += weight;
      existing.relevanceSum += rel;
      // Prefer the cleaner capitalized display label if shorter/more canonical
      if (cleaned.length < existing.label.length) existing.label = cleaned;
    } else {
      phraseStats.set(key, {
        label: cleaned,
        docCount: 1,
        tagBoost: weight,
        relevanceSum: rel,
      });
    }
  };

  const top = candidates.slice(0, 8);
  for (const item of top) {
    if (item.relevance < 0.25) continue;
    const seenInDoc = new Set<string>();

    // 1. Structured tags / OpenAlex topics / HF ai_keywords (highest signal for real field jargon)
    const isConceptSource = item.source === "openalex" || item.source === "huggingface" || item.source === "semanticscholar";
    for (const tag of item.tags) {
      recordCandidate(tag, isConceptSource ? 1.5 : 1.0, item.relevance, seenInDoc);
    }

    // 2. Named method/framework prefixes before ":" in paper titles (e.g. "Pluralistic Alignment: ...")
    const colonIdx = item.title.indexOf(":");
    if (colonIdx >= 4 && colonIdx <= 40) {
      const prefix = item.title.slice(0, colonIdx).trim();
      if (!/^(?:show hn|ask hn|launch hn|dataset|space|collection)$/i.test(prefix)) {
        recordCandidate(prefix, 0.9, item.relevance, seenInDoc);
      }
    }

    // 3. Recurring title bigrams (2-word technical noun phrases)
    const titleWords = item.title
      .replace(/[^A-Za-z0-9\s-]/g, " ")
      .split(/\s+/)
      .filter((w) => w.length >= 3 && !STOPWORDS.has(w.toLowerCase()));
    for (let i = 0; i < titleWords.length - 1; i++) {
      const pair = `${titleWords[i]} ${titleWords[i + 1]}`;
      recordCandidate(pair, 0.6, item.relevance, seenInDoc);
    }
  }

  const ranked = [...phraseStats.values()]
    // Require either recurrence across >= 2 documents OR a strong multi-word structured concept tag from OpenAlex/HF
    .filter(
      (s) =>
        s.docCount >= 2 ||
        (s.tagBoost >= 1.5 && s.label.includes(" ") && s.relevanceSum >= 0.45),
    )
    .map((s) => ({
      label: s.label,
      score: s.docCount * 2.2 + s.tagBoost * 1.1 + s.relevanceSum,
    }))
    .sort((a, b) => b.score - a.score);

  const selected: string[] = [];
  const usedStems = new Set<string>();
  for (const item of ranked) {
    const stems = [...tokenizeStemmed(item.label)].filter((t) => !knownTokens.has(t));
    // Avoid picking two near-duplicate expansions sharing the same novel stems
    if (stems.length > 0 && stems.every((s) => usedStems.has(s))) continue;
    selected.push(item.label);
    for (const s of stems) usedStems.add(s);
    if (selected.length >= maxTerms) break;
  }

  return selected;
}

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
]);

/**
 * Distills a natural-language research query into tight technical keywords
 * suitable for strict lexical AND search engines (GitHub, arXiv, HN, Bluesky).
 * Preserves already-tight queries and explicit operators (e.g., `stars:>100`).
 */
export function toLexicalQuery(raw: string, maxTerms = 5): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";

  // Preserve explicit GitHub/arXiv operator queries as-is
  if (/\b(?:stars:|language:|topic:|cat:|ti:|au:|all:)/i.test(trimmed)) {
    return trimmed;
  }

  const tokens = trimmed
    .replace(/[?!,;()[\]{}"]/g, " ")
    .split(/\s+/)
    .map((t) => t.replace(/^[-:.]+|[-:.]+$/g, ""))
    .filter(Boolean);

  if (tokens.length <= 3) {
    return tokens.join(" ");
  }

  const seen = new Set<string>();
  const kept: string[] = [];
  for (const tok of tokens) {
    const lower = tok.toLowerCase();
    if (STOPWORDS.has(lower)) continue;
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

/**
 * Produces a broader fallback query (top 2-3 highest-signal terms)
 * when a strict lexical search returns too few results.
 */
export function relaxLexicalQuery(query: string): string | undefined {
  const lexical = toLexicalQuery(query, 6);
  const terms = lexical.split(/\s+/).filter(Boolean);
  if (terms.length <= 2) return undefined;

  // Prefer longer / more specific technical terms over generic modifiers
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
    "open",
    "source",
    "tool",
    "tools",
    "system",
    "systems",
    "framework",
    "library",
  ]);
  const core = terms.filter((t) => !genericModifiers.has(t.toLowerCase()));
  const selected = core.length >= 2 ? core.slice(0, 3) : terms.slice(0, 2);
  const relaxed = selected.join(" ");
  return relaxed.toLowerCase() === lexical.toLowerCase() ? undefined : relaxed;
}

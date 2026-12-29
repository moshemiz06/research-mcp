# Eval v2 — Evidence-Grounded Evaluation Harness

Eval v2 separates **retrieval quality**, **factual grounding**, and **practical usefulness** across four lean layers designed for fast solo-builder iteration. See [report-v22.md](report-v22.md) (Fast/Slow/Routing) and [report-wave1.md](report-wave1.md) (v2.0/v2.1) for recorded results.

## Layers

1. **Offline Deterministic Retrieval Suite** ([retrieval-fixtures.ts](retrieval-fixtures.ts) + [retrieval-eval.test.ts](../../tests/retrieval-eval.test.ts))
   - 12 recorded fixtures injected into fresh `ResearchEngine` instances with frozen time, stubbed `inspect()`, `includeSaved: false`, and live `fetch` blocked.
   - Measures Recall@5/10, MRR, multi-entity coverage, `maxSocialInTop5`, duplicate rate, forbidden fuzzy merges, outage fault isolation, recency cutoffs, and `brief` auto-inspection targets.
   - Run anytime (<1s): `pnpm test` or `npx vitest run tests/retrieval-eval.test.ts`.

2. **Canonical Artifact & Claim Verifier** ([verify.ts](verify.ts) + [verify-eval.test.ts](../../tests/verify-eval.test.ts))
   - Resolves cited URLs via official APIs (GitHub, batched arXiv with `arxiv.org/abs/<id>` HTML fallback for v1 first-publication date, Hugging Face with `gated` status, npm, crates.io with `max_stable_version`, YouTube oEmbed, Zenodo, web) with distinct statuses (`valid`, `wrong_identity`, `missing`, `blocked`, `timeout`, `unresolved`) and a local evidence cache (`evals/v2/.cache/evidence-cache.json`).
   - Extracts atomic claim spans from natural markdown (preserving units, dates, licenses, and citation mappings), separates **correctness** from **agent-demonstrated grounding**, and applies a narrowed **≤49/100 score cap** only on confirmed material fabrications, 404 citations, or misattribution (never on omitted citations or blocked/timed-out endpoints).

3. **10-Task Live Agent Suite & Reporting (v2.0)** ([tasks.json](tasks.json) + [run-eval.ts](run-eval.ts))
   - 5 buckets × 2 live-verified tasks (`A` Strict freshness Oct–Dec 2026, `B` Inspect & verify, `C` Multi-entity decisions, `D` Hard negatives with matched false/true premises, `E` Non-CS discovery), including 2 implicit-research prompts (`C1`, `E2`) and a 6-task smoke subset (`smokeTaskIds`).

4. **18-Task Fast / Slow / Routing Suite (v2.2)** ([tasks-v22.json](tasks-v22.json) + [probe-latency.ts](probe-latency.ts))
   - **Track 1 — Fast Reality Checks (`F1–F5`):** ≤75 words, ≤2 citations, live-verified Dec 2026 anchors. Primary metric: `% passing with toolLatencyMs ≤ 2.0s` plus continuous length penalty (`min(1, wordLimit / wordCount)`).
   - **Track 2 — Slow Landscape & Idea Sparring (`L1–L5`):** ≤350 words, ≤8 citations. Scores 4 hidden approach pillars (`0 / 0.5 / 1`), evidence breadth across 3 distinct roles (research, implementation, practitioner), concrete trade-offs, open gaps, and **`BeyondTop3`** (supported pillars whose verified citations came from the categorized landscape map outside the top-3 deep dives).
   - **Track 3 — Skill Routing Discipline (`R1–R8`):** Graded purely from observed `toolTrace` (first-action accuracy, call budget, no unrelated tool family, over/under-search, and 4×5 confusion matrix across `no_tool`, `pulse`, `brief`, `search_web`).
   - **Direct CLI Latency Probe:** Uncached interleaved `pulse` vs `brief` timing across 5 queries × 5 trials:
     ```bash
     npx tsx evals/v2/probe-latency.ts --repeats 5 --out out/latency-probe.json
     ```
   - **Verify & generate blind judge packet + human gut-check sheet:**
     ```bash
     npx tsx evals/v2/run-eval.ts verify runs.json --tasks evals/v2/tasks-v22.json --out-dir out/
     ```
   - **Score & generate paired Wins/Ties/Losses + routing confusion matrix + failure taxonomy report:**
     ```bash
     npx tsx evals/v2/run-eval.ts score out/verified-runs.json out/judge.json --tasks evals/v2/tasks-v22.json --key out/blind-key.json --out out/report.md
     ```

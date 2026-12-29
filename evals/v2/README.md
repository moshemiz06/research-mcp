# Eval v2 — Evidence-Grounded Evaluation Harness

Eval v2 separates **retrieval quality**, **factual grounding**, and **practical usefulness** across three lean layers designed for fast solo-builder iteration.

## Layers

1. **Offline Deterministic Retrieval Suite** ([retrieval-fixtures.ts](retrieval-fixtures.ts) + [retrieval-eval.test.ts](../../tests/retrieval-eval.test.ts))
   - 12 recorded fixtures injected into fresh `ResearchEngine` instances with frozen time, stubbed `inspect()`, `includeSaved: false`, and live `fetch` blocked.
   - Measures Recall@5/10, MRR, multi-entity coverage, `maxSocialInTop5`, duplicate rate, forbidden fuzzy merges, outage fault isolation, recency cutoffs, and `brief` auto-inspection targets.
   - Run anytime (<1s): `pnpm test` or `npx vitest run tests/retrieval-eval.test.ts`.

2. **Canonical Artifact & Claim Verifier** ([verify.ts](verify.ts) + [verify-eval.test.ts](../../tests/verify-eval.test.ts))
   - Resolves cited URLs via official APIs (GitHub, arXiv v1 first-publication date, Hugging Face, npm, crates.io, Zenodo, web) with distinct statuses (`valid`, `wrong_identity`, `missing`, `blocked`, `timeout`, `unresolved`) and a local evidence cache (`evals/v2/.cache/evidence-cache.json`).
   - Extracts atomic claim spans from natural markdown (preserving units, dates, licenses, and citation mappings), separates **correctness** from **agent-demonstrated grounding**, and applies a narrowed **≤49/100 score cap** only on confirmed material fabrications, 404 citations, or misattribution (never on omitted citations or blocked/timed-out endpoints).

3. **10-Task Live Agent Suite & Reporting** ([tasks.json](tasks.json) + [run-eval.ts](run-eval.ts))
   - 5 buckets × 2 live-verified tasks (`A` Strict freshness Oct–Dec 2026, `B` Inspect & verify, `C` Multi-entity decisions, `D` Hard negatives with matched false/true premises, `E` Non-CS discovery), including 2 implicit-research prompts (`C1`, `E2`) and a 6-task smoke subset (`smokeTaskIds`).
   - **Verify & generate blind judge packet + human gut-check sheet:**
     ```bash
     npx tsx evals/v2/run-eval.ts verify runs.json --out-dir out/
     ```
   - **Score & generate paired Wins/Ties/Losses + failure taxonomy report:**
     ```bash
     npx tsx evals/v2/run-eval.ts score out/verified-runs.json out/judge.json --key out/blind-key.json --out out/report.md
     ```

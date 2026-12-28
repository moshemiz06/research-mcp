# Research CLI Benchmark Report (Dec 2026)

This report evaluates whether giving an AI agent `research` actually improves answer quality, grounding, and freshness compared to **no tools** and **generic web search** — across **frontier**, **small/fast**, and **open-weights** models, on both the original 5 cross-domain prompts (`P1–P5`) and 3 unseen generalization prompts (`P6–P8`), plus a targeted `--with-x` (`x.com/i/grok` via Ardia) ablation.

Unless noted in the `--with-x` ablation section, every run uses **only the fast ~1–3s zero-key primary APIs** (GitHub, Hugging Face, arXiv, OpenReview, OpenAlex, Europe PMC, curated RSS blogs, LessWrong, Kaggle/Zenodo, StackExchange, Hacker News, Bluesky, npm & crates.io).

## Methodology

- **Original 5 prompts (`P1–P5`):**
  - **P1 (AI Research):** Comparing in-context skills/markdown instructions vs RL fine-tuning for agent orchestration — benchmarks, papers, repos, datasets.
  - **P2 (Fresh 2026 AI):** Benchmarks & open-source harnesses for agent harness self-improvement and MCP sub-agent delegation.
  - **P3 (Software Build-vs-Buy):** Local-first CRDT collaborative sync for a TypeScript/Rust app — libraries, trade-offs, production gotchas.
  - **P4 (Science / Bio):** Open-source single-cell RNA foundation models, papers, repos, public datasets, and evaluation protocols.
  - **P5 (Math / Formalization):** Automated theorem proving and Lean 4 formalization with LLMs — repos, benchmarks, datasets, papers.
- **Unseen generalization prompts (`P6–P8`, added only after shipping the retrieval fixes):**
  - **P6 (AI Systems):** Local open-weights LLM speculative decoding (EAGLE, Medusa, draft models) — repos, checkpoints, papers, benchmarks.
  - **P7 (Software / Multi-Entity Comparison):** Embedded SQLite forks & extensions for Rust + TypeScript desktop/edge apps (`libSQL`, `Turso`, `DuckDB`, vector/sync extensions).
  - **P8 (Physics / Quantum Computing):** Quantum error correction simulation (surface codes and qLDPC decoders) — repos, decoders, papers, datasets.
- **Objective live HTTP verification** ([evals/verify-urls.ts](verify-urls.ts)): Every cited URL in every answer was fetched live over HTTP to count verified links, true broken 404s (hallucinations), verified GitHub repos, verified papers, verified HF/Kaggle/Zenodo models & datasets, and fresh 2025–2026 arXiv/HF papers.
- **Independent blind judging:** Answers for each prompt were anonymized and independently shuffled per prompt, then scored (1–10 on Specificity, Recency, Actionability, and Overall) and ranked by an independent cross-provider judge (`gpt-6.3-astra`) with zero access to condition labels or the URL audit.

---

## Baseline Round 1: Frontier Model (Uncapped `research` vs. `search_web` vs. No Tools, `P1–P5`)

| Condition | Calls (5 prompts) | Blind Judge Avg (1–10) | Wins | Verified URLs | Broken 404s | Verified Repos | Verified Papers | Verified Datasets/Models | Fresh 2025–2026 Papers |
| --- | ---: | :---: | :---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **Frontier (No Tools)** | 0 | 8.4 | 0/5 | 60 | 0 | 52 | 0 | 5 | 0 |
| **Frontier (`search_web`)** | 15 (3/prompt) | 8.2 | 0/5 | 46 | 3 | 31 | 4 | 5 | 4 |
| **Frontier (`research` CLI)** | 49 (~10/prompt)* | **10.0** | **5/5** | **109** | **1** | **46** | **33** | **20** | **26** |

*\*Caveat:* Round 1 had no tool-call cap on `research`. All rounds below strictly cap `research` at **≤ 2 calls/prompt** (strictly fewer calls than `search_web`'s 3 calls/prompt).

---

## Baseline Round 2 (Before Retrieval Fixes): Real Small Models vs. Frontier Baselines (`P1–P5`)

| Model / Condition | Calls | P1 | P2 | P3 | P4 | P5 | **Blind Avg** | Verified URLs | **Broken 404s** | Verified Papers | Datasets/Models | Fresh 2025–2026 |
| --- | ---: | :---: | :---: | :---: | :---: | :---: | :---: | ---: | ---: | ---: | ---: | ---: |
| **Gemini Helium + `research`** | **10** (2/prompt) | 8 | **10** | 8 | 9 | **10** | **9.00 (#1)** | **94** | **0** | **35** | **10** | **26** |
| **Frontier Neon (No Tools)** | 0 | 9 | 7 | **9** | **10** | 9 | 8.80 | 60 | 0 | 0 | 5 | 0 |
| **Frontier Neon + `search_web`** | 15 (3/prompt) | **10** | 9 | 8 | 9 | 8 | 8.80 | 46 | **3** | 4 | 5 | 4 |
| **Gemini Helium (No Tools)** | 0 | 7 | 7 | 9 | 8 | 9 | 8.00 | 45 | 2 | 0 | 2 | 0 |
| **GPT-6 Luna (No Tools)** | 0 | 6 | 6 | 7 | 8 | 6 | 6.60 | 50 | 4 | 8 | 0 | 0 |
| **GPT-6 Luna + `research` (Before)** | **5** (1/prompt) | 5 | **8** | 4 | 5 | **8** | 6.00 | 28 | **0** | 11 | 5 | 9 |

### Retrieval Fixes Shipped After Baseline (`b842ade`)
Diagnosed from GPT-6 Luna's 1-call runs on P3/P4:
1. **Parallel relaxed flagship recall** in `src/sources/github.ts` and `src/sources/huggingface.ts` (for ≥ 4-term queries, runs a parallel 2–3 core-term high-star/high-download query alongside the exact query — additive, +0ms wall-clock latency, preserves niche recall for frontier models).
2. **Kind-diverse auto-inspection** inside `research brief` (`src/core/engine.ts`) so top-3 deep dives span both papers and repos/models/datasets when relevant.
3. **2–3 call sweet-spot guidance** in `skill/SKILL.md`.

---

## After Fixes: 6-Way Blind Eval Across Frontier, Small, and Open-Weights Models (`P1–P8`)

Every `research` runner was strictly budgeted to **≤ 2 commands/prompt** (15–16 calls across 8 prompts) vs. Frontier `search_web`'s **3 calls/prompt** (24 calls across 8 prompts). Added **DeepSeek V4.1 Flash** (`opencode/deepseek-v4.1-flash-free`) as a paired **No Tools vs. `research` CLI** open-weights benchmark.

### Combined 8-Prompt Scorecard (`P1–P8` = 5 Original + 3 Unseen)

| Rank | Model / Condition | Calls (8 prompts) | **P1–P5 Avg** | **P6–P8 Unseen** | **All P1–P8 Avg** | Avg Rank | Top-2 | Recency | Verified URLs* | **True Broken 404s*** | Verified Papers | Datasets/Models | Fresh 2025–2026 |
| :---: | --- | ---: | :---: | :---: | :---: | :---: | :---: | :---: | ---: | ---: | ---: | ---: | ---: |
| **#1** | **Frontier Neon + `research`** | **16** (2/prompt) | **8.80** | 7.33 *(9,4,9)* | **8.25** | **2.75 (#1)** | **4/8** | 9.63 | **132** | 1 | 41 | **27** | 27 |
| **#1** | **Gemini Helium + `research`** | **16** (2/prompt) | **8.80** | 7.33 *(8,5,9)* | **8.25** | 3.25 | 3/8 | **9.75** | **126** | **0** | **51** | 17 | **39** |
| **#3** | **Frontier Neon + `search_web`** | 24 (3/prompt) | **8.80** | 6.67 *(7,6,7)* | 8.00 | 3.25 | 2/8 | 8.63 | 76 | **5** | 7 | 5 | 6 |
| **#3** | **DeepSeek V4.1 Flash + `research`** *(open-weights)* | **15** (~2/prompt) | 8.40 | 7.33 *(6,8,8)* | **8.00** | 3.63 | 3/8 | 8.88 | **84** | **0** | **25** | **13** | **15** |
| **#5** | **DeepSeek V4.1 Flash (No Tools)** *(open-weights)* | 0 | 7.60 | **8.00** *(7,9,8)* | 7.75 | 4.00 | 2/8 | 6.88 | 85 | **8** | 0 | 0 | 0 |
| **#6** | **GPT-6 Luna + `research` (After)** | **16** (2/prompt) | 7.80 | 7.33 *(8,7,7)* | 7.63 | 4.13 | 2/8 | 7.63 | 59 | 1 | 11 | 4 | 8 |

*\*URL verification note:* Four `crates.io/crates/<name>` URLs cited on P7 (`sqlrite-engine`, `sqlrite-mcp`, `toolu-orm-sqlite-vec-register`, `lapis-lattice`) returned HTTP 404 on the Ember SPA HTML route to non-browser UAs, but all four returned **HTTP 200** from `https://crates.io/api/v1/crates/<name>` and are counted as verified (`evals/verify-urls.ts` was updated to verify `crates.io` via its official JSON API).

### Per-Prompt Blind Scores (`P1–P8`)

| Model / Condition | P1 (AI Orch) | P2 (2026 MCP/RSI) | P3 (CRDTs) | P4 (scRNA Bio) | P5 (Lean 4) | **P6 (SpecDec)** | **P7 (SQLite/Turso)** | **P8 (QEC)** |
| --- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **Frontier Neon + `research`** | 8 | 9 | **9** | 9 | 9 | **9 (#1)** | 4 | **9 (#1)** |
| **Gemini Helium + `research`** | 9 | **10 (#1)** | 8 | 8 | 9 | 8 | 5 | **9 (#2)** |
| **Frontier Neon + `search_web`** | **10 (#1)** | 8 | 8 | **10 (#1)** | 8 | 7 | 6 | 7 |
| **DeepSeek V4.1 Flash + `research`** | 7 | 8 | 8 | 9 | **10 (#1)** | 6 | 8 (#2) | 8 |
| **DeepSeek V4.1 Flash (No Tools)** | 7 | 7 | **9 (#1)** | 8 | 7 | 7 | **9 (#1)** | 8 |
| **GPT-6 Luna + `research` (After)** | 8 | 9 (#2) | 7 | 7 | 8 | 8 (#2) | 7 | 7 |

### Key Takeaways from the After Wave

1. **Zero frontier regression — Frontier + `research` finished #1 overall (8.25, #1 avg rank 2.75) using 33% fewer calls than `search_web` (16 vs. 24):**
   - Tied `search_web` on P1–P5 (8.80) while surfacing **7.5× more verified papers (30 vs. 4)**, **5.5× more 2025–2026 papers (22 vs. 4)**, and **3× fewer broken URLs (1 vs. 3)**.
   - Won **#1 outright** on unseen **P6 (Speculative Decoding, 9/10)** and unseen **P8 (Quantum Error Correction, 9/10)** against all 5 other candidates.
2. **Small fast model + `research` tied Frontier + `research` for #1 overall:**
   - **Gemini Helium + `research`** scored **8.25 overall**, **#1 Specificity (9.00)**, **#1 Recency (9.75)**, **0 true broken URLs across all 8 prompts**, and **39 fresh 2025–2026 papers** — beating Frontier + `search_web` (8.00) with 33% fewer calls.
3. **Massive Before → After lift on GPT-6 Luna (+1.80 on P1–P5):**
   - Jumped from **6.00 → 7.80** on P1–P5 (`P1: 5→8`, `P2: 8→9`, `P3 CRDTs: 4→7`, `P4 Bio: 5→7`, `P5: 8→8`) with **0 broken URLs on P1–P5**, and beat `Frontier + search_web` on unseen P6–P8 (**7.33 vs. 6.67**).
4. **Open-weights DeepSeek V4.1 Flash + `research` eliminated 100% of URL hallucinations and tied Frontier + `search_web` (8.00):**
   - Without tools, DeepSeek V4.1 Flash hallucinated **8 nonexistent GitHub repos (404)** (`GodelAgent`, `MCPEval`, `Geneformer`, `CellPLM`, `biolord`, `scib`, `sqlx-rs/sqlx`, `quantumlib/sinter`) and cited **0 verified papers, 0 datasets/models, and 0 fresh 2025–2026 papers**.
   - With `research` (15 calls), DeepSeek dropped to **0 broken URLs (84/88 verified)**, surged to **25 verified papers / 13 datasets & models / 15 fresh 2025–2026 papers**, gained **+0.80 on P1–P5 (7.60 → 8.40)** and **+2.00 on Recency (6.88 → 8.88)**, and won **#1 outright on P5 (10/10)**.
5. **Unseen P7 diagnosed the next high-leverage retrieval fix (multi-entity software comparisons + low-engagement Bluesky posts):**
   - On P7 (*"embedded SQLite forks or extensions (libSQL, Turso, DuckDB, vector/sync extensions)"*), searching a single 7-word string containing 4 distinct product names caused GitHub/crates to return niche repos stuffing all keywords (`sqlrite-engine`, `toolu-orm-sqlite-vec-register`) while 0-like Bluesky posts claimed 5 of the top 8 slots — missing `tursodatabase/libsql`, `duckdb/duckdb`, and `asg017/sqlite-vec`.
   - When `F_after` and `H_after` stayed strictly grounded in those peripheral results, they dropped to 4 and 5 on P7 (while averaging **9.00** and **8.50** across P6 + P8). Future improvement: dampen 0-engagement Bluesky posts relative to high-star repos/HN discussions in `software` domain, and advise splitting multi-product comparisons into per-entity or concise queries.

---

## `--with-x` Ablation (`x.com/i/grok` via Ardia, $0 Opt-In)

Tested `research search "<query>" --sources x` on fast-moving AI prompts (`P1` and `P2`) using Moshe's local signed-in Ardia browser (`ardia-grok` targeting `https://x.com/i/grok`, background tab, zero focus stealing):

| Prompt | Latency | Warnings | Extracted Links | Unique High-Signal Finds Missed by Keyword APIs Alone |
| --- | :---: | :---: | :---: | --- |
| **P1** (`agent orchestration skills vs RL fine-tuning`) | **66.2s** | 0 | 13 | **NVIDIA `Skill2Env`** (`github.com/NVlabs/Skill2Env`, `arxiv:2612.31936`, Harbor dataset) — compiles 3.4k public `SKILL.md` files into ~8k Dockerized RL environments (+9.0 pts on Terminal-Bench 2.1 in 150 RL steps); threads by `@omarsar0`, `@toankhontech` |
| **P2** (`AI agent harness self-improvement MCP delegation`) | **65.9s** | 0 | 12 | **`RSI-Galaxy`** (`arxiv:2612.41368`, `rsi-galaxy.github.io` — evolves 5 harness modules across 1,000+ MCP services, benchmarked on `DeepSeek-V4.1-Flash`), **`RSIBench`** (`github.com/agentexams/rsibench`, `arxiv:2612.41450`), **`RSIGym`** (`rsigym.org`), and **`@matt_ambrogi`'s self-improving MCP PR loop** |

**Takeaway:** Keeping fast primary APIs (~1–3s) as the unfiltered default and `--with-x` (~66s, $0 via Ardia) as an explicit opt-in for breaking/frontier AI queries is the exact right trade-off: primary APIs already beat generic web search across 8 prompts at 1–3s, while `--with-x` uniquely surfaces bleeding-edge Dec 2026 X announcements and builder threads.

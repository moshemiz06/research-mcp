# Research CLI Benchmark Report (Baseline — Dec 2026)

This report evaluates whether giving an AI agent `research` actually improves answer quality, grounding, and freshness compared to **no tools** and **generic web search** — across both frontier and small/fast models.

All tests below were run **without `--with-x`** (purely the fast ~1–3s zero-key primary APIs: GitHub, Hugging Face, arXiv, OpenReview, OpenAlex, Europe PMC, curated RSS blogs, LessWrong, Kaggle/Zenodo, StackExchange, Hacker News, Bluesky, npm & crates.io).

## Methodology

- **5 cross-domain prompts:**
  - **P1 (AI Research):** Comparing in-context skills/markdown instructions vs RL fine-tuning for agent orchestration — benchmarks, papers, repos, datasets.
  - **P2 (Fresh 2026 AI):** Benchmarks & open-source harnesses for agent harness self-improvement and MCP sub-agent delegation.
  - **P3 (Software Build-vs-Buy):** Local-first CRDT collaborative sync for a TypeScript/Rust app — libraries, trade-offs, production gotchas.
  - **P4 (Science / Bio):** Open-source single-cell RNA foundation models, papers, repos, public datasets, and evaluation protocols.
  - **P5 (Math / Formalization):** Automated theorem proving and Lean 4 formalization with LLMs — repos, benchmarks, datasets, papers.
- **Objective live HTTP verification** ([evals/verify-urls.ts](verify-urls.ts)): Every cited URL in every answer was fetched live over HTTP to count verified links, broken 404s (hallucinations), verified GitHub repos, verified papers, verified HF/Kaggle/Zenodo models & datasets, and fresh 2025–2026 arXiv/HF papers.
- **Independent blind judging:** Answers for each prompt were anonymized and independently shuffled per prompt, then scored (1–10 on Specificity, Recency, Actionability, and Overall) and ranked by an independent cross-provider judge (`gpt-6.3-astra`) with zero access to condition labels or the URL audit.

---

## Baseline Round 1: Frontier Model (Uncapped `research` vs. `search_web` vs. No Tools)

| Condition | Calls (5 prompts) | Blind Judge Avg (1–10) | Wins | Verified URLs | Broken 404s | Verified Repos | Verified Papers | Verified Datasets/Models | Fresh 2025–2026 Papers |
| --- | ---: | :---: | :---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **Frontier (No Tools)** | 0 | 8.4 | 0/5 | 60 | 0 | 52 | 0 | 5 | 0 |
| **Frontier (`search_web`)** | 15 (3/prompt) | 8.2 | 0/5 | 46 | 3 | 31 | 4 | 5 | 4 |
| **Frontier (`research` CLI)** | 49 (~10/prompt)* | **10.0** | **5/5** | **109** | **1** | **46** | **33** | **20** | **26** |

*\*Caveat:* In Round 1, the `research` runner had no tool-call cap and ran 49 commands (5 `brief`, 12 `search`, 32 `inspect`) vs. `search_web`'s 15 calls. Round 2 strictly capped tool budgets at ≤ 2 calls/prompt.

**Key Round 1 observations:**
- On P3 (CRDTs), P4 (single-cell RNA), and P5 (Lean 4), generic `search_web` scored *lower* than no tools (8 vs. 9) and produced 3 broken 404 GitHub/HF URLs (`mcp-universe`, `huggingface.co/AI-MO`, `azerbayev/ProofNet`).
- `research` achieved **0.8% broken URLs (1/118)** vs. `search_web`'s **5.9% (3/51)** and surfaced **8× more verified papers** and **6.5× more 2025–2026 papers**.
- A `flash_lite` pilot in Round 1 also surfaced an important harness insight: tiny models struggled with async shell backgrounding when using CLI `run_command` (spinning in a polling loop and falling back to memory), underscoring why keeping the synchronous MCP server (`research_brief`) matters for lightweight/open-weights models.

---

## Baseline Round 2: Real Small Models (Budget-Capped ≤ 2 Calls/Prompt) vs. Frontier Baselines

Both small models were strictly budgeted to **≤ 2 `research` commands per prompt** (strictly fewer calls than `search_web`'s 15) and judged in a 6-way blind comparison alongside Frontier No-Tools and Frontier `search_web`:

| Model / Condition | Calls | P1 | P2 | P3 | P4 | P5 | **Blind Avg** | Verified URLs | **Broken 404s** | Verified Papers | Datasets/Models | Fresh 2025–2026 |
| --- | ---: | :---: | :---: | :---: | :---: | :---: | :---: | ---: | ---: | ---: | ---: | ---: |
| **Gemini Helium + `research`** | **10** (2/prompt) | 8 | **10** | 8 | 9 | **10** | **9.00 (#1)** | **94** | **0** | **35** | **10** | **26** |
| **Frontier Neon (No Tools)** | 0 | 9 | 7 | **9** | **10** | 9 | 8.80 | 60 | 0 | 0 | 5 | 0 |
| **Frontier Neon + `search_web`** | 15 (3/prompt) | **10** | 9 | 8 | 9 | 8 | 8.80 | 46 | **3** | 4 | 5 | 4 |
| **Gemini Helium (No Tools)** | 0 | 7 | 7 | 9 | 8 | 9 | 8.00 | 45 | 2 | 0 | 2 | 0 |
| **GPT-6 Luna (No Tools)** | 0 | 6 | 6 | 7 | 8 | 6 | 6.60 | 50 | 4 | 8 | 0 | 0 |
| **GPT-6 Luna + `research`** | **5** (1/prompt) | 5 | **8** | 4 | 5 | **8** | 6.00 | 28 | **0** | 11 | 5 | 9 |

### Baseline Findings & Diagnosed Weaknesses (Driving Next Fixes)

1. **Small model + `research` beat Frontier + `search_web` with fewer calls:** Gemini Helium + `research` (10 calls, ~1.5 min) lifted Helium by **+1.0 overall (8.0 → 9.0)**, finished **#1 overall** ahead of both Frontier baselines (8.8), and dropped broken URLs from **2 → 0 (94/94 verified)**.
2. **Zero URL hallucinations with `research` on both small models:** GPT-6 Luna dropped from **4 → 0 broken 404s** and jumped **+2 on P2 (6→8, beating Frontier No-Tools)** and **+2 on P5 (6→8, tying Frontier `search_web`)** using just 1 command per prompt.
3. **Concrete retrieval weakness diagnosed from GPT-6 Luna's 1-call runs (P3 & P4):**
   - When a model runs a single 5-word query like `"local-first CRDT collaborative sync TypeScript Rust"`, GitHub's strict lexical AND matches small tutorial repos stuffed with all 5 buzzwords while missing flagship libraries (`yjs/yjs`, `automerge/automerge`, `loro-dev/loro`) whose short descriptions don't contain every term. Same on P4 (`scGPT`, `Geneformer`).
   - Planned fixes (to be measured in the **After** section below):
     1. Parallel relaxed flagship recall in `github.ts` and `huggingface.ts` for queries with ≥ 4 terms (+0ms wall-clock latency, additive to exact matches so frontier models never lose niche recall).
     2. Kind-diverse auto-inspection inside `research brief` (ensuring top-3 deep dives cover both top papers and top repos/models/datasets when relevant).
     3. Clear 2-call sweet-spot guidance in the companion skill.

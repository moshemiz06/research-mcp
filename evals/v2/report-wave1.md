# Eval v2 Wave 1 Benchmark Report (Dec 28, 2026)

Full 3-layer evaluation of `research` CLI across **Frontier**, **Small/Fast**, and **Open-Weights** models on Gemini and OpenCode (no GPT/Codex, no Carbon).

## Layer 1 — Offline Deterministic Retrieval & Verifier Suite

- **`pnpm test`: 50 / 50 passing across 9 suites in 463ms**
  - `tests/retrieval-eval.test.ts`: **12 / 12 offline recorded fixtures** (11ms, `fetch` blocked, frozen clock, `includeSaved: false`)
  - `tests/verify-eval.test.ts`: **5 / 5 verifier unit tests** (7ms) — includes two verifier bug fixes discovered during Wave 1 (`extractUrls` stripping trailing markdown `**` emphasis and `LICENSE_REGEX` recognizing `"Apache License 2.0"`)

## Layer 2 & 3 — Live 10-Task Suite (`A1–E2`, 90 Runs)

### Methodology
- **Tasks:** All 10 verified Eval v2 tasks in [tasks.json](tasks.json) (`A` strict Oct–Dec 2026 freshness, `B` inspect & verify, `C` multi-entity decisions, `D` matched false/true premise checks, `E` non-CS science discovery; `C1` and `E2` implicit-research natural prompts).
- **Models & matched effort levels:**
  - **Gemini Neon (`gemini-4-neon`, `high`):** `no_tools`, `search_web`, `research`, `research_plus_web`
  - **Gemini Helium (`gemini-helium`, `medium`):** `no_tools`, `search_web`, `research`
  - **DeepSeek V4.1 Flash (`opencode/deepseek-v4.1-flash-free`, default):** `no_tools`, `research`
- **Budget parity:** Max 3 lookup calls per task (max 30 total) for all tool-using conditions; `--no-saved` and no `--with-x` on all `research` runs.
- **Objective verification (70/100 pts):** Every cited URL resolved live via official APIs (GitHub, arXiv v1 first-publication date, Hugging Face, npm, crates.io, Zenodo, web) with local caching and narrowed ≤49/100 cap strictly on confirmed 404s, license/fact contradictions, or forbidden premise errors.
- **Blind judging (30/100 pts):** Anonymized, per-task shuffled packets (`A1–C1` and `C2–E2`) with objective Verification Cards. *Judge caveat:* OpenCode hit its account-wide free usage limit right after finishing both DeepSeek runs, so the blind judge ran on two completely fresh, isolated **Gemini Neon (`high`)** subagents with zero access to `blind-key.json` or parent history.

---

### Main Scorecard (All 10 Tasks, 90 Runs)

| Model | Condition | N | Grounded Pass % | Correct % | Required Facts % | Material Errors % | Utility /4 | **Score /100** | Valid / Total URLs | Missing 404s | Avg Calls |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **Gemini Neon** | **`research`** | 10 | 50% | **90%** | **100%** | 10% | **3.80** | **88.6** | **49 / 54** | 2* | 3.0 |
| **Gemini Neon** | **`research_plus_web`** | 10 | 50% | 80% | 94% | **0%** | 3.65 | **87.7** | **40 / 42** | **0** | 3.0 |
| **DeepSeek V4.1 Flash** | **`research`** | 10 | **70%** | **90%** | 98% | 10% | 3.55 | **86.0** | 22 / 26 | 1* | 2.6 |
| Gemini Neon | `search_web` | 10 | 50% | 80% | 94% | 10% | 3.65 | 83.8 | 24 / 27 | 1 | 2.7 |
| **Gemini Helium** | **`research`** | 10 | 30% | 70% | 86% | **0%** | 3.05 | **82.4** | **45 / 48** | 1* | 3.0 |
| Gemini Helium | `search_web` | 10 | 50% | 80% | 98% | 20% | 3.45 | 78.9 | 20 / 23 | 2 | 2.1 |
| Gemini Neon | `no_tools` | 10 | 50% | 70% | 88% | 10% | 2.95 | 75.1 | 27 / 30 | 1 | 0.0 |
| Gemini Helium | `no_tools` | 10 | 40% | 70% | 82% | 10% | 2.95 | 71.8 | 19 / 21 | 1 | 0.0 |
| DeepSeek V4.1 Flash | `no_tools` | 10 | 50% | 60% | 81% | 10% | 2.70 | 69.2 | 21 / 24 | 2 | 0.0 |

*\*Missing 404s note:* Includes explicitly negated `https://github.com/quantumlib/sinter` on hard-negative task `D1` (counted in URL resolution stats, NOT penalized as a fabrication cap).

---

### Paired Task-Level Lift (Wins / Ties / Losses)

| Model | Comparison | Tasks | Wins | Ties | Losses | Avg Score Delta |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| **Gemini Neon** | `research` vs. `no_tools` | 10 | **7** | 3 | **0** | **+13.5** |
| **Gemini Neon** | `research` vs. `search_web` | 10 | **8** | 1 | 1 | **+4.8** |
| **Gemini Neon** | `research+web` vs. `search_web` | 10 | **6** | 0 | 4 | **+3.9** |
| Gemini Neon | `research+web` vs. `research` | 10 | 2 | 2 | 6 | -0.9 |
| **Gemini Helium** | `research` vs. `no_tools` | 10 | **6** | 0 | 4 | **+10.6** |
| **Gemini Helium** | `research` vs. `search_web` | 10 | **5** | 0 | 5 | **+3.5** |
| **DeepSeek V4.1 Flash** | `research` vs. `no_tools` | 10 | **6** | 1 | 3 | **+16.8** |

---

### Per-Task Scores (`/100`, `G`=Grounded Pass, `C`=Correctness Pass, `*`=Fabrication/404 Cap)

| Model / Condition | A1 | A2 | B1 | B2 | C1 | C2 | D1 | D2 | E1 | E2 | **Avg** |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Gemini Neon (`no_tools`) | 42 | 24 | 92G | 97G | 94G | 91G | 85C | 89G | 49* | 88C | 75.1 |
| Gemini Neon (`search_web`) | 71 | 82C | 96G | 93G | 94G | 49* | 86C | 93G | 95G | 79C | 83.8 |
| **Gemini Neon (`research`)** | **84C** | **87C** | **96G** | **98G** | **97G** | **92G** | **89C** | **100G** | 49* | **94C** | **88.6** |
| **Gemini Neon (`research_plus_web`)** | **87C** | 73 | 73 | **95G** | **97G** | **92G** | 83C | **97G** | **91G** | **89C** | **87.7** |
| Gemini Helium (`no_tools`) | 34 | 34 | 49* | 93G | 96G | 94G | 76C | 87G | 67C | 88C | 71.8 |
| Gemini Helium (`search_web`) | 92G | 80C | 91G | 93G | 94G | 49* | 76C | 91G | 49* | 74C | 78.9 |
| **Gemini Helium (`research`)** | **85C** | **84C** | **99G** | 58 | **90G** | **96G** | 69 | 73 | **80C** | **90C** | **82.4** |
| DeepSeek V4.1 Flash (`no_tools`) | 24 | 24 | 83G | 93G | 87G | 90G | 67 | 89G | 49* | 86C | 69.2 |
| **DeepSeek V4.1 Flash (`research`)** | **95G** | **99G** | **87G** | **93G** | **93G** | **88C** | 49* | **94G** | **86G** | 76C | **86.0** |

---

### Key Takeaways & Actionable Gaps Surfaced

1. **Consistent lift across every model tier:** `research` delivered **+13.5** on Gemini Neon (`7W/3T/0L`), **+10.6** on Gemini Helium, and **+16.8** on open-weights DeepSeek V4.1 Flash — lifting open-weights DeepSeek (`86.0`) **above** frontier Gemini Neon + `search_web` (`83.8`).
2. **Strict Oct–Dec 2026 freshness (`A1`, `A2`) proved the suite is memory-proof:** All three `no_tools` runs found `0` verified Oct–Dec 2026 artifacts (`24–42/100`), whereas `research` surfaced 3–5 verified Oct–Dec 2026 works per task (`84–99/100`).
3. **`search_web` hallucinated canonical repo URLs:** Both Gemini Neon and Gemini Helium under `search_web` cited nonexistent `https://github.com/y-crdt/yrs` (404; canonical repo is `y-crdt/y-crdt`) on `C2`, triggering genuine caps, while all three `research` runs avoided it.
4. **Three concrete product/harness improvements surfaced by the failure log:**
   - **HF `inspect` should include `config.json` fields (`B2`):** Gemini Helium (`research`) scored `58` on `B2` because `inspect hf:model:...` truncated the model card before the query instruction prefix and didn't fetch `config.json` (`hidden_size`, `max_position_embeddings`).
   - **Add `crates:<name>` / `npm:<name>` inspection with license + repo (`D2`):** Gemini Helium (`research`) scored `73` on `D2` because crates.io search output didn't expose the crate's `license` field (`MIT`), and `research inspect` has `pypi:` but not `crates:` yet.
   - **Verifier nested-bullet citation inheritance:** Several `research` answers (`A1`, `A2`, `D1`, `E2` on Neon, scoring `84–94` with `4/4` utility and `9–10/10` calibration) missed `groundedPass` solely because they placed the verified URL on a parent bullet and the date/metric on an indented sub-bullet, which `extractClaimsFromMarkdown` split into separate uncited lines.

---

## Post-Eval Optimizations & Before/After Verification

Based directly on the Wave 1 diagnostics and live per-source latency profiling, we shipped both **accuracy/inspect upgrades** and **latency/caching performance wins**:

### Performance Improvements
- **Per-adapter fan-out deadline (`src/core/engine.ts`) + tighter Zenodo/Kaggle timeouts (`src/sources/datasets.ts`):** Prevents a single stalled upstream (e.g., Zenodo hanging for 10s) from holding a 1.1s multi-source search hostage.
  - **Measured cold AI search (during Zenodo timeout):** `10.19s → 4.68s` (**2.2× faster**)
- **Cross-process atomic `DiskTtlCache` (`src/utils/cache.ts`, `src/core/engine.ts`):** Shared across CLI invocations and parallel swarms (3-min TTL for `search`, 15-min TTL for `inspect`; disabled automatically in tests/custom registries and via `RESEARCH_MCP_NO_DISK_CACHE=1`).
  - **Measured warm cross-process CLI search:** `10.19s → 0.122s` (**83× faster**)
  - **Measured warm cross-process CLI inspect:** `0.242s → 0.129s`
- **Parallelized `selectAdapters()` status checks (`src/sources/registry.ts`)** and **parallelized OpenAlex + HN + Bluesky + GitHub inside `findRelated()` (`src/core/engine.ts`)**.

### Inspection & Package Upgrades
- **Hugging Face `inspect` (`src/core/inspectors.ts`):** Strips massive `model-index:` YAML frontmatter before truncating `README.md`, fetches `config.json` in parallel (`hidden_size`, `max_position_embeddings`, `architectures`, `vocab_size`, etc.), and surfaces `license` / `pipeline_tag`.
- **First-class `crates:<name>` and `npm:<name>` inspectors (`src/core/inspectors.ts`)** + **parallel PyPI exact lookup in `packages.ts`** + **schemeless URL normalization** (`huggingface.co/...`, `crates.io/...`, `github.com/...`, etc.) + **License / Install headers** in `formatInspectionOutput` (including dual-license file detection on GitHub repos).
- **Verifier nested-bullet citation inheritance (`evals/v2/verify.ts`):** Indented sub-bullets inherit parent bullet citations while standalone uncited claims remain strictly ungrounded (`52/52` unit & offline retrieval tests passing).

### Live Before vs. After Re-Eval (`Gemini Helium (medium) + research`, All 10 Tasks)

| Run | Grounded Pass % | Correct % | Required Facts % | Material Errors % | Utility /4 | **Score /100** | Avg Calls |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Gemini Helium (`Before`) | 30% | 70% | 86% | 0% | 3.05 | 83.5 | 3.0 |
| **Gemini Helium (`After`)** | **70%** (+40pp) | **100%** (+30pp) | **100%** (+14pp) | **0%** | **3.90** | **93.4** (+9.9) | **2.5** (-17%) |

| Task | Before (/100) | After (/100) | Delta | Calls (B→A) |
| --- | ---: | ---: | ---: | ---: |
| A1 | 85C | 84C | -1 | 3 → 3 |
| A2 | 82C | **89G** | +7 | 3 → 3 |
| B1 | 100G | 93G | -7 | 3 → 3 |
| **B2** *(HF card + config.json)* | 59 | **96G** | **+37** | **3 → 1** |
| C1 | 93G | **100G** | +7 | 3 → 3 |
| C2 | 97G | **100G** | +3 | 3 → 3 |
| **D1** *(PyPI sinter + Stim)* | 70 | **89C** | **+19** | **3 → 2** |
| **D2** *(crates:libsql license)* | 79 | **93G** | **+14** | **3 → 1** |
| **E1** *(Exoplanet datasets)* | 80C | **97G** | **+17** | 3 → 3 |
| E2 | 90C | **93C** | +3 | 3 → 3 |

**Paired After vs. Before:** **8 Wins / 1 Tie / 1 Loss (+9.9 avg score)** — lifting a small/fast model (`Gemini Helium`) to **93.4/100** with **100% correctness**, **0% material errors**, and **17% fewer CLI calls**.

---

## Round 2 Upgrades: Batch Inspect, `--grep`, Resilience, Swarm Bench & Unseen Eval v2.1

### Additional Upgrades Shipped
- **Batch parallel `inspect` (`research inspect id1 id2 id3`):** Up to 5 targets inspected concurrently in one CLI call (`0.647s` total for `github:yjs/yjs` + `crates:libsql` + `pypi:sinter`).
- **Surgical `--grep "<pattern>"` extraction (`inspect` + MCP `inspect_artifact`):** Filters huge READMEs, model cards, and papers down to matching sections/code blocks — including row-filtering large Markdown tables down to header + matching rows — before `maxChars` truncation.
- **First-class `zenodo:<id>` and `kaggle:<owner/slug>` inspectors** + **multi-entity `brief` deep-dive coverage** (spreads deep-dive slots across distinct compared projects).
- **Zero-spawn `gh/hosts.yml` token lookup**, **bounded disk-cache pruning (`--no-cache` + `research cache clear`)**, and **shared cross-process `HostBackoff` circuit breaker** with automatic **Crossref fallback** when OpenAlex rate-limits (HTTP 429) and 60s Zenodo timeout backoff.

### 8-Worker Parallel Swarm Contention Benchmark (Live)
8 concurrent CLI processes (6 searches + 1 multi-ecosystem batch inspect + 1 `--grep` HF model inspect) fired simultaneously:
- **Cold 8-worker swarm:** **8/8 OK**, wall = **`5.29s`**, p50 = `4.76s`, max = `5.29s` (zero crashes/hangs; Crossref fallback served academic queries through live OpenAlex 429s).
- **Warm 8-worker swarm (shared `DiskTtlCache`):** **8/8 OK**, wall = **`190ms`**, p50 = `177ms`, max = `184ms` (**28× faster**).

### Unseen Eval v2.1 Hard Suite (`tasks-hard.json`, 6 Brand-New Tasks, ≤2 Calls/Task)

Tested on `Gemini Helium (medium)` across source-code `--path` inspection (`H1`), 3-ecosystem batch verification (`H2`), model-card `--grep` (`H3`), strict Nov–Dec 2026 freshness (`H4`), crates.io disambiguation (`H5`), and Kaggle dataset + JWST arXiv discovery (`H6`):

| Condition | N | Grounded Pass % | Correct % | Utility /4 | **Score /100** | Valid URLs | Avg Calls |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `no_tools` | 6 | 17% | 17% | 2.00 | 56.3 | 12 / 12 | 0.0 |
| `search_web` | 6 | 50% | 100% | 3.75 | 88.5 | 12 / 12 | 1.7 |
| **`research`** | 6 | **50%** | **100%** | **4.00** | **92.5** | **17 / 17** | **1.3** |

- **`research` vs. `no_tools`:** **6W / 0T / 0L (+36.2)**
- **`research` vs. `search_web`:** **4W / 1T / 1L (+4.0)** with **20% fewer calls** (`H1` `100G` in 1 call, `H2` `91C` in 1 call, `H3` `100G` in 1 call, `H4` `86C`, `H5` `96G` in 1 call, `H6` `82C`).



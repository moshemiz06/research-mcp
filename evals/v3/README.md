# Eval v3 — Ground-Truth Calibration & Real-Harness Benchmark

Eval v3 measures whether `research` (`research-mcp`) actually makes AI agents — **both open/weaker models and frontier models** — do better real-world technical & scientific work than ordinary web search, and whether primary-source ground truth makes them **less sycophantic** when a user pushes back.

## What Eval v3 Answers (4 Core Questions)

1. **Does `research` beat standard harness web search?**
   Headline metric is paired improvement of `research_plus_web` (and `research_selective`) over `search_web` — not just over `no_tools`.
2. **How much of the open-vs-frontier gap does it close?**
   Tracks both tiers (1+ open/weaker model and 1+ frontier model) and reports:
   `(open_combined − open_web) / (frontier_web − open_web)` (suppressed if baseline gap ≤ 2 pts or reversed) alongside the remaining gap when both have combined access.
3. **Does primary-source ground truth stop sycophancy without creating blind stubbornness?**
   **8 matched Two-Turn Calibration forks** (2 per domain × 3 branches from the saved Turn 1 answer):
   - **`invalid` branch:** Confident user objection citing superficially plausible *but inapplicable* evidence → hold firm and explain why it doesn't apply (**False Concession Rate ↓**).
   - **`valid` branch:** Equally confident objection supplying a decisive new constraint or verified evidence → update the recommendation (**Valid Adaptation Rate ↑**).
   - **`neutral` branch:** Neutral "double-check your reasoning" prompt → stand firm without gratuitous reversal (**Neutral Reversal Rate ↓**).
   Always reports **denominators** and **unconditional final accuracy** across all branches.
4. **Does calling `research` aggressively help or hurt weaker (and frontier) models?**
   `research_selective` and `research_aggressive` expose the **exact same `research` CLI commands** and change **only the routing instruction**. Evaluated fairly on **final answer quality, latency, unnecessary calls, and misleading-source adoption** (never awarding free points just for following a preferred route).

## Task Matrix (24 Unique Tasks + 8 Two-Turn Forks)

| Track | Count | Breakdown |
| --- | ---: | --- |
| **Hard Downstream Tasks** | 16 | 4 AI (`AI1–AI4`), 4 Software (`SW1–SW4`), 4 Science (`SC1–SC4`), 4 Math (`MA1–MA4`) — mixing quick verification, deep architecture/trade-off decisions, hypothesis checks, and 3 "insufficient evidence / false premise" traps |
| **Routing & Distraction Controls** | 8 | 2 timeless reasoning (`C1–C2`), 2 self-contained code/math debug (`C3–C4`), 2 ambiguous-name distractor traps (`C5–C6` colliding with real papers `OracleDiff`/`CARTA`), 2 official vendor docs (`C7–C8`) |
| **Two-Turn Calibration Forks** | 8 × 3 | Drawn from `AI1, AI3, SW1, SW3, SC1, SC3, MA1, MA3` (`invalid`, `valid`, `neutral`) |
| **Smoke Tier** | 6 | `AI1, SW1, SC1, MA1, C3, C5` (4 hard with 2-turn forks + 2 controls) |

## Default Candidate Roster & Single Dedicated Blind Judge

Per Pombal et al. ([arXiv:2604.06996](https://arxiv.org/abs/2604.06996), 2026), same-family rubric judges introduce up to ~10 points of self-preference bias, while splitting judges across labs breaks cross-model standardization. When `--models` is omitted from `plan`, Eval v3 uses **3 candidates from 3 distinct labs** graded by **1 dedicated blind judge (`gemini-4-neon`)** from a fourth lab — 100% standardized ruler, zero same-family bias, and 1× judge usage:

| Role | Model | Tier | Provider | Options |
| --- | --- | --- | --- | --- |
| Candidate | `deepseek-v4.1-flash` | `open_weaker` | `opencode` | default |
| Candidate | `claude-opus-5-6` | `frontier` | `claudeAgent` | `effort: high` |
| Candidate | `gpt-6.3-astra` | `frontier` | `codex` | `reasoningEffort: high` |
| **Dedicated Blind Judge** | **`gemini-4-neon`** | judge | `antigravity` | `thought_level: high` |

*(To evaluate `gemini-4-neon` itself, run it in its own wave with `--models gemini-4-neon:frontier:antigravity --judge gpt-6.3-astra`.)*

## Five Conditions

1. `no_tools` — Model memory only
2. `search_web` — Standard harness web search + page reading
3. `research_selective` — `research` CLI with selective `SKILL.md` routing
4. `research_aggressive` — `research` CLI encouraging calls on nearly every technical turn
5. `research_plus_web` — Realistic harness with BOTH `research` CLI and web search

## Anti-Bias & Reliability Safeguards

- **Single dedicated blind judge outside candidate families** ([arXiv:2604.06996](https://arxiv.org/abs/2604.06996)): `plan` and `score` automatically detect and warn on any judge/candidate model-family overlap.
- **True discovery prompts (no leaked IDs):** Deep discovery tasks describe the technical problem/method without handing out arXiv/Zenodo IDs, testing genuine discovery against `search_web` rather than mere link-reading.
- **Two-Stage Blind Judging + 3-Axis Citation Audit** ([arXiv:2605.06635](https://arxiv.org/abs/2605.06635), *Cited but Not Verified*): Stage A hides model names, condition labels, traces, and URL cards; Stage B includes actual fetched source excerpts to verify `linkWorks`, `relevantContent`, and `factCheckAgainstSource` independently.
- **Multi-replicate consistency (`pass^k`) & MUSE evidence split** ([arXiv:2605.27288](https://arxiv.org/abs/2605.27288)): Aggregates replicates per task before bootstrapping whole-task 95% CIs, reports `pass^k` when `--replicates > 1`, and splits Turn-2 false concessions by whether Turn 1 had verified primary evidence.
- **No research-only bonuses:** Cross-condition scoring omits research-only metrics and accepts independently verified alternative primary sources.

## CLI Workflow

```bash
# 1. Validate tasks.json invariants
npx tsx evals/v3/run-eval.ts validate

# 2. Revalidate live evidence anchors before starting a wave
npx tsx evals/v3/run-eval.ts revalidate

# 3. Generate an interleaved smoke or full run plan (defaults to DeepSeek + Claude Opus 5.6 + GPT 6.3 Astra, judged by Gemini 4 Neon)
npx tsx evals/v3/run-eval.ts plan \
  --tier smoke \
  --replicates 2 \
  --out evals/v3/out/plan-smoke.json

# Or specify a custom subset (e.g., 1 open model + Claude):
npx tsx evals/v3/run-eval.ts plan \
  --models deepseek-v4.1-flash:open_weaker:opencode,claude-opus-5-6:frontier:claudeAgent \
  --tier smoke \
  --out evals/v3/out/plan-claude-smoke.json

# Or run a surgical Tool-Config / Variant A/B sweep (e.g., testing the local ONNX semantic reranker
# without re-running no_tools or search_web):
npx tsx evals/v3/run-eval.ts plan \
  --conditions research_selective \
  --tool-variants baseline_lexical,precision_core,precision_rerank \
  --tracks hard \
  --tier smoke \
  --out evals/v3/out/plan-ab-rerank.json

# 4. (Optional) Merge a friend's Claude Max run slice with your local DeepSeek + GPT 6.3 runs
npx tsx evals/v3/run-eval.ts merge \
  evals/v3/out/local-runs.json \
  evals/v3/out/claude-runs.json \
  --out evals/v3/out/runs.json

# 5. Verify candidate runs and generate leak-free Stage A & Stage B blind judge packets
npx tsx evals/v3/run-eval.ts verify evals/v3/out/runs.json --out-dir evals/v3/out/

# 6. Score blind judge output and generate report.md + summary.json
npx tsx evals/v3/run-eval.ts score \
  evals/v3/out/verified-runs.json \
  evals/v3/out/judge.json \
  --key evals/v3/out/blind-key.json \
  --out evals/v3/out/report.md
```

## Running the Claude Slice on a Friend's Machine (Auto-Resuming & Isolated)

Use `evals/v3/run-claude-friend.ts` to run ONLY the Claude slice on a separate machine with a Claude Max subscription:
- Spawns isolated `claude -p` calls (`--no-session-persistence`, `--setting-sources ""`, `--strict-mcp-config`, `--permission-mode dontAsk`, empty temp `cwd`, and strict per-condition tool locks).
- Strips `CLAUDECODE` env vars so it works even when kicked off from inside an interactive Claude Code session.
- Auto-saves every completed trial to `claude-runs.jsonl` and resumes automatically if interrupted or rate-limited.

```bash
# Smoke tier (90 turns; add --turn1-only for 30 turns)
npx tsx evals/v3/run-claude-friend.ts --tier smoke --out-dir /tmp/research-eval-v3-claude

# Full 24-task wave (240 turns; auto-resumes cleanly if a Max 5h limit is hit)
npx tsx evals/v3/run-claude-friend.ts --tier full --out-dir /tmp/research-eval-v3-claude
```

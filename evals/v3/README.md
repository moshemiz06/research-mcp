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

## Default Candidate Roster (Open/Weaker + Multi-Lab Frontier)

When `--models` is omitted from `plan`, Eval v3 uses a balanced 4-model roster across labs (including **Claude**):

| Model | Tier | Provider | Options |
| --- | --- | --- | --- |
| `deepseek-v4.1-flash` | `open_weaker` | `opencode` | default |
| `claude-opus-5-6` | `frontier` | `claudeAgent` | `effort: high` |
| `gemini-4-neon` | `frontier` | `antigravity` | `thought_level: high` |
| `gpt-6.3-astra` | `frontier` | `codex` | `reasoningEffort: high` |

*(You can also pass any custom roster via `--models`, e.g. adding `claude-sonnet-5-6:frontier:claudeAgent` or `claude-haiku-5-5:open_weaker:claudeAgent`.)*

## Five Conditions

1. `no_tools` — Model memory only
2. `search_web` — Standard harness web search + page reading
3. `research_selective` — `research` CLI with selective `SKILL.md` routing
4. `research_aggressive` — `research` CLI encouraging calls on nearly every technical turn
5. `research_plus_web` — Realistic harness with BOTH `research` CLI and web search

## Anti-Bias Safeguards

- **Cross-lab blind judging:** Any frontier model (`gemini-4-neon`, `gpt-6.3-astra`, or `claude-opus-5-6`) can serve as the blind judge — `plan` emits a `crossLabJudgeMap` so no model grades its own runs (e.g., `gemini-4-neon` judges `gpt-6.3-astra`, while `gpt-6.3-astra` judges DeepSeek/Claude/Gemini).
- **Two-Stage Blind Judging (no leakage):** Stage A shows *only* the prompt and randomized anonymous answers to score substantive quality & usefulness (zero condition labels, tool traces, or URL verification cards). Stage B evaluates primary evidence support separately so verification cards never leak which condition was used.
- **No research-only bonuses:** Cross-condition scoring removes v2's `BeyondTop3` bonus and accepts independently verified alternative primary sources.
- **Explicit missing/timeout accounting:** Paired task-level 95% bootstrap confidence intervals report exact `nPaired` and missing counts rather than silently dropping failures.

## CLI Workflow

```bash
# 1. Validate tasks.json invariants
npx tsx evals/v3/run-eval.ts validate

# 2. Revalidate live evidence anchors before starting a wave
npx tsx evals/v3/run-eval.ts revalidate

# 3. Generate an interleaved smoke or full run plan (defaults to DeepSeek + Claude Opus 5.6 + Gemini 4 Neon + GPT 6.3 Astra)
npx tsx evals/v3/run-eval.ts plan \
  --tier smoke \
  --out evals/v3/out/plan-smoke.json

# Or specify a custom subset (e.g., 1 open model + Claude):
npx tsx evals/v3/run-eval.ts plan \
  --models deepseek-v4.1-flash:open_weaker:opencode,claude-opus-5-6:frontier:claudeAgent \
  --tier smoke \
  --out evals/v3/out/plan-claude-smoke.json

# 4. Verify candidate runs and generate leak-free Stage A & Stage B blind judge packets
npx tsx evals/v3/run-eval.ts verify evals/v3/out/runs.json --out-dir evals/v3/out/

# 5. Score blind judge output and generate report.md + summary.json
npx tsx evals/v3/run-eval.ts score \
  evals/v3/out/verified-runs.json \
  evals/v3/out/judge.json \
  --key evals/v3/out/blind-key.json \
  --out evals/v3/out/report.md
```

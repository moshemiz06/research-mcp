<img src="assets/icon.svg" width="64" height="64" alt="">

# Research CLI & MCP (`research` / `research-mcp`)

Stateless, live technical and scientific research for AI agents, searching primary sources directly instead of guessing from stale training data. Ships with **two thin frontends**:

1. **`research` CLI + [skill/SKILL.md](skill/SKILL.md)** — lightweight shell interface for coding agents with almost zero idle token overhead.
2. **`research-mcp`** — thin stdio MCP server for non-shell chat clients or single-block MCP setups.

Built around **two gears**:
- **Fast mode (`research pulse`):** ~0.7s compact reality check across fast primary sources for current versions, releases, models, papers, and fast-moving claims.
- **Slow mode (`research brief`):** Categorized **Landscape Map** (~20 results balanced across Papers, Code & Packages, Models & Datasets, Engineering Blogs, and Talks/Community) **plus** deep dives on the top flagship pieces within a strict character budget.

Searches across **GitHub**, **Hugging Face** (all-time Papers, Models with public/gated status & `config.json`, Datasets, Spaces, Collections + Daily Papers), **arXiv** (direct ID lookup, date-window filtering, optional HTML/PDF full text), **OpenReview** (with peer reviews & rebuttals), **OpenAlex** (+ automatic Crossref fallback), **Europe PMC** (PubMed + bioRxiv + medRxiv), **Engineering Blogs**, **LessWrong / Alignment Forum**, **Kaggle & Zenodo** datasets, **StackExchange**, **YouTube** (talks, demos, chapters & transcripts), **Hacker News**, **Bluesky**, **npm / crates.io / PyPI**, optional **GitHub Issues**, plus pluggable **Reddit**, **X/Twitter** (`ardia-grok`, `xAI x_search`, X API v2), and **Exa** web search.

## Quickstart

```bash
pnpm install
pnpm build
```

For coding agents that support skills (Claude Code, Codex, Antigravity), copy or symlink [skill/SKILL.md](skill/SKILL.md) into your skills folder and put `dist/cli.js` on your `PATH` as `research`.

### CLI usage (`research`)

```bash
research sources
research pulse "speculative decoding LLM"                          # Fast mode (~0.7s quick check)
research brief "local-first CRDT Rust TypeScript"                  # Slow mode (full landscape + deep dives)
research search "agent orchestration eval" --with-x
research inspect github:yjs/yjs crates:libsql pypi:sinter          # Batch parallel inspect (1-5 targets)
research inspect huggingface.co/BAAI/bge-small-en-v1.5 --grep "instruction"
research inspect github:asg017/sqlite-vec --path examples/simple-python/demo.py
research inspect https://www.youtube.com/watch?v=jLDyJqAOrmQ
research related arxiv:2606.08878
research stats --days 7                                            # Local usage stats & source reliability
research cache clear
```

Add `--json` to any command for structured JSON output, or `--no-cache` to bypass the temporary on-disk speed cache. Every CLI and MCP call appends a lightweight local log entry to `~/.local/state/research-mcp/usage.jsonl` (100% local, never sent anywhere; disable with `RESEARCH_MCP_NO_LOG=1` or clear with `research stats --clear`).

### MCP server usage (`research-mcp` or `research mcp`)

```json
{
  "mcpServers": {
    "research": {
      "command": "node",
      "args": ["/absolute/path/to/research-mcp/dist/index.js"]
    }
  }
}
```

## Sources & Optional Configuration

**Zero-key sources (active out of the box):**
- **GitHub** (auto-reuses `GITHUB_TOKEN`, `GH_TOKEN`, or `gh` CLI) + opt-in **`github_issues`**
- **Hugging Face** (all-time Papers, Models with public/gated status & `config.json`, Datasets, Spaces, Collections + Daily Papers; optional `HF_TOKEN`)
- **arXiv** (Atom API with direct ID lookup, HTML fallback, `--recency` date filtering, and optional `--full` HTML/PDF text extraction)
- **OpenReview** (ICLR/NeurIPS/ICML/COLM papers + peer reviews & author rebuttals)
- **OpenAlex + Crossref fallback** (250M+ scholarly papers & citation graphs; optional free `OPENALEX_API_KEY`)
- **Europe PMC** (PubMed, PMC, bioRxiv, medRxiv)
- **Engineering & Research Blogs (`blogs`)** (11 curated RSS/Atom feeds — 6h local disk cache + extensible via `~/.config/research-mcp/feeds.json`)
- **LessWrong / Alignment Forum** (technical search + GraphQL full-post inspection)
- **Datasets** (Kaggle public datasets + Zenodo open scientific records, both with native `inspect`)
- **StackExchange** (MathOverflow/Math SE, Physics/CrossValidated, StackOverflow)
- **YouTube** (zero-key search + video descriptions, chapters, linked repos/papers, and best-effort spoken transcripts)
- **Hacker News** & **Bluesky**
- **Packages** (npm, crates.io, and PyPI search + direct latest-version lookups and native `inspect` with license & upstream repo)

**Pluggable backends:**
- **Reddit:** Automatic when free `REDDIT_CLIENT_ID` + `REDDIT_CLIENT_SECRET` are set, or opt-in via `--sources reddit` (and `research inspect` on Reddit threads) with local Ardia browser.
- **X (Twitter) (`RESEARCH_MCP_X_PROVIDER=auto|xai|xapi|ardia-grok|ardia|off`):** Local Ardia Grok (`--with-x`, $0), `XAI_API_KEY` (`x_search`), or `X_BEARER_TOKEN` (X API v2).
- **Optional extras:** `EXA_API_KEY`, `SEMANTIC_SCHOLAR_API_KEY`.

## Development & Evals

See [evals/v2/README.md](evals/v2/README.md) for the evaluation harness, [evals/v2/report-v22.md](evals/v2/report-v22.md) for the Eval v2.2 Fast/Slow/Routing benchmark and optimizations, [evals/v2/report-wave1.md](evals/v2/report-wave1.md) for Eval v2 & v2.1, and [evals/benchmark-report.md](evals/benchmark-report.md) for v1.

```bash
pnpm typecheck
pnpm test
pnpm build
```

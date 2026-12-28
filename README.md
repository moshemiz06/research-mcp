<img src="assets/icon.svg" width="64" height="64" alt="">

# Research CLI & MCP (`research` / `research-mcp`)

A decoupled multi-source research engine with **two thin frontends**:
1. **`research` CLI** (for coding agents + bash + lightweight skill with zero MCP schema token tax)
2. **`research-mcp`** (thin stdio MCP server for non-shell chat UIs or sharing a single config block)

Searches across **GitHub**, **Hugging Face** (all-time Papers, Models, Datasets, Spaces, Collections + Daily Papers), **arXiv**, **OpenReview** (with peer reviews & rebuttals), **OpenAlex**, **Europe PMC** (PubMed + bioRxiv + medRxiv), **LessWrong / Alignment Forum**, **Kaggle & Zenodo** datasets, **StackExchange** (MathOverflow, Stats, Physics, StackOverflow), **Hacker News**, **Bluesky**, **npm & crates.io**, optional **GitHub Issues**, plus pluggable **X/Twitter** (`ardia-grok`, `xAI x_search`, X API v2) and **Exa** semantic web search.

## Quickstart

```bash
pnpm install
pnpm build
```

### CLI usage (`research`)

```bash
research sources
research brief "making agents better at orchestration with RL vs skills"
research search "agent orchestration eval" --with-x
research trending "agents"
research inspect github:lins-lab/ms-eval --path eval
research inspect arxiv:2602.19672 --full
research inspect pypi:pydantic
research related arxiv:2606.08878
research watch add "agent orchestration"
research radar
```

Add `--json` to any command for structured JSON output.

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
- **GitHub** (auto-reuses `GITHUB_TOKEN`, `GH_TOKEN`, or `gh auth token`) + opt-in **`github_issues`**
- **Hugging Face** (all-time Papers, Models, Datasets, Spaces, Collections + Daily Papers; optional `HF_TOKEN`)
- **arXiv** (Atom API + optional `--full` HTML text extraction)
- **OpenReview** (ICLR/NeurIPS/ICML/COLM papers + full peer reviews & author rebuttals on `inspect`)
- **OpenAlex** (250M+ cross-disciplinary papers & citation graphs; optional free `OPENALEX_API_KEY`)
- **Europe PMC** (PubMed, PMC, bioRxiv, and medRxiv keyword search + abstracts)
- **Engineering & Research Blogs (`blogs`)** (11 curated RSS/Atom feeds including Anthropic, OpenAI, DeepMind, HF Blog, Simon Willison, Lil'Log, Hamel Husain, Eugene Yan, Interconnects, Raschka, Cloudflare — 6h local disk cache + extensible via `~/.config/research-mcp/feeds.json`)
- **LessWrong / Alignment Forum** (technical search + GraphQL full-post inspection)
- **Datasets** (Kaggle public datasets API + Zenodo open scientific records)
- **StackExchange** (domain-routed: MathOverflow/Math SE, Physics/CrossValidated, StackOverflow)
- **Hacker News** (Algolia search + full discussion thread inspection)
- **Bluesky** (public ATProto search with facet & embed link extraction)
- **Packages** (npm & crates.io search + PyPI `pypi:<pkg>` deep inspection)

**Pluggable X (Twitter) backends (`RESEARCH_MCP_X_PROVIDER=auto|xai|xapi|ardia-grok|ardia|off`):**
- **Local Ardia Grok (`ardia-grok`, $0):** Automatically detected when `ardia` is installed on the machine. Opt-in per query via `--with-x` / `--sources x` (so default searches stay ~1s fast), or set `RESEARCH_MCP_ENABLE_ARDIA=1` to run on every search. Defaults to `https://x.com/i/grok` (uses your signed-in `x.com` session in Ardia); set `RESEARCH_MCP_GROK_URL=https://grok.com` to use standalone Grok, or `RESEARCH_MCP_X_PROVIDER=ardia` for direct `x.com/search`.
- **`XAI_API_KEY`:** xAI Responses API `x_search` (pay-per-use, works headless on any machine).
- **`X_BEARER_TOKEN`:** Official X API v2 recent search.

**Optional extras:** `EXA_API_KEY` (blogs/Substacks), `SEMANTIC_SCHOLAR_API_KEY`.

## Development & Evals

See [evals/benchmark-report.md](evals/benchmark-report.md) for blind A/B/C benchmark results (Frontier, Gemini Helium, and GPT-6 Luna — no tools vs. `search_web` vs. `research` CLI) and automated URL verification audits.

```bash
pnpm typecheck
pnpm test
pnpm build
pnpm eval -- --quick   # 5-query cross-domain relevance check
pnpm eval              # full 16-query golden relevance suite
```

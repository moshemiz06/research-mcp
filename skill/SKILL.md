---
name: research
description: Stateless, live multi-source research via the `research` CLI for AI, software, science, math, and builder topics. Use Fast mode (`research pulse`, ~1–2s) before relying on memory for any fast-moving tech/science claim, consensus, release, or benchmark, and Slow mode (`research brief`) for full categorized landscape mapping and idea sparring. (Use normal web search for general non-tech news, shopping, or everyday web lookups.)
---

# Autonomous Research (`research` CLI)

Use the `research` CLI in **two gears** (Thinking, Fast and Slow):

1. **Fast Mode — `research pulse "<query>"` (System 1, ~1s)**
   - Use during normal everyday conversations whenever you're about to rely on a fact, consensus, trend, benchmark, release, library, or scientific finding that moves quickly or might have changed.
   - Returns a tight, compact snapshot of top live hits with zero bloat — keeps you effortlessly current without slowing down the conversation.

2. **Slow Mode — `research brief "<query>"` (System 2, Full Landscape + Deep Dives)**
   - Use whenever the user pitches a new idea, asks what exists in a space, weighs an architectural trade-off, or explores a technical/scientific topic deeply.
   - Returns a **categorized bird's-eye Landscape Map** (~20 items across Papers, Open-Source Code & Packages, Models & Datasets, Engineering Blogs, and Talks/Videos/Community Discussions) **plus** deep dives on the top flagship pieces.
   - **Don't stop at "top 3":** Read the whole Landscape Map first so you understand the broader field and competing approaches, then synthesize:
     - What the overall landscape looks like (main schools of thought & key ecosystems)
     - What is already well-solved vs. where builders report real trade-offs or limitations
     - What genuine open gaps remain for what the user wants to build

## Commands

```sh
research pulse "<query>" [--domain auto|ai|science|math|software|general] [--recency week|month|any] [--limit 8]
research brief "<query>" [--domain ...] [--limit 20] [--inspect-top 3] [--max-chars 14000] [--with-x]
research search "<query>" [--domain ...] [--recency week|month|year|any] [--sort relevance|recent|popular] [--limit 12] [--with-x] [--sources a,b] [--json]
research inspect <id-or-url> [id2 ...] [--path dir/or/file] [--grep pattern] [--full] [--max-chars 12000] [--no-cache]
research related <id-or-url> [--limit 8]
research trending [topic] [--limit 12]
research sources
```

## Follow-Up Tactics (Aim for 1–3 Total Calls)

- **Batch inspect in 1 call:** Pass up to 5 targets to `research inspect id1 id2 id3` in parallel (supports GitHub repos/issues, arXiv/PDFs, HF models with `config.json`, `crates:`, `npm:`, `pypi:`, `youtube:` with descriptions/transcripts, `zenodo:`, `kaggle:`, `reddit:`, LessWrong, and HN).
- **Cut through huge docs with `--grep`:** On long READMEs, model cards, or papers, pass `--grep "install|usage|limitation"` to pull only matching sections and table rows.
- **Check reality & trade-offs:** Use `--sources github_issues`, HN/Reddit/LessWrong discussions, or `research related` to check caveats, criticisms, and open issues before recommending a tool.
- **Stay stateless by default:** Pull fresh live primary sources rather than relying on stale summaries.

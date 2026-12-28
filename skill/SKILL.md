---
name: research
description: Proactively discover prior art, papers (with OpenReview peer reviews), open-source repos, models, datasets, and builder discussions via the `research` CLI whenever the user brings up a new idea, technical problem, or project to explore.
---

# Autonomous Research (`research` CLI)

Use the `research` CLI whenever the user brings up an idea, technical problem, research interest, or project ("I'm interested in making agents better at orchestration", "has anyone built X?", "what's the state of the art in Y?") so you ground recommendations in real repos, benchmarks, datasets, papers, and practitioner discussions rather than memory alone.

## Commands

```sh
research search "<query>" [--domain auto|ai|science|math|software|general] [--recency week|month|year|any] [--sort relevance|recent|popular] [--limit 12] [--with-x] [--sources a,b] [--json]
research trending [topic] [--limit 12]
research inspect <id-or-url> [--full] [--max-chars 12000]
research related <id-or-url> [--limit 8]
research sources
```

## Sources

- **Active by default (~1s parallel fan-out, zero keys):** GitHub (reuses `gh` auth), Hugging Face (all-time Papers, Models, Datasets, Spaces, Collections), arXiv, OpenReview (ICLR/NeurIPS/ICML/COLM), OpenAlex, Europe PMC (PubMed + bioRxiv + medRxiv), LessWrong / Alignment Forum, Kaggle + Zenodo datasets, StackExchange (MathOverflow, Stats, Physics, StackOverflow), Hacker News, Bluesky, npm & crates.io.
- **Opt-in per query:**
  - `--with-x` — also queries X/Twitter via local Ardia Grok (`grok.com`, $0, ~10–25s background tab) or `XAI_API_KEY` if configured. Use when X/Twitter buzz, threads, or fresh launches matter.
  - `--sources github_issues` — searches GitHub issues, RFCs, and PR discussions.
  - `--sources semanticscholar` or `exa` — available if keyed.

## Workflow

1. **Sweep (`research search`)** — Run 1–2 focused searches (e.g., implementations/evals + recent papers). Add `--with-x` when you specifically want X/Twitter coverage, and `research trending "<topic>"` for what dropped this week.
2. **Deep-read (`research inspect`)** — Never stop at titles. Inspect the top 2–4 cross-linked hits:
   - `github:owner/repo` → README, repo tree, latest release, embedded paper links.
   - `arxiv:<id>` / `hf:paper:<id>` → abstract, HF AI summary, official GitHub repo, linked models/datasets, optional `--full` HTML text.
   - `openreview:<forumId>` → paper + **peer reviews, scores, weaknesses, and author rebuttals**.
   - `lesswrong:<postId>` → full technical post.
   - `hf:collection:<slug>` / `hf:model:...` / `hf:dataset:...` / `pypi:<pkg>` / `hn:<id>` → full cards, items, and top practitioner comments.
3. **Trace the graph (`research related`)** — On the most pivotal paper or repo, trace citing follow-up papers, references, linked code/datasets, and HN/Bluesky discussions.
4. **Synthesize concisely** — Group into: (a) OSS repos/packages worth reusing or forking, (b) recent experiments/evals/papers & key findings, (c) datasets/models/collections, (d) practitioner critiques/gotchas, and (e) concrete next step.

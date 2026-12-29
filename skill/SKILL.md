---
name: research
description: Proactively discover prior art, papers, open-source repos, engineering blogs, models, datasets, and builder discussions via the `research` CLI whenever the user brings up a new idea, technical problem, or project to explore.
---

# Autonomous Research (`research` CLI)

Use the `research` CLI whenever the user brings up an idea, technical problem, research interest, or project ("I'm interested in making agents better at orchestration", "has anyone built X?", "what's the state of the art in Y?") so you ground recommendations in real repos, engineering writeups, benchmarks, datasets, papers, and practitioner discussions rather than memory alone.

## Commands

```sh
research brief "<query>" [--domain auto|ai|science|math|software|general] [--inspect-top 3] [--max-chars 12000] [--with-x]
research search "<query>" [--domain ...] [--recency week|month|year|any] [--sort relevance|recent|popular] [--limit 12] [--with-x] [--sources a,b] [--json]
research trending [topic] [--limit 12]
research inspect <id-or-url> [id2 ...] [--path dir/or/file] [--grep pattern] [--full] [--max-chars 12000] [--no-cache]
research related <id-or-url> [--limit 8]
research watch <add|list|rm> ["<query>"] [--domain ...] [--recency week|month]
research radar [topic] [--peek]
research cache clear
research save <url-or-id> [note...] [--tag a,b] [--project name]
research saved [query] [--tag a] [--project name] [--origin manual|github_star|x_bookmark]
research unsave <id-or-url>
research sync-bookmarks [--github] [--x]
research sources
```

## Workflow

1. **Fast dossier (`research brief`)** — Start with **1 `research brief "<query>"`** for one-call search + kind-diverse / multi-entity top-3 deep inspection with boilerplate stripping.
2. **1–2 targeted follow-ups (`research search` / `research inspect`)** — Aim for **2–3 total calls per topic** as the default sweet spot (go deeper when genuinely needed). Pass up to **5 targets to `research inspect id1 id2 id3`** in parallel in one call, filter long docs with `--grep "install|usage"`, inspect specific repo folders/files (`--path evals/`), full arXiv/PDF text (`--full` or `.pdf` URL), HF models (includes `config.json`)/collections/datasets, `crates:`/`npm:`/`pypi:` packages, `zenodo:`/`kaggle:` datasets, LessWrong posts, or HN threads.
3. **Trace the graph (`research related`)** — Follow citations, references, linked code/datasets, and discussions.
4. **Ongoing radar (`research watch` / `research radar`)** — Track saved topics and surface only unseen new drops since last check.

---
name: sapho
description: Search live primary sources (GitHub, arXiv, Hugging Face, packages, engineering blogs, talks, and technical discussions) via the `sapho` CLI so you stay up to date and deeply informed instead of guessing from stale training data. Use `sapho pulse` (~1s) for quick checks on current versions, releases, named open-source tools/repos, models, papers, benchmarks, or fast-moving claims. Use `sapho brief` when exploring a technical or scientific area, evaluating external GitHub repos/tools, comparing competing approaches and trade-offs, or brainstorming a project to see what already exists and what gaps remain. Skip it for timeless fundamentals you already know or everyday general-web lookups (news, shopping, sports, weather).
---

# Live Technical & Scientific Research (`sapho` CLI)

Choose the right gear for the question before calling any tool:

| Situation | What to do |
| --- | --- |
| Timeless concepts, basic algorithms, or local code you already have | **No tool** — answer directly |
| Current version, release, model availability, paper claim, evaluating a named open-source tool/repo, or fast-moving tech/science fact | **`sapho pulse "<query>"`** (~1s, 1 call) |
| Exploring a space, comparing approaches, weighing trade-offs, or brainstorming a project | **`sapho brief "<query>"`** (full landscape map + deep dives) |
| Verifying specific repos, papers, packages, videos, or models you already have IDs/URLs for | **`sapho inspect <id1> [id2 ...]`** (batch up to 5 in 1 call) |
| General non-technical web lookups (everyday news, sports, shopping, weather, local info) | **Normal web search / browser** — don't use `sapho` |

## 1. Fast Mode — `sapho pulse "<query>"` (~1s)

- Use whenever you're about to rely on memory for something that could have changed: latest crate/npm/PyPI versions, whether a model or repo actually exists, what a recent paper really reports, or whether an old paper is circulating as "new".
- Usually **1 call** is enough (only follow up with `sapho inspect` if a key number or caveat isn't in the snapshot).
- **Vendor product/policy announcements** (which often break on X, YouTube, Reddit, or official docs): if `pulse` looks thin, follow up with `sapho search "<query>" --with-x`, `--sources youtube,bluesky,reddit`, or official docs.

## 2. Slow Mode — `sapho brief "<query>"` (Full Landscape)

- Returns a **categorized map of ~20 live results** (Papers, Open-Source Code & Packages, Models & Datasets, Engineering Blogs, Talks & Community Discussions) **plus** deep dives on the top flagship pieces.
- **Read the whole map, not just the top 3:** Scan all categories so you see competing schools of thought and ecosystems, then step back and give the user:
  1. **The overall landscape** — the main competing approaches, not just the top 3 links.
  2. **Reality check & trade-offs** — what is already solved vs. where real-world limits, bottlenecks, or criticisms show up.
  3. **What's still open** — genuine gaps worth building on or validating next.

## Commands

```sh
sapho pulse "<query>" [--domain auto|ai|science|math|software|general] [--recency week|month|any] [--limit 8]
sapho brief "<query>" [--alt "<synonym>" ...] [--domain ...] [--intent auto|release_bug|benchmark_eval|paper_deep|community_consensus] [--limit 20] [--inspect-top 3] [--max-chars 14000] [--with-x]
sapho search "<query>" [--alt "<synonym>" ...] [--domain ...] [--recency week|month|year|any] [--sort relevance|recent|popular] [--limit 12] [--with-x] [--sources a,b] [--json]
sapho inspect <id-or-url> [id2 ...] [--path dir/or/file] [--grep pattern] [--full] [--max-chars 8000] [--no-cache]
sapho related <id-or-url> [--limit 8]
sapho trending [topic] [--limit 12]
sapho stats [--days 7|30|all]
sapho cache clear
sapho sources
```

## Sources & Follow-Up Tactics (Aim for 1–3 Total Calls)

- **Active by default (zero keys):** GitHub (repos, releases & discussions), Hugging Face (all-time Papers, Models + `config.json`, Datasets, Spaces, Collections), arXiv, OpenReview (with peer reviews), OpenAlex (+ Crossref fallback), Europe PMC (PubMed + bioRxiv + medRxiv), Live Model Benchmarks (SWE-bench + LiveBench), Official Tech & AI Docs (`llms.txt` for Anthropic, OpenAI, HF, GitHub, Cloudflare, DuckDB, Svelte, Vite, Bun, etc.), 20 curated Engineering & Lab Blogs, LessWrong / Alignment Forum, Kaggle & Zenodo datasets, StackExchange, YouTube (talks, chapters & transcripts), Hacker News, Lobste.rs, Bluesky, and npm / crates.io / PyPI.
- **Opt-in when community debate or issues matter:** `--with-x` (X/Twitter), `--sources reddit`, `--sources github_issues`.
- **Named open-source tools & GitHub projects:** When evaluating whether an external tool or repo can help, start with `sapho` (`pulse`, `brief`, or `inspect`) before falling back to web search + `gh api`.
- **Keep lexical queries concise:** Use **2–5 high-signal terms** (not 8–12 word keyword soup) and pass `--alt "<synonym>"` instead of looping over long phrases.
- **Always cite full canonical URLs:** When reporting findings, include the exact `https://...` URLs returned by `sapho` (papers, repos, specific files, `crates.io`/`npmjs.com` pages, docs) rather than bare IDs like `arXiv:xxxx` or package names alone.
- **Batch inspect:** Pass up to 5 targets to `sapho inspect id1 id2 id3` in one call.
- **Filter huge docs:** Use `--grep "install|benchmark|limitation"` on long READMEs, model cards, or papers to pull only matching sections and table rows.
- **Check dates & exact claims:** Distinguish original publication dates from recent revisions, and verify exact numbers/licenses directly from primary sources.

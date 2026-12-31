# Vision

`sapho` (`sapho-mcp`) supercharges AI agents — both frontier models and weaker/open ones — by giving them fast, direct access to cutting-edge, less well-known primary work. It grounds agents in real-world evidence so they do better technical work and give solid, honest opinions instead of guessing or flipping sycophantically to please the user.

## Who It's For

Built for my own daily agent workflow first, and kept clean enough for wide public adoption (thin CLI + skill for coding agents, thin MCP server for chat clients).

## In Scope

- **Technical & scientific domains** (AI, software, science, math) — nail this area first; other domains can be separate sibling tools later.
- **Zero-key primary sources out of the box** — GitHub (repos, releases, discussions, targeted issues), arXiv, Hugging Face, OpenReview, OpenAlex, Europe PMC, packages (npm/crates/PyPI), HN, Bluesky, Lobste.rs, expanded lab blogs & technical Substacks, YouTube, Kaggle/Zenodo, live model benchmarks/leaderboards, and **official technical/AI docs & changelogs** (e.g., `llms.txt`).
- **Pluggable social backends with clear onboarding** — make optional X (`XAI_API_KEY`, `X_BEARER_TOKEN`, or local Ardia) and Reddit (free OAuth keys or local Ardia) obvious during setup so public users don't miss them, while keeping Ardia optional rather than required.
- **Core research gears:** Fast checks (`pulse`), deep landscape surveys (`brief`), deep reading (`inspect`), citation/link traversal (`related`), and notable new work / builder consensus (`trending`).
- **Precision over volume:** Smart source routing, cross-source clustering, query expansion, and link/citation hopping so agents find the *right* obscure gems (papers, repos, datasets, builders) instead of drowning in noise.
- **Evidence-driven design:** Treat questions like "how aggressively should weaker vs. frontier models call `sapho`?" as things we measure in real evals, not guesses.

## Out of Scope (For Now)

- **Bookmarks / personal vault sync** and **saved topic watchlists (`watch` / `radar`)** — remove from `master` and keep sidelined on feature branches until revisited later.
- **Non-technical general research** (finance, law, consumer lookups, everyday news/weather/shopping) and **influencer trend-chasing**.
- **Replacing general web search** — this is the primary-source technical/scientific upgrade alongside normal web search.

## What Matters Most When Choices Conflict

- **Real-world signal over noise:** Primary sources and real builder consensus beat SEO blogspam, hype, and raw result volume.
- **Finding the right obscure gem:** Never let famous/generic hits drown out smaller, cutting-edge work that actually matches the user's question.
- **Honest ground truth over pleasing answers:** Give agents enough real evidence to push back when a premise is wrong and update when real constraints change.
- **Public-ready clarity:** Keep the default zero-key experience sharp and simple, with obvious opt-in setup for X and Reddit.

## Next Steps

1. Remove bookmarks and `watch` / `radar` from `master` (keeping them sidelined on feature branches) to keep the tool 100% stateless and focused.
2. Run the comprehensive Eval v3 (`evals/v3/`) across open/weaker and frontier models to measure ground-truth pushback, selective vs. aggressive tool use, and where retrieval misses the right work.
3. Improve retrieval precision & high-signal source coverage (GitHub Releases/Discussions, expanded lab blogs + Lobste.rs, official tech docs/`llms.txt`, leaderboards, clearer X/Reddit setup).
4. Use it regularly in daily work (`sapho stats`), fix real-world rough edges, and package cleanly for public release (`npx` / npm).

## Potential Future Directions

- **Swarm research (multi-agent primary-source investigation):** A higher-level research gear (e.g., `sapho swarm`) or orchestration layer where a small team of specialized agents (say 4–12) explores different live primary sources in parallel using `sapho` (`pulse`, `inspect`, `related`), rather than relying on one agent's single search path.
  - **Key design ideas** (inspired in part by [Spool](https://github.com/matt-quant-heads-io/spool)'s protocol model, adapted for deep-reading tool-using agents rather than massive crowds of tiny fixed-snippet models):
    - *Swappable coordination protocols:* **Committee** (independent scouts cover separate angles—papers, repos, benchmarks, community pushback—and a judge synthesizes), **Debate** (opposing sides actively search primary sources to disprove each other, fighting confirmation bias and sycophancy), and **Recursive** (a lead spawns a specialist only when hitting a gap or conflict).
    - *Distinct lenses per scout:* Assign each agent a different source slice or hypothesis so the team uncovers obscure gems instead of converging on the same top hits.
    - *Verifiable evidence trail:* Log which papers, repos, and lines each scout actually inspected and check the final synthesis against that trail so synthesis doesn't smooth over disagreements or invent claims.
  - **Large-scale small-model experiments (optional):** If we later want to test whether hundreds or thousands of tiny local models + `sapho` can rival frontier models on technical tasks or calibration evals, `sapho` could also be exposed as a tool harness inside an external swarm engine like Spool.

## Changes

- **2026-12-31:** Renamed project from `research` / `research-mcp` to **`sapho`**.
- **2026-12-31:** Added **Swarm research** under *Potential Future Directions* (multi-agent Committee/Debate/Recursive research over live primary sources, plus optional external swarm-harness experiments like Spool).

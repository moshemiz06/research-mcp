# Vision

`research` (`research-mcp`) supercharges AI agents — both frontier models and weaker/open ones — by giving them fast, direct access to cutting-edge, less well-known primary work. It grounds agents in real-world evidence so they do better technical work and give solid, honest opinions instead of guessing or flipping sycophantically to please the user.

## Who It's For

Built for my own daily agent workflow first, and kept clean enough for wide public adoption (thin CLI + skill for coding agents, thin MCP server for chat clients).

## In Scope

- **Technical & scientific domains** (AI, software, science, math) — nail this area first; other domains can be separate sibling tools later.
- **Zero-key primary sources out of the box** — GitHub (repos, releases, discussions, targeted issues), arXiv, Hugging Face, OpenReview, OpenAlex, Europe PMC, packages (npm/crates/PyPI), HN, Bluesky, Lobste.rs, expanded lab blogs & technical Substacks, YouTube, Kaggle/Zenodo, live model benchmarks/leaderboards, and **official technical/AI docs & changelogs** (e.g., `llms.txt`).
- **Pluggable social backends with clear onboarding** — make optional X (`XAI_API_KEY`, `X_BEARER_TOKEN`, or local Ardia) and Reddit (free OAuth keys or local Ardia) obvious during setup so public users don't miss them, while keeping Ardia optional rather than required.
- **Core research gears:** Fast checks (`pulse`), deep landscape surveys (`brief`), deep reading (`inspect`), citation/link traversal (`related`), and notable new work / builder consensus (`trending`).
- **Precision over volume:** Smart source routing, cross-source clustering, query expansion, and link/citation hopping so agents find the *right* obscure gems (papers, repos, datasets, builders) instead of drowning in noise.
- **Evidence-driven design:** Treat questions like "how aggressively should weaker vs. frontier models call `research`?" as things we measure in real evals, not guesses.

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
4. Use it regularly in daily work (`research stats`), fix real-world rough edges, and package cleanly for public release (`npx` / npm).

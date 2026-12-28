import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ResearchEngine } from "../src/core/engine.js";
import { addWatch, loadRadarState, removeWatch, runRadar } from "../src/core/radar.js";
import { SourceRegistry } from "../src/sources/registry.js";
import type { SourceAdapter } from "../src/types.js";

describe("watch topics and incremental radar state", () => {
  it("tracks watches and returns only unseen items on subsequent radar runs", async () => {
    const dir = await mkdtemp(join(tmpdir(), "research-mcp-radar-test-"));
    const statePath = join(dir, "state.json");

    try {
      const mockAdapter: SourceAdapter = {
        id: "github",
        name: "Mock GitHub",
        description: "mock",
        domains: ["ai", "general"],
        async getStatus() {
          return {
            id: "github",
            name: "Mock GitHub",
            available: true,
            configured: true,
            domains: ["ai", "general"],
          };
        },
        async search() {
          return {
            source: "github",
            durationMs: 2,
            artifacts: [
              {
                id: "github:org/alpha-orch",
                kind: "repo",
                source: "github",
                title: "org/alpha-orch",
                url: "https://github.com/org/alpha-orch",
                summary: "Agent orchestration benchmark framework",
                authors: ["org"],
                updatedAt: new Date().toISOString(),
                metrics: { stars: 120 },
                tags: ["agents", "orchestration"],
                links: [],
                canonicalKeys: ["github:org/alpha-orch"],
                sourceRank: 0,
              },
            ],
          };
        },
      };

      const engine = new ResearchEngine(new SourceRegistry([mockAdapter]));
      const watch = await addWatch("agent orchestration", { statePath, recency: "month" });
      expect(watch.id).toBe("agent-orchestration");

      // Peek mode should not mark seen
      const peek = await runRadar(engine, { statePath, markSeen: false });
      expect(peek.totalNew).toBe(1);

      // Real run marks items seen
      const first = await runRadar(engine, { statePath, markSeen: true });
      expect(first.totalNew).toBe(1);
      expect(first.reports[0]!.skippedSeenCount).toBe(0);

      // Second run skips the already-seen item
      const second = await runRadar(engine, { statePath, markSeen: true });
      expect(second.totalNew).toBe(0);
      expect(second.reports[0]!.skippedSeenCount).toBe(1);

      // Remove watch
      const removed = await removeWatch(watch.id, statePath);
      expect(removed?.id).toBe("agent-orchestration");
      const finalState = await loadRadarState(statePath);
      expect(finalState.watches).toHaveLength(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

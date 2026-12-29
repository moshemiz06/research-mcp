import { describe, expect, it } from "vitest";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { ResearchEngine } from "../src/core/engine.js";
import { createResearchServer } from "../src/server.js";
import { SourceRegistry } from "../src/sources/registry.js";
import type { SourceAdapter } from "../src/types.js";

describe("MCP server protocol integration", () => {
  it("registers all expected tools and prompts and serves a mocked search cleanly", async () => {
    const mockGithub: SourceAdapter = {
      id: "github",
      name: "GitHub (mock)",
      description: "mock",
      domains: ["ai", "software", "general"],
      async getStatus() {
        return {
          id: "github",
          name: "GitHub (mock)",
          available: true,
          configured: true,
          backend: "mock",
          domains: ["ai", "software", "general"],
        };
      },
      async search(q) {
        return {
          source: "github",
          durationMs: 3,
          artifacts: [
            {
              id: "github:demo/orch-eval",
              kind: "repo",
              source: "github",
              title: "demo/orch-eval",
              url: "https://github.com/demo/orch-eval",
              summary: `Eval suite matching ${q.query}`,
              authors: ["demo"],
              metrics: { stars: 320 },
              tags: ["agents", "eval"],
              links: [{ type: "github", url: "https://github.com/demo/orch-eval", canonicalKey: "github:demo/orch-eval" }],
              canonicalKeys: ["github:demo/orch-eval"],
              sourceRank: 0,
            },
          ],
        };
      },
    };

    const engine = new ResearchEngine(new SourceRegistry([mockGithub]));
    const server = createResearchServer(engine);
    const client = new Client({ name: "test-client", version: "0.0.1" });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    const tools = await client.listTools();
    const toolNames = tools.tools.map((t) => t.name).sort();
    expect(toolNames).toEqual([
      "find_related",
      "inspect_artifact",
      "list_sources",
      "remove_bookmark",
      "research_brief",
      "research_pulse",
      "research_radar",
      "research_search",
      "research_trending",
      "save_bookmark",
      "search_saved",
      "sync_bookmarks",
    ]);

    const prompts = await client.listPrompts();
    expect(prompts.prompts.map((p) => p.name).sort()).toEqual(["prior_art_sweep", "radar_brief"]);

    const searchResult = await client.callTool({
      name: "research_search",
      arguments: { query: "agent orchestration eval" },
    });
    const text = (searchResult.content as Array<{ type: string; text: string }>)[0]?.text ?? "";
    expect(text).toContain("demo/orch-eval");
    expect(text).toContain("★ 320");

    const sourcesResult = await client.callTool({ name: "list_sources", arguments: {} });
    const sourcesText =
      (sourcesResult.content as Array<{ type: string; text: string }>)[0]?.text ?? "";
    expect(sourcesText).toContain("GitHub (mock)");

    await client.close();
    await server.close();
  });
});

import { describe, expect, it } from "vitest";
import {
  classifyUrl,
  extractLinksAndKeysFromText,
  normalizeArxivId,
  normalizeDoi,
  normalizeGithubRepo,
} from "../src/utils/identifiers.js";

describe("identifier normalization", () => {
  it("normalizes arXiv IDs across URLs, versions, and DOIs", () => {
    expect(normalizeArxivId("2511.15755v2")).toBe("2511.15755");
    expect(normalizeArxivId("arxiv:2511.15755v1")).toBe("2511.15755");
    expect(normalizeArxivId("https://arxiv.org/abs/2511.15755v3")).toBe("2511.15755");
    expect(normalizeArxivId("https://arxiv.org/pdf/2511.15755.pdf")).toBe("2511.15755");
    expect(normalizeArxivId("https://doi.org/10.48550/arXiv.2606.13707")).toBe("2606.13707");
  });

  it("normalizes GitHub repository URLs and ignores reserved paths", () => {
    expect(normalizeGithubRepo("https://github.com/OpenAI/Swarm.git")).toBe("openai/swarm");
    expect(normalizeGithubRepo("https://github.com/Foo/Bar/tree/main/src")).toBe("foo/bar");
    expect(normalizeGithubRepo("github:Owner/Repo")).toBe("owner/repo");
    expect(normalizeGithubRepo("https://github.com/topics/agents")).toBeUndefined();
    expect(normalizeGithubRepo("https://github.com/search?q=agents")).toBeUndefined();
  });

  it("normalizes DOIs cleanly", () => {
    expect(normalizeDoi("https://doi.org/10.1000/XYZ.123.")).toBe("10.1000/xyz.123");
    expect(normalizeDoi("doi:10.48550/arXiv.2606.13707")).toBe("10.48550/arxiv.2606.13707");
  });

  it("classifies HF paper URLs onto canonical arXiv keys", () => {
    const res = classifyUrl("https://huggingface.co/papers/2511.15755");
    expect(res.link.type).toBe("huggingface");
    expect(res.canonicalKeys).toContain("arxiv:2511.15755");
  });

  it("extracts GitHub, arXiv, and HF links from prose text", () => {
    const text =
      "Check out our paper arXiv:2511.15755 and code at https://github.com/Acme/Orch-Eval, plus weights https://huggingface.co/acme/orch-8b.";
    const { canonicalKeys, links } = extractLinksAndKeysFromText(text);
    expect(canonicalKeys).toContain("arxiv:2511.15755");
    expect(canonicalKeys).toContain("github:acme/orch-eval");
    expect(canonicalKeys).toContain("hf:model:acme/orch-8b");
    expect(links.length).toBeGreaterThanOrEqual(3);
  });
});

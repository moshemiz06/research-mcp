import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RETRIEVAL_FIXTURES, runRetrievalFixture } from "../evals/v2/retrieval-fixtures.js";

describe("Eval v2 — offline deterministic retrieval suite (12 fixtures)", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", () => {
      throw new Error("Live network access is forbidden in offline retrieval eval fixtures");
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  for (const fixture of RETRIEVAL_FIXTURES) {
    it(`[${fixture.id}] ${fixture.description}`, async () => {
      const report = await runRetrievalFixture(fixture);
      expect(report.failures, JSON.stringify(report, null, 2)).toEqual([]);
      expect(report.passed).toBe(true);
    });
  }
});

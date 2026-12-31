import type { ClusteredResult } from "../types.js";

export const DEFAULT_LOCAL_RERANK_MODEL = "Xenova/ms-marco-MiniLM-L-6-v2";

export interface RerankScorer {
  readonly modelId: string;
  scorePairs(query: string, documents: string[]): Promise<number[]>;
}

export interface RerankResult {
  clusters: ClusteredResult[];
  applied: boolean;
  modelId?: string;
  durationMs: number;
  warning?: string;
}

export function isLocalRerankEnabled(explicitFlag?: boolean): boolean {
  if (explicitFlag !== undefined) return explicitFlag;
  const env = process.env.RESEARCH_MCP_RERANK?.trim().toLowerCase();
  return env === "1" || env === "true" || env === "yes";
}

export function sigmoid(x: number): number {
  if (x >= 0) {
    const z = Math.exp(-x);
    return 1 / (1 + z);
  }
  const z = Math.exp(x);
  return z / (1 + z);
}

interface TransformersModule {
  AutoTokenizer: {
    from_pretrained: (modelId: string) => Promise<(texts: string[], opts: Record<string, unknown>) => unknown>;
  };
  AutoModelForSequenceClassification: {
    from_pretrained: (
      modelId: string,
      opts?: Record<string, unknown>,
    ) => Promise<(inputs: unknown) => Promise<{ logits: { data: ArrayLike<number>; dims?: number[] } }>>;
  };
}

let cachedScorerPromise: Promise<RerankScorer> | undefined;
let cachedModelId: string | undefined;

async function loadTransformersScorer(modelId: string): Promise<RerankScorer> {
  if (cachedScorerPromise && cachedModelId === modelId) {
    return cachedScorerPromise;
  }
  cachedModelId = modelId;
  cachedScorerPromise = (async () => {
    // Dynamic import keeps @huggingface/transformers strictly optional and zero-cost unless --rerank is active
    const modName = "@huggingface/transformers";
    let hf: TransformersModule;
    try {
      hf = (await import(modName)) as unknown as TransformersModule;
    } catch {
      throw new Error(
        `Local reranker requires optional dependency "@huggingface/transformers". Install it with: pnpm add -O @huggingface/transformers`,
      );
    }

    const [tokenizer, model] = await Promise.all([
      hf.AutoTokenizer.from_pretrained(modelId),
      hf.AutoModelForSequenceClassification.from_pretrained(modelId, { dtype: "q8" }).catch(() =>
        hf.AutoModelForSequenceClassification.from_pretrained(modelId),
      ),
    ]);

    return {
      modelId,
      async scorePairs(query: string, documents: string[]): Promise<number[]> {
        if (documents.length === 0) return [];
        const queries = documents.map(() => query);
        const inputs = tokenizer(queries, {
          text_pair: documents,
          padding: true,
          truncation: true,
          max_length: 256,
        });
        const output = await model(inputs);
        const data = output.logits.data;
        const dims = output.logits.dims ?? [documents.length, 1];
        const numClasses = dims.length >= 2 ? (dims[dims.length - 1] ?? 1) : 1;

        const probs: number[] = [];
        for (let i = 0; i < documents.length; i++) {
          // Binary cross-encoders emit either 1 logit per pair or 2 logits ([neg, pos])
          const logit =
            numClasses >= 2
              ? Number(data[i * numClasses + 1] ?? 0) - Number(data[i * numClasses] ?? 0)
              : Number(data[i] ?? 0);
          probs.push(sigmoid(logit));
        }
        return probs;
      },
    };
  })().catch((err) => {
    cachedScorerPromise = undefined;
    throw err;
  });

  return cachedScorerPromise;
}

/**
 * Re-ranks up to `maxCandidates` top clusters using a local ONNX cross-encoder
 * (`Xenova/ms-marco-MiniLM-L-6-v2` by default, cached locally on first run).
 * Gracefully falls back to original order if the optional dependency or model
 * download is unavailable.
 */
export async function rerankClusters(
  query: string,
  clusters: ClusteredResult[],
  options: {
    modelId?: string;
    maxCandidates?: number;
    scorer?: RerankScorer;
  } = {},
): Promise<RerankResult> {
  const started = Date.now();
  if (clusters.length <= 1 || !query.trim()) {
    return { clusters, applied: false, durationMs: Date.now() - started };
  }

  const modelId =
    options.modelId?.trim() ||
    process.env.RESEARCH_MCP_RERANK_MODEL?.trim() ||
    DEFAULT_LOCAL_RERANK_MODEL;
  const maxCandidates = Math.min(options.maxCandidates ?? 25, clusters.length);

  try {
    const scorer = options.scorer ?? (await loadTransformersScorer(modelId));
    const head = clusters.slice(0, maxCandidates);
    const tail = clusters.slice(maxCandidates);

    const docs = head.map((c) => {
      const tags = c.primary.tags.slice(0, 6).join(", ");
      const summary = c.primary.summary.replace(/\s+/g, " ").trim().slice(0, 420);
      return `${c.primary.title}. ${summary}${tags ? ` [${tags}]` : ""}`;
    });

    const probs = await scorer.scorePairs(query.trim(), docs);
    if (probs.length !== head.length) {
      throw new Error(`Reranker returned ${probs.length} scores for ${head.length} candidates`);
    }

    const rescored = head.map((c, idx) => {
      const rawProb = Math.max(0, Math.min(1, probs[idx] ?? 0));
      const rerankScore = Math.round(rawProb * 100) / 100;
      // Blend semantic relevance strongly while preserving multi-source corroboration & freshness
      const blended = Math.round((c.score * 0.45 + rawProb * 5.0 + (c.isFreshGem ? 0.35 : 0)) * 100) / 100;
      return {
        ...c,
        rerankScore,
        score: blended,
      };
    });

    rescored.sort((a, b) => b.score - a.score);

    return {
      clusters: [...rescored, ...tail],
      applied: true,
      modelId: scorer.modelId,
      durationMs: Date.now() - started,
    };
  } catch (err) {
    return {
      clusters,
      applied: false,
      modelId,
      durationMs: Date.now() - started,
      warning: `Local reranker skipped: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

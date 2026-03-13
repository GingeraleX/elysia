import { chunk, EMBED_BATCH_SIZE } from "./chunk";
import type { EmbedDeps, EmbedOutcome, EmbeddableRecord } from "./types";

/**
 * Embed stage: texts in, vectors out, in batches the provider tolerates.
 *
 * A failed vectorizer does not fail ingestion — the records are still worth
 * storing because keyword/full-text search works without vectors. On failure the
 * stage substitutes zero vectors of the configured dimension and reports why,
 * which is the behaviour the socket handler used to implement inline.
 */
export async function embedRecords(
  records: readonly EmbeddableRecord[],
  deps: EmbedDeps
): Promise<EmbedOutcome> {
  const texts = records.map((record) => record.content || " ");
  if (texts.length === 0) {
    return { vectors: [], provider: deps.provider, model: deps.model };
  }

  try {
    const vectors: number[][] = [];
    for (const batch of chunk(texts, deps.batchSize ?? EMBED_BATCH_SIZE)) {
      const produced = await deps.embed(batch);
      if (produced.length !== batch.length) {
        throw new Error(
          `embedder returned ${produced.length} vectors for ${batch.length} texts`
        );
      }
      vectors.push(...produced);
      deps.onProgress?.(vectors.length, texts.length);
    }
    return { vectors, provider: deps.provider, model: deps.model };
  } catch (error) {
    return {
      vectors: zeroVectors(texts.length, deps.fallbackDimensions),
      provider: "none",
      model: "zero-vector-fallback",
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function zeroVectors(count: number, dimensions: number): number[][] {
  if (!Number.isInteger(dimensions) || dimensions < 1) {
    throw new RangeError(`fallback dimensions must be a positive integer, got ${dimensions}`);
  }
  return Array.from({ length: count }, () => new Array<number>(dimensions).fill(0));
}

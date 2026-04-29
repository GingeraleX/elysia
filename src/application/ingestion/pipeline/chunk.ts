/**
 * Chunking: the pure partitioning step shared by the embed and upsert stages.
 * Nothing here talks to a model or a store, so it is the cheapest part of the
 * pipeline to pin down with tests.
 */

/** Gemini's embedContent accepts at most 100 texts per request. */
export const EMBED_BATCH_SIZE = 100;

/** Weaviate's batch endpoint is happiest with a few hundred objects per call. */
export const UPSERT_BATCH_SIZE = 500;

export function chunk<T>(items: readonly T[], size: number): T[][] {
  if (!Number.isInteger(size) || size < 1) {
    throw new RangeError(`chunk size must be a positive integer, got ${size}`);
  }
  const batches: T[][] = [];
  for (let start = 0; start < items.length; start += size) {
    batches.push(items.slice(start, start + size));
  }
  return batches;
}

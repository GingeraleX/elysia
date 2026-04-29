import { chunk, UPSERT_BATCH_SIZE } from "./chunk";
import type { UpsertDeps, UpsertOutcome } from "./types";

/**
 * Upsert stage: hand objects to the store in batches and total what it accepted.
 * The store is a callback, so the stage never imports Weaviate and a test can
 * count exactly which batches arrived.
 */
export async function upsertObjects<T>(
  objects: readonly T[],
  deps: UpsertDeps<T>,
): Promise<UpsertOutcome> {
  let stored = 0;
  let attempted = 0;

  for (const batch of chunk(objects, deps.batchSize ?? UPSERT_BATCH_SIZE)) {
    attempted += batch.length;
    stored += await deps.persist(batch);
    deps.onProgress?.(attempted, objects.length);
  }

  return { stored, attempted };
}

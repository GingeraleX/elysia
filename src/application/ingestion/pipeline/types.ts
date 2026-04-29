/**
 * Ingestion pipeline seam.
 *
 * The stages after extraction (chunk → embed → upsert) used to live inline in the
 * WebSocket process-collection handler, which meant they could only be exercised
 * against a live Weaviate and a live embedding model. Each stage here takes the
 * capability it needs as a function, so the orchestration can be tested with fakes
 * and the production handler supplies the real transport.
 */

/** The only field the embed stage needs from an extracted record. */
export interface EmbeddableRecord {
  content?: string | null;
}

export interface EmbedDeps {
  /**
   * Embed one batch of texts. Called with at most `batchSize` texts per call, so
   * the caller does not have to own the batching.
   */
  embed(texts: string[]): Promise<number[][]>;
  /** Reported on success — recorded on the collection so retrieval knows what built the vectors. */
  provider: string;
  model: string;
  /** Dimension used when embedding fails and zero vectors are stored instead. */
  fallbackDimensions: number;
  batchSize?: number;
  onProgress?: (done: number, total: number) => void;
}

export interface EmbedOutcome {
  vectors: number[][];
  provider: string;
  model: string;
  /** Set when the vectorizer failed and zero vectors were substituted. */
  error?: string;
}

export interface UpsertDeps<T> {
  /** Persist one batch. Resolves to the number of objects the store accepted. */
  persist(batch: readonly T[]): Promise<number>;
  batchSize?: number;
  onProgress?: (done: number, total: number) => void;
}

export interface UpsertOutcome {
  /** Objects the store accepted. */
  stored: number;
  /** Objects handed to the store, whether or not they were accepted. */
  attempted: number;
}

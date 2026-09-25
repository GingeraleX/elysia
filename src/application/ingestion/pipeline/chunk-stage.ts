/**
 * Chunk stage: the pieces a record is stored and searched as.
 *
 * A record is one page of a document, and a page is far more than a question is
 * asked about. The stage cuts the records into the pieces a question can be
 * asked about, gives every piece its own embedding and hands them to the store.
 * Every piece says which record it came from, so a reader who is shown a piece
 * can be shown the document it belongs to.
 *
 * The stage owns the order of the three things it does — cut, embed, write —
 * and nothing else: the chunker is the domain's, the embedding is the embed
 * stage's, and the writing is the store's. The store is given as a port, so a
 * test can count exactly which chunks arrived without a database.
 */
import type {
  ChunkedRecord,
  ChunkPropertyValue,
} from "../../../domain/retrieval/chunked-collection";
import { chunkDocument } from "../../../domain/retrieval/document-chunks";
import { embedRecords } from "./embed-stage";

/** A record as the stage cuts it up. */
export interface ChunkableRecord {
  /** The uuid the record is stored under — the chunk's link back to it. */
  readonly id: string;
  /** The record's own text. */
  readonly content: string;
  /** The record's own properties, copied onto every chunk. */
  readonly properties: Readonly<Record<string, ChunkPropertyValue>>;
}

/** Where the chunks go. */
export interface ChunkStore {
  /** Make sure the collection's chunk class exists; resolves to its name. */
  ensureExists(collection: string): Promise<string>;
  /** Write the records' chunks; resolves to the number of chunks written. */
  write(collection: string, records: readonly ChunkedRecord[]): Promise<number>;
  /** Drop the collection's chunk class. */
  drop(collection: string): Promise<void>;
}

export interface ChunkStageDeps {
  /** The collection the records belong to. */
  readonly collection: string;
  /** Where the chunks go. */
  readonly store: ChunkStore;
  /** Embed one batch of chunk texts. */
  embed(texts: string[]): Promise<number[][]>;
  /** The vectorizer that made the embeddings. */
  readonly provider: string;
  /** The model that made the embeddings. */
  readonly model: string;
  /** The dimension used when the vectorizer fails. */
  readonly fallbackDimensions: number;
  /** Reported as the chunks are embedded. */
  readonly onProgress?: (done: number, total: number) => void;
}

export interface ChunkStageOutcome {
  /** Records that were cut into chunks. */
  readonly chunked: number;
  /** Chunks written. */
  readonly chunks: number;
}

/**
 * Cut records into chunks, embed the chunks and write them.
 *
 * A record with no text is not chunked at all, and a collection with no chunks
 * is not chunked either: the chunk class is not created until there is
 * something to put in it, because a retrieval that resolves to an empty chunk
 * class finds nothing at all.
 */
export async function chunkRecords(
  records: readonly ChunkableRecord[],
  deps: ChunkStageDeps,
): Promise<ChunkStageOutcome> {
  const cut = records
    .map((record) => ({ record, chunks: chunkDocument(record.content) }))
    .filter((entry) => entry.chunks.length > 0);
  if (cut.length === 0) return { chunked: 0, chunks: 0 };

  await deps.store.ensureExists(deps.collection);

  const texts = cut.flatMap((entry) => entry.chunks.map((chunk) => chunk.text));
  const embedding = await embedRecords(
    texts.map((text) => ({ content: text })),
    {
      embed: deps.embed,
      provider: deps.provider,
      model: deps.model,
      fallbackDimensions: deps.fallbackDimensions,
      onProgress: deps.onProgress,
    },
  );

  let cursor = 0;
  const chunked: ChunkedRecord[] = cut.map((entry) => ({
    id: entry.record.id,
    properties: entry.record.properties,
    chunks: entry.chunks.map((chunk) => ({ ...chunk, vector: embedding.vectors[cursor++] })),
  }));

  try {
    const written = await deps.store.write(deps.collection, chunked);
    return { chunked: chunked.length, chunks: written };
  } catch (error) {
    // The chunk class exists but holds nothing, and a retrieval that resolves to
    // an empty chunk class finds nothing at all. Dropping it leaves the
    // collection searchable through its own records.
    await deps.store.drop(deps.collection).catch(() => undefined);
    throw error;
  }
}

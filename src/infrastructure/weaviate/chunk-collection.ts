/**
 * The chunk collection — the class a collection's chunks live in.
 *
 * Upstream keeps a collection's chunks in a class of their own, named after the
 * collection they belong to, and links every chunk to the record it came from.
 * A question is then asked of the chunks, and the chunk that answers it is shown
 * with the record behind it.
 *
 * The class is created through the v3 client rather than through the REST
 * schema, because REST cannot declare a cross-reference: Weaviate 1.30 answers
 * `POST /v1/schema/{class}/references` with a 404 and ignores the `references`
 * array in a class body, so the only way to give the chunk class a link to its
 * parent is the v3 `collections.create`. Everything else about the class is the
 * collection's own shape — the same thirteen properties, so a filter compiled
 * against the collection applies to its chunks unchanged — plus the two
 * properties that carry the chunk's position.
 *
 * The link between a chunk and its record goes both ways, as it does upstream:
 * the chunk points at the record it was cut from (`fullDocument`), and the
 * record points at the chunks it was cut into (`isChunked`). The second half is
 * a reference property on the collection's own class, so it is added to that
 * class — and adding it twice is refused by the server, which is not a failure:
 * the property is already there, which is all the caller wanted.
 *
 * The chunk's link to its record is written as the record's plain uuid: the
 * batch path reads a uuid string as a reference to the class the reference
 * property points at, and the beacon spelling the client builds from
 * `Reference.to(uuid)` names no class at all, which the server rejects. The link
 * back is the other way round — it is written through the reference endpoint,
 * where the beacon is the only spelling there is, and it must name the chunk
 * class or the server cannot resolve it.
 */

import type { PropertyConfigCreate, WeaviateField } from "weaviate-client";
import {
  CHUNK_BACK_REFERENCE_PROPERTY,
  CHUNK_INDEX_PROPERTY,
  CHUNK_REFERENCE_PROPERTY,
  CHUNK_SPANS_PROPERTY,
  CHUNK_TEXT_PROPERTY,
  chunkedCollectionName,
  type ChunkedRecord,
  type ChunkWrite,
} from "../../domain/retrieval/chunked-collection";
import { DATA_CLASS_PROPERTIES } from "./data-class-schema";
import type { WeaviateQueryPort } from "./tenant-repository";

/**
 * How many chunks go into one write.
 *
 * Upstream's batch size (chunk.py, `insert_chunks`): the server is happier with
 * a small batch of chunks than with a large one, and a failed batch is a failed
 * batch of fifteen rather than of a thousand.
 */
const CHUNK_WRITE_BATCH_SIZE = 15;

/** One chunk, as it goes to the database. */
interface ChunkObject {
  readonly id: string;
  readonly properties: Record<string, WeaviateField>;
  readonly references: Record<string, string>;
  readonly vectors?: number[];
}

/** The link from a record to one of its chunks. */
interface ChunkLink {
  readonly parentId: string;
  readonly chunkId: string;
}

/**
 * The chunk class of one collection.
 *
 * The class is the collection's mirror with a link back: it carries the
 * collection's own properties so that a filter written against the collection
 * also holds for its chunks, and every chunk points at the record it came from
 * so that a hit can be shown with the record behind it.
 */
export class ChunkCollection {
  constructor(private readonly port: WeaviateQueryPort) {}

  /** Whether the collection has been chunked. */
  async isChunked(collection: string): Promise<boolean> {
    return this.port.retry(async () =>
      (await this.port.v3()).collections.exists(chunkedCollectionName(collection)),
    );
  }

  /**
   * Create the chunk class, unless it is already there.
   *
   * The class is created once and then left alone: re-creating it would drop
   * the chunks that are already in it. The collection's own link back to the
   * chunks is ensured on every call, because that is a property of the
   * collection's class rather than of the chunk class.
   */
  async ensureExists(collection: string): Promise<string> {
    const name = chunkedCollectionName(collection);
    if (!(await this.isChunked(collection))) {
      await this.port.retry(async () => {
        await (
          await this.port.v3()
        ).collections.create({
          name,
          description: `Chunks of ${collection}`,
          vectorizers: {
            name: "none",
            vectorizer: { name: "none", config: {} },
            vectorIndex: { name: "hnsw", config: {} },
          },
          properties: chunkClassProperties(),
          references: [{ name: CHUNK_REFERENCE_PROPERTY, targetCollection: collection }],
        });
      });
    }
    await this.ensureBackReference(collection, name);
    return name;
  }

  /**
   * Write records' chunks, and point the records back at them.
   *
   * Every chunk keeps the record's own properties — a filter on the collection's
   * category still holds for the chunk — and adds its own text, its position and
   * the span of the record's text it covers. The record's uuid is the chunk's
   * link back, so a hit on a chunk can be shown with the record behind it.
   *
   * Returns how many chunks were written.
   */
  async write(collection: string, records: readonly ChunkedRecord[]): Promise<number> {
    const name = chunkedCollectionName(collection);
    const objects: ChunkObject[] = [];
    const links: ChunkLink[] = [];

    for (const record of records) {
      for (const chunk of record.chunks) {
        const id = crypto.randomUUID();
        objects.push({
          id,
          properties: chunkProperties(record, chunk),
          references: { [CHUNK_REFERENCE_PROPERTY]: record.id },
          ...(chunk.vector ? { vectors: [...chunk.vector] } : {}),
        });
        links.push({ parentId: record.id, chunkId: id });
      }
    }
    if (objects.length === 0) return 0;

    for (let start = 0; start < objects.length; start += CHUNK_WRITE_BATCH_SIZE) {
      const batch = objects.slice(start, start + CHUNK_WRITE_BATCH_SIZE);
      const result = await this.port.retry(async () => {
        const target = (await this.port.v3()).collections.get(name);
        return target.data.insertMany(batch);
      });
      if (result.hasErrors) {
        throw new Error(describeFailure(result.errors));
      }
    }

    await this.linkRecordsToChunks(collection, name, links);
    return objects.length;
  }

  /** Drop the chunk class, with the collection it belongs to. */
  async drop(collection: string): Promise<void> {
    const name = chunkedCollectionName(collection);
    if (!(await this.isChunked(collection))) return;
    await this.port.retry(async () => {
      await (await this.port.v3()).collections.delete(name);
    });
  }

  /**
   * Give the collection a link back to its chunks.
   *
   * Upstream's `isChunked` reference (chunk.py 214): the record points at the
   * chunks it was cut into. The server refuses to add the property twice, and
   * that refusal is swallowed — the property is already there, which is what the
   * caller asked for.
   */
  private async ensureBackReference(collection: string, chunkClass: string): Promise<void> {
    try {
      await this.port.retry(async () => {
        const target = (await this.port.v3()).collections.get(collection);
        await target.config.addReference({
          name: CHUNK_BACK_REFERENCE_PROPERTY,
          targetCollection: chunkClass,
        });
      });
    } catch (error) {
      if (!isAlreadyThere(error)) throw error;
    }
  }

  /**
   * Point every record at the chunks it was split into.
   *
   * The link is written after both of its ends exist — the chunk needs the
   * record, and the record needs the chunk — and the beacon names the chunk
   * class, because a reference that names no class is one the server cannot
   * resolve.
   */
  private async linkRecordsToChunks(
    collection: string,
    chunkClass: string,
    links: readonly ChunkLink[],
  ): Promise<void> {
    if (links.length === 0) return;
    for (let start = 0; start < links.length; start += CHUNK_WRITE_BATCH_SIZE) {
      const batch = links.slice(start, start + CHUNK_WRITE_BATCH_SIZE);
      await this.port.retry(async () => {
        const target = (await this.port.v3()).collections.get(collection);
        const result = await target.data.referenceAddMany(
          batch.map((link) => ({
            fromUuid: link.parentId,
            fromProperty: CHUNK_BACK_REFERENCE_PROPERTY,
            to: { targetCollection: chunkClass, uuids: link.chunkId },
          })),
        );
        if (result.hasErrors) {
          throw new Error(describeFailure(result.errors));
        }
      });
    }
  }
}

/**
 * The chunk class's properties.
 *
 * The collection's own properties first, so a filter compiled against the
 * collection's schema applies to its chunks unchanged, then the chunk's own:
 * where it sits in the record and which span of the record's text it covers.
 */
function chunkClassProperties(): PropertyConfigCreate<undefined>[] {
  return [
    ...DATA_CLASS_PROPERTIES.map((property) => ({
      name: property.name,
      dataType: property.dataType[0],
    })),
    { name: CHUNK_INDEX_PROPERTY, dataType: "int" },
    { name: CHUNK_SPANS_PROPERTY, dataType: "int[]" },
  ];
}

/** One chunk's own properties: the record's, with the chunk's own on top. */
function chunkProperties(record: ChunkedRecord, chunk: ChunkWrite): Record<string, WeaviateField> {
  return {
    ...record.properties,
    [CHUNK_TEXT_PROPERTY]: chunk.text,
    [CHUNK_INDEX_PROPERTY]: chunk.index,
    [CHUNK_SPANS_PROPERTY]: [chunk.start, chunk.end],
  };
}

/** What the server said about a write that did not fully succeed. */
function describeFailure(errors: Record<number, { readonly message: string }>): string {
  const messages = Object.values(errors).map((error) => error.message);
  return messages.length > 0
    ? `the chunk write failed: ${messages.join("; ")}`
    : "the chunk write failed";
}

/**
 * Whether the server refused because the thing is already there.
 *
 * The server words this refusal in two ways: "already exists" for a property
 * the class already carries, and "already in use or provided multiple times"
 * for a reference property that is already on it. Both mean the same thing to
 * the caller — the property it asked for is there — so both are swallowed. Only
 * the first was recognised, so a second ingestion into a collection that had
 * already been chunked failed on the duplicate reference instead of moving on.
 */
function isAlreadyThere(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /already exists|already in use/i.test(message);
}

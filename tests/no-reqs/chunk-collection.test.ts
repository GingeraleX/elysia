/**
 * The chunk collection — the class a collection's chunks live in.
 *
 * Upstream keeps a collection's chunks in a class of their own, named after the
 * collection they belong to, and links every chunk to the record it came from.
 * A question is then asked of the chunks, and the chunk that answers it is shown
 * with the record behind it.
 *
 * These cases drive the class through its port, so the module that talks to
 * Weaviate is exercised without a cluster: the fake client records the classes
 * it was asked to create, the batches it was asked to write, the references it
 * was asked to add and the classes it was asked to drop, and answers with what a
 * database would have answered.
 */
import { describe, expect, it } from "bun:test";
import { ChunkCollection } from "../../src/infrastructure/weaviate/chunk-collection";
import { DATA_CLASS_PROPERTIES } from "../../src/infrastructure/weaviate/data-class-schema";
import {
  CHUNK_BACK_REFERENCE_PROPERTY,
  CHUNK_INDEX_PROPERTY,
  CHUNK_REFERENCE_PROPERTY,
  CHUNK_SPANS_PROPERTY,
  CHUNK_TEXT_PROPERTY,
  chunkedCollectionName,
} from "../../src/domain/retrieval/chunked-collection";
import type { WeaviateQueryPort } from "../../src/infrastructure/weaviate/tenant-repository";

/** The class the fake client was asked to create. */
interface RecordedClass {
  readonly name: string;
  readonly properties: readonly { readonly name: string; readonly dataType: string }[];
  readonly references: readonly { readonly name: string; readonly targetCollection: string }[];
}

/** The batch the fake client was asked to write. */
interface RecordedBatch {
  readonly collection: string;
  readonly objects: readonly {
    readonly id?: string;
    readonly properties?: Record<string, unknown>;
    readonly references?: Record<string, unknown>;
    readonly vectors?: number[];
  }[];
}

/** The reference property the fake client was asked to add to a class. */
interface RecordedReference {
  readonly collection: string;
  readonly name: string;
  readonly targetCollection: string;
}

/** The link the fake client was asked to write from a record to its chunks. */
interface RecordedLink {
  readonly collection: string;
  readonly fromUuid: string;
  readonly fromProperty: string;
  readonly toUuid: string;
  readonly toCollection: string;
}

/** What the fake client knows and remembers. */
interface FakeState {
  readonly classes: Set<string>;
  readonly created: RecordedClass[];
  readonly dropped: string[];
  readonly batches: RecordedBatch[];
  readonly references: RecordedReference[];
  readonly links: RecordedLink[];
  /** Whether the next write comes back with an error. */
  writeFails: boolean;
}

/** A reference the fake client was asked to write, in the client's own shape. */
interface FakeReference {
  readonly uuids?: string | string[];
  readonly targetCollection: string;
}

/** The client the fake port hands out. */
function fakePort(state: FakeState): WeaviateQueryPort {
  const client = {
    collections: {
      exists: async (name: string): Promise<boolean> => state.classes.has(name),
      create: async (config: {
        name: string;
        properties?: { name: string; dataType: string }[];
        references?: { name: string; targetCollection: string }[];
      }): Promise<unknown> => {
        state.created.push({
          name: config.name,
          properties: config.properties ?? [],
          references: config.references ?? [],
        });
        state.classes.add(config.name);
        return {};
      },
      delete: async (name: string): Promise<void> => {
        state.dropped.push(name);
        state.classes.delete(name);
      },
      get: (name: string) => ({
        config: {
          addReference: async (reference: {
            name: string;
            targetCollection: string;
          }): Promise<void> => {
            const known = state.references.some(
              (entry) => entry.collection === name && entry.name === reference.name,
            );
            if (known) throw new Error("reference already exists");
            state.references.push({ collection: name, ...reference });
          },
        },
        data: {
          insertMany: async (
            objects: RecordedBatch["objects"],
          ): Promise<{ hasErrors: boolean; errors: Record<number, { message: string }> }> => {
            state.batches.push({ collection: name, objects });
            return state.writeFails
              ? { hasErrors: true, errors: { 0: { message: "the write failed" } } }
              : { hasErrors: false, errors: {} };
          },
          referenceAddMany: async (
            refs: readonly {
              fromUuid: string;
              fromProperty: string;
              to: FakeReference;
            }[],
          ): Promise<{ hasErrors: boolean; errors: Record<number, { message: string }> }> => {
            for (const ref of refs) {
              const uuids = Array.isArray(ref.to.uuids) ? ref.to.uuids : [ref.to.uuids ?? ""];
              state.links.push({
                collection: name,
                fromUuid: ref.fromUuid,
                fromProperty: ref.fromProperty,
                toUuid: uuids[0] ?? "",
                toCollection: ref.to.targetCollection,
              });
            }
            return { hasErrors: false, errors: {} };
          },
        },
      }),
    },
  };
  return {
    v3: async () => client as never,
    retry: async <T>(fn: () => Promise<T>): Promise<T> => fn(),
  };
}

/** A client that remembers nothing yet. */
function emptyState(): FakeState {
  return {
    classes: new Set<string>(),
    created: [],
    dropped: [],
    batches: [],
    references: [],
    links: [],
    writeFails: false,
  };
}

/** The parent's own properties, as the ingestion would have written them. */
const PARENT_PROPERTIES = {
  content: "the whole document",
  category: "Report",
  tenant_id: "tenant-1",
};

/** One record with one chunk, as the ingestion hands it over. */
function record(id: string, text = "the first chunk") {
  return {
    id,
    properties: PARENT_PROPERTIES,
    chunks: [{ index: 0, text, start: 0, end: text.length }],
  };
}

describe("the chunk collection", () => {
  it("puts a collection's chunks in a class of their own", async () => {
    const state = emptyState();
    await new ChunkCollection(fakePort(state)).ensureExists("Orders");

    expect(state.created).toHaveLength(1);
    expect(state.created[0]?.name).toBe(chunkedCollectionName("Orders"));
  });

  it("gives the chunk class the collection's own properties", async () => {
    const state = emptyState();
    await new ChunkCollection(fakePort(state)).ensureExists("Orders");

    const names = (state.created[0]?.properties ?? []).map((property) => property.name);
    for (const property of DATA_CLASS_PROPERTIES) {
      expect(names).toContain(property.name);
    }
  });

  it("gives the chunk class the chunk's own properties", async () => {
    const state = emptyState();
    await new ChunkCollection(fakePort(state)).ensureExists("Orders");

    const names = (state.created[0]?.properties ?? []).map((property) => property.name);
    expect(names).toContain(CHUNK_INDEX_PROPERTY);
    expect(names).toContain(CHUNK_SPANS_PROPERTY);
  });

  it("points every chunk at the record it came from", async () => {
    const state = emptyState();
    await new ChunkCollection(fakePort(state)).ensureExists("Orders");

    expect(state.created[0]?.references).toEqual([
      { name: CHUNK_REFERENCE_PROPERTY, targetCollection: "Orders" },
    ]);
  });

  it("creates the chunk class once", async () => {
    const state = emptyState();
    state.classes.add(chunkedCollectionName("Orders"));
    await new ChunkCollection(fakePort(state)).ensureExists("Orders");

    expect(state.created).toHaveLength(0);
  });

  it("says whether a collection has been chunked", async () => {
    const state = emptyState();
    state.classes.add(chunkedCollectionName("Orders"));
    const chunks = new ChunkCollection(fakePort(state));

    expect(await chunks.isChunked("Orders")).toBe(true);
    expect(await chunks.isChunked("Invoices")).toBe(false);
  });

  it("gives the collection a link back to its chunks", async () => {
    const state = emptyState();
    await new ChunkCollection(fakePort(state)).ensureExists("Orders");

    expect(state.references).toEqual([
      {
        collection: "Orders",
        name: CHUNK_BACK_REFERENCE_PROPERTY,
        targetCollection: chunkedCollectionName("Orders"),
      },
    ]);
  });

  it("does not fail when the collection already has the link back", async () => {
    const state = emptyState();
    const chunks = new ChunkCollection(fakePort(state));
    await chunks.ensureExists("Orders");

    // The second call is what a re-ingestion does; the server refuses to add the
    // property twice, and that refusal is not a failure of the ingestion.
    await chunks.ensureExists("Orders");

    expect(state.references).toHaveLength(1);
  });

  it("writes a record's chunks into the chunk class", async () => {
    const state = emptyState();
    await new ChunkCollection(fakePort(state)).write("Orders", [record("parent-uuid")]);

    expect(state.batches).toHaveLength(1);
    expect(state.batches[0]?.collection).toBe(chunkedCollectionName("Orders"));
    expect(state.batches[0]?.objects).toHaveLength(1);
  });

  it("gives every chunk the uuid of the record it came from", async () => {
    const state = emptyState();
    await new ChunkCollection(fakePort(state)).write("Orders", [record("parent-uuid")]);

    const chunk = state.batches[0]?.objects[0];
    expect(chunk?.references?.[CHUNK_REFERENCE_PROPERTY]).toBe("parent-uuid");
  });

  it("gives every chunk its own text, position and span", async () => {
    const state = emptyState();
    await new ChunkCollection(fakePort(state)).write("Orders", [
      {
        id: "parent-uuid",
        properties: PARENT_PROPERTIES,
        chunks: [{ index: 2, text: "the third chunk", start: 40, end: 55 }],
      },
    ]);

    const properties = state.batches[0]?.objects[0]?.properties ?? {};
    expect(properties[CHUNK_TEXT_PROPERTY]).toBe("the third chunk");
    expect(properties[CHUNK_INDEX_PROPERTY]).toBe(2);
    expect(properties[CHUNK_SPANS_PROPERTY]).toEqual([40, 55]);
  });

  it("keeps the record's own properties on the chunk", async () => {
    const state = emptyState();
    await new ChunkCollection(fakePort(state)).write("Orders", [record("parent-uuid")]);

    const properties = state.batches[0]?.objects[0]?.properties ?? {};
    expect(properties["category"]).toBe("Report");
    expect(properties["tenant_id"]).toBe("tenant-1");
  });

  it("gives every chunk its own vector", async () => {
    const state = emptyState();
    await new ChunkCollection(fakePort(state)).write("Orders", [
      {
        id: "parent-uuid",
        properties: PARENT_PROPERTIES,
        chunks: [{ index: 0, text: "the first chunk", start: 0, end: 15, vector: [0.1, 0.2] }],
      },
    ]);

    expect(state.batches[0]?.objects[0]?.vectors).toEqual([0.1, 0.2]);
  });

  it("writes the chunks of every record in one batch", async () => {
    const state = emptyState();
    await new ChunkCollection(fakePort(state)).write("Orders", [
      record("parent-1"),
      record("parent-2"),
    ]);

    expect(state.batches).toHaveLength(1);
    expect(state.batches[0]?.objects).toHaveLength(2);
  });

  it("writes at most fifteen chunks at a time", async () => {
    const state = emptyState();
    const records = Array.from({ length: 16 }, (_, index) => record(`parent-${index}`));

    await new ChunkCollection(fakePort(state)).write("Orders", records);

    expect(state.batches.map((batch) => batch.objects.length)).toEqual([15, 1]);
  });

  it("links the record back to the chunks it was split into", async () => {
    const state = emptyState();
    await new ChunkCollection(fakePort(state)).write("Orders", [record("parent-uuid")]);

    const link = state.links[0];
    expect(link?.collection).toBe("Orders");
    expect(link?.fromUuid).toBe("parent-uuid");
    expect(link?.fromProperty).toBe(CHUNK_BACK_REFERENCE_PROPERTY);
    expect(link?.toCollection).toBe(chunkedCollectionName("Orders"));
    expect(link?.toUuid).toBe(state.batches[0]?.objects[0]?.id);
  });

  it("says how many chunks it wrote", async () => {
    const state = emptyState();
    const written = await new ChunkCollection(fakePort(state)).write("Orders", [
      record("parent-1"),
      record("parent-2"),
    ]);

    expect(written).toBe(2);
  });

  it("writes nothing for a record that has no chunks", async () => {
    const state = emptyState();
    await new ChunkCollection(fakePort(state)).write("Orders", [
      { id: "parent-uuid", properties: PARENT_PROPERTIES, chunks: [] },
    ]);

    expect(state.batches).toHaveLength(0);
    expect(state.links).toHaveLength(0);
  });

  it("says so when a write fails", async () => {
    const state = emptyState();
    state.writeFails = true;

    await expect(
      new ChunkCollection(fakePort(state)).write("Orders", [record("parent-uuid")]),
    ).rejects.toThrow(/the write failed/);
  });

  it("drops the chunk class with its parent", async () => {
    const state = emptyState();
    state.classes.add(chunkedCollectionName("Orders"));
    await new ChunkCollection(fakePort(state)).drop("Orders");

    expect(state.dropped).toEqual([chunkedCollectionName("Orders")]);
  });

  it("drops nothing when the collection was never chunked", async () => {
    const state = emptyState();
    await new ChunkCollection(fakePort(state)).drop("Orders");

    expect(state.dropped).toHaveLength(0);
  });
});

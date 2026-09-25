/**
 * Deleting a collection's class.
 *
 * A collection that has been chunked has two classes: its own and the one its
 * chunks live in. Deleting one of them and leaving the other behind is what an
 * orphan is, so the chunk class is dropped with the class it belongs to — and
 * dropped first, because it is the class that points at the other one.
 */
import { describe, expect, it } from "bun:test";
import { CollectionData } from "../../src/infrastructure/weaviate/collection-data";
import { chunkedCollectionName } from "../../src/domain/retrieval/chunked-collection";
import type { WeaviateQueryPort } from "../../src/infrastructure/weaviate/tenant-repository";

/** What the fake client was asked to drop, in order. */
interface FakeState {
  readonly dropped: string[];
  readonly classes: Set<string>;
}

/** The client the fake port hands out. */
function fakePort(state: FakeState): WeaviateQueryPort {
  const client = {
    collections: {
      exists: async (name: string): Promise<boolean> => state.classes.has(name),
      delete: async (name: string): Promise<void> => {
        state.dropped.push(name);
        state.classes.delete(name);
      },
      get: () => ({ data: {} }),
    },
  };
  return {
    v3: async () => client as never,
    retry: async <T>(fn: () => Promise<T>): Promise<T> => fn(),
  };
}

describe("deleting a collection's class", () => {
  it("drops the chunk class with it", async () => {
    const state: FakeState = { dropped: [], classes: new Set([chunkedCollectionName("Orders")]) };

    await new CollectionData(fakePort(state)).deleteWeaviateClass("Orders");

    expect(state.dropped).toEqual([chunkedCollectionName("Orders"), "Orders"]);
  });

  it("leaves a class that was never chunked alone", async () => {
    const state: FakeState = { dropped: [], classes: new Set() };

    await new CollectionData(fakePort(state)).deleteWeaviateClass("Orders");

    expect(state.dropped).toEqual(["Orders"]);
  });
});

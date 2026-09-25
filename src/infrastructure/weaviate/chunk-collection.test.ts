import { describe, expect, it } from "bun:test";
import type { WeaviateClient as V3Client } from "weaviate-client";
import { chunkedCollectionName } from "../../domain/retrieval/chunked-collection";
import { ChunkCollection } from "./chunk-collection";

/** Weaviate's own wording for a reference property that is already on the class. */
const ALREADY_THERE =
  'The request to Weaviate failed with status code: 422 and message: {"error":[{"message":"class \\"Arcanode_Studio\\": conflict for property \\"isChunked\\": already in use or provided multiple times"}]}';

function fakePort(options: { exists: boolean; addReference?: () => Promise<void> }) {
  const created: string[] = [];
  const v3 = {
    collections: {
      exists: async () => options.exists,
      create: async ({ name }: { name: string }) => {
        created.push(name);
      },
      get: () => ({
        config: {
          addReference: async () => {
            if (options.addReference) await options.addReference();
          },
        },
      }),
    },
  };
  return {
    created,
    port: {
      // type-suppression-ok: the double speaks the three calls the chunker makes, not the whole client
      v3: async () => v3 as unknown as V3Client,
      retry: async <T>(fn: () => Promise<T>) => fn(),
    },
  };
}

describe("the chunk collection's back reference", () => {
  it("adds the reference when the collection does not have it yet", async () => {
    const { port, created } = fakePort({ exists: false });
    const chunks = new ChunkCollection(port);

    await expect(chunks.ensureExists("Arcanode_Studio")).resolves.toBe(
      chunkedCollectionName("Arcanode_Studio"),
    );
    expect(created).toEqual([chunkedCollectionName("Arcanode_Studio")]);
  });

  it("accepts the refusal of a reference that is already there", async () => {
    const { port } = fakePort({
      exists: true,
      addReference: async () => {
        throw new Error(ALREADY_THERE);
      },
    });
    const chunks = new ChunkCollection(port);

    await expect(chunks.ensureExists("Arcanode_Studio")).resolves.toBe(
      chunkedCollectionName("Arcanode_Studio"),
    );
  });

  it("still fails on a refusal that is not about the reference being there", async () => {
    const { port } = fakePort({
      exists: true,
      addReference: async () => {
        throw new Error("The request to Weaviate failed with status code: 500");
      },
    });
    const chunks = new ChunkCollection(port);

    await expect(chunks.ensureExists("Arcanode_Studio")).rejects.toThrow("500");
  });
});

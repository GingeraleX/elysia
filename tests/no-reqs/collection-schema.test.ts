/**
 * The live schema of a tenant's collection — the properties it has, and their
 * types.
 *
 * A model cannot filter on a property it does not know exists, and a filter
 * cannot be compiled against a schema that is remembered rather than read: the
 * tenant's collections change under a running turn. So the schema is read from
 * the database, for this turn, and this is the read that does it.
 *
 * The read is driven through its port, so no cluster is needed: the fake client
 * answers with a schema and the cases pin what the app makes of it.
 */
import { describe, expect, it } from "bun:test";
import { CollectionSchema } from "../../src/infrastructure/weaviate/collection-schema";
import type { WeaviateQueryPort } from "../../src/infrastructure/weaviate/tenant-repository";

/** A property as the client describes it. */
interface FakeProperty {
  name: string;
  dataType: string;
}

/** A client that answers with one schema, or refuses to. */
function fakePort(properties: FakeProperty[], refuse = false): WeaviateQueryPort {
  const client = {
    collections: {
      get: (_name: string) => ({
        config: {
          get: async () => {
            if (refuse) throw new Error("the collection is gone");
            return { properties };
          },
        },
      }),
    },
  };
  return {
    v3: async () => client as never,
    retry: async <T>(fn: () => Promise<T>) => fn(),
  };
}

describe("the live schema of a collection", () => {
  it("reads the properties and their types", async () => {
    const schema = new CollectionSchema(
      fakePort([
        { name: "status", dataType: "text" },
        { name: "primary_value", dataType: "number" },
        { name: "created", dataType: "date" },
      ]),
    );

    expect(await schema.propertyTypes("Orders")).toEqual({
      status: "text",
      primary_value: "number",
      created: "date",
    });
  });

  it("keeps a list property a list", async () => {
    const schema = new CollectionSchema(
      fakePort([
        { name: "keywords", dataType: "text[]" },
        { name: "counts", dataType: "int[]" },
      ]),
    );

    expect(await schema.propertyTypes("Orders")).toEqual({
      keywords: "text[]",
      counts: "int[]",
    });
  });

  it("leaves out a property whose type it does not know, rather than guessing one", async () => {
    const schema = new CollectionSchema(
      fakePort([
        { name: "status", dataType: "text" },
        { name: "shape", dataType: "object" },
      ]),
    );

    expect(await schema.propertyTypes("Orders")).toEqual({ status: "text" });
  });

  it("has no properties when the collection cannot be read", async () => {
    const schema = new CollectionSchema(fakePort([], true));

    expect(await schema.propertyTypes("Orders")).toEqual({});
  });
});

/**
 * `WeaviateService.initializeSchema()` against a fake v3 client.
 *
 * The schema pass is where the two clients differ most, and until now the only way
 * to exercise it was a live Weaviate: it read the schema, compared tokenization,
 * exported, dropped, recreated and reimported objects. Everything it touches is a
 * member of the v3 client, so the connection module is mocked and the client double
 * below exposes exactly the v3 surface the pass uses:
 *
 *   collections.listAll()                  (v2: schema.getter().do())
 *   collections.createFromSchema(def)      (v2: schema.classCreator()...do())
 *   collections.delete(name)               (v2: schema.classDeleter()...do())
 *   collections.get(name).query...         (v2: data.getter() / graphql.get())
 *   collections.get(name).data.insert({id}) (v2: data.creator().withId()...do())
 *   collections.get(name).config.addProperty (v2: schema.propertyCreator()...do())
 *
 * A pass written against the old shape fails here with "is not a function" rather
 * than passing, because the double has no `schema`, `data`, `batch` or `graphql`
 * member at the top level. Both the migration and the binding proof live in that.
 */
import { afterAll, beforeEach, describe, expect, it, mock } from "bun:test";
import { WEAVIATE_CLASSES } from "../../src/infrastructure/weaviate/schemas";
import { defined } from "../support/narrow";

interface FakeProperty {
  name: string;
  dataType: string[];
  tokenization?: string;
}

/** What v3's `collections.listAll()` describes: `name`, not v2's `class`. */
interface FakeClassConfig {
  name: string;
  description?: string;
  properties: FakeProperty[];
}

interface FakeObject {
  uuid: string;
  properties: Record<string, unknown>;
}

const created: {
  class: string;
  description?: string;
  vectorizer: string;
  vectorIndexType: string;
  properties: unknown[];
}[] = [];
const deleted: string[] = [];
const addedProperties: { className: string; property: Record<string, unknown> }[] = [];
const inserted: { className: string; id: string; properties: Record<string, unknown> }[] = [];
const fetched: { className: string; limit: number; after?: string }[] = [];

let classes = new Map<string, FakeClassConfig>();
let objects = new Map<string, FakeObject[]>();
let listAllCalls = 0;

const client = {
  collections: {
    listAll: async () => {
      listAllCalls += 1;
      return [...classes.values()];
    },
    createFromSchema: async (definition: {
      class: string;
      description?: string;
      vectorizer: string;
      vectorIndexType: string;
      properties: unknown[];
    }) => {
      created.push(definition);
      return { name: definition.class };
    },
    delete: async (name: string) => {
      deleted.push(name);
    },
    get: (name: string) => ({
      query: {
        fetchObjects: async ({ limit, after }: { limit: number; after?: string }) => {
          fetched.push({ className: name, limit, ...(after ? { after } : {}) });
          const all = objects.get(name) ?? [];
          const start = after ? all.findIndex((item) => item.uuid === after) + 1 : 0;
          return { objects: all.slice(start, start + limit) };
        },
      },
      data: {
        insert: async ({ id, properties }: { id: string; properties: Record<string, unknown> }) => {
          inserted.push({ className: name, id, properties });
          return id;
        },
      },
      config: {
        addProperty: async (property: Record<string, unknown>) => {
          addedProperties.push({ className: name, property });
        },
      },
    }),
  },
};

void mock.module("../../src/infrastructure/weaviate/client-v3", () => ({
  connectWeaviateV3: async () => client,
  probeWeaviateGrpc: async () => ({ ready: true }),
}));

const { WeaviateService } = await import("../../src/infrastructure/weaviate/service");

const originalFetch = globalThis.fetch;

beforeEach(() => {
  created.length = 0;
  deleted.length = 0;
  addedProperties.length = 0;
  inserted.length = 0;
  fetched.length = 0;
  listAllCalls = 0;
  classes = new Map();
  objects = new Map();
  // The readiness poll is the only HTTP call in this pass; answer it.
  globalThis.fetch = (async (_input: RequestInfo | URL, _init?: RequestInit) =>
    new Response("{}", { status: 200 })) as typeof fetch;
});

afterAll(() => {
  globalThis.fetch = originalFetch;
});

/** Every declared class, already present and exactly as declared. */
function upToDateExcept(
  overrides: Record<string, FakeClassConfig> = {},
): Map<string, FakeClassConfig> {
  const map = new Map<string, FakeClassConfig>();
  for (const definition of Object.values(WEAVIATE_CLASSES)) {
    map.set(definition.name, {
      name: definition.name,
      description: definition.description,
      properties: definition.properties.map((property) => ({
        name: property.name,
        dataType: [...property.dataType],
        ...(property.tokenization ? { tokenization: property.tokenization } : {}),
      })),
    });
  }
  for (const [name, config] of Object.entries(overrides)) map.set(name, config);
  return map;
}

const initialize = () => new WeaviateService("http://weaviate.test:8080").initializeSchema();

describe("initializeSchema", () => {
  it("creates every declared class when Weaviate is empty", async () => {
    await initialize();

    expect(listAllCalls).toBe(1);
    expect(created).toHaveLength(Object.keys(WEAVIATE_CLASSES).length);
    expect(created.map((config) => config.class).sort()).toEqual(
      Object.values(WEAVIATE_CLASSES)
        .map((definition) => definition.name)
        .sort(),
    );
    expect(deleted).toEqual([]);
    expect(addedProperties).toEqual([]);
  });

  it("declares the tenant class exactly as the table does", async () => {
    await initialize();

    const tenant = created.find((config) => config.class === "Tenant");
    expect(tenant).toEqual({
      class: "Tenant",
      description: "Tenant/Organization",
      vectorizer: "none",
      vectorIndexType: "hnsw",
      properties: defined(WEAVIATE_CLASSES.TENANT).properties,
    });
  });

  it("leaves a class that already matches completely alone", async () => {
    classes = upToDateExcept();

    await initialize();

    expect(created).toEqual([]);
    expect(deleted).toEqual([]);
    expect(addedProperties).toEqual([]);
    expect(fetched).toEqual([]);
    expect(inserted).toEqual([]);
  });

  it("adds only the properties a class is missing", async () => {
    classes = upToDateExcept({
      Tenant: {
        name: "Tenant",
        description: "Tenant/Organization",
        properties: [
          { name: "uuid", dataType: ["text"], tokenization: "field" },
          { name: "name", dataType: ["text"], tokenization: "word" },
        ],
      },
    });

    await initialize();

    expect(created).toEqual([]);
    // `dataType` is a single value here, not an array: that is the v3 property
    // API, and the reason the table declares a one-element tuple.
    expect(addedProperties).toEqual([
      {
        className: "Tenant",
        property: {
          name: "owner_user_id",
          dataType: "text",
          tokenization: "field",
          description: "Owner user ID from PostgreSQL",
        },
      },
      { className: "Tenant", property: { name: "created_at", dataType: "date" } },
    ]);
  });

  it("rebuilds a class whose filterable text property lost its tokenization", async () => {
    const misTokenized = (name: string): FakeProperty => ({
      name,
      dataType: name === "created_at" ? ["date"] : ["text"],
      // The exact defect the migration exists for: word tokenization on an id.
      ...(name === "created_at" ? {} : { tokenization: "word" }),
    });
    classes = upToDateExcept({
      Tenant: {
        name: "Tenant",
        description: "Tenant/Organization",
        properties: ["uuid", "name", "owner_user_id", "created_at"].map(misTokenized),
      },
    });
    objects.set("Tenant", [
      { uuid: "uuid-1", properties: { uuid: "t1", name: "Acme" } },
      { uuid: "uuid-2", properties: { uuid: "t2", name: "Globex" } },
    ]);

    await initialize();

    expect(fetched).toEqual([{ className: "Tenant", limit: 100 }]);
    expect(deleted).toEqual(["Tenant"]);
    expect(created.map((config) => config.class)).toEqual(["Tenant"]);
    // Reimport keeps the original Weaviate id: `data.insert({ id, properties })`.
    expect(inserted).toEqual([
      { className: "Tenant", id: "uuid-1", properties: { uuid: "t1", name: "Acme" } },
      { className: "Tenant", id: "uuid-2", properties: { uuid: "t2", name: "Globex" } },
    ]);
    expect(addedProperties).toEqual([]);
  });

  it("pages through a large class instead of dropping objects on rebuild", async () => {
    classes = upToDateExcept({
      Role: {
        name: "Role",
        description: "RBAC Role",
        properties: [{ name: "uuid", dataType: ["text"] }],
      },
    });
    objects.set(
      "Role",
      Array.from({ length: 150 }, (_, index) => ({
        uuid: `uuid-${index}`,
        properties: { uuid: `r${index}` },
      })),
    );

    await initialize();

    expect(fetched).toEqual([
      { className: "Role", limit: 100 },
      { className: "Role", limit: 100, after: "uuid-99" },
    ]);
    expect(inserted).toHaveLength(150);
    expect(defined(inserted[0]).id).toBe("uuid-0");
    expect(defined(inserted[149]).id).toBe("uuid-149");
  });

  it("routes readiness through the connection module", async () => {
    // The readiness loop moved to weaviate/connection.ts; this is the wiring
    // proof that the service still calls it instead of talking to Weaviate
    // itself. One attempt and no delay, so the failure is immediate.
    const readyStub = globalThis.fetch;
    globalThis.fetch = (async (_input: RequestInfo | URL, _init?: RequestInit) =>
      new Response("down", { status: 503 })) as typeof fetch;
    try {
      const service = new WeaviateService("http://weaviate.test:8080");
      await expect(service.waitForWeaviate(1, 0)).rejects.toThrow(
        "Weaviate did not become ready after 1 attempts (0ms)",
      );
    } finally {
      globalThis.fetch = readyStub;
    }
  });

  it("treats a missing class as a create, not a rebuild", async () => {
    // Everything except Tenant, which is therefore created rather than migrated.
    classes = upToDateExcept();
    classes.delete("Tenant");

    await initialize();

    expect(created.map((config) => config.class)).toEqual(["Tenant"]);
    expect(deleted).toEqual([]);
  });
});

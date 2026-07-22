/**
 * `needsTokenizationFix` — the one decision inside the schema pass that is not
 * bookkeeping: does this class have to be dropped and rebuilt, or can it be
 * left alone?
 *
 * Getting it wrong in either direction is expensive. A false negative leaves a
 * filterable property tokenized by the wrong analyzer forever (Weaviate cannot
 * alter tokenization in place). A false positive drops and recreates a class
 * that was fine, exporting and re-importing every object it holds.
 *
 * The orchestration itself (create / migrate / add-property) is covered through
 * the service in schema-initialization.test.ts; this file pins the rule.
 */
import { describe, expect, it } from "bun:test";
import {
  ensureClassUpToDate,
  needsTokenizationFix,
} from "../../src/infrastructure/weaviate/schema-pass";
import type {
  ClassUpgradeClient,
  SchemaCollectionInfo,
} from "../../src/infrastructure/weaviate/schema-pass";
import type { ClassDefinition, ClassProperty } from "../../src/infrastructure/weaviate/schemas";

const existing = (properties: SchemaCollectionInfo["properties"]): SchemaCollectionInfo => ({
  name: "Collection",
  properties,
});

const textField = (name: string): ClassProperty => ({
  name,
  dataType: ["text"],
  tokenization: "field",
});

describe("needsTokenizationFix", () => {
  it("asks for a rebuild when a field-tokenized prop is not tokenized by field", () => {
    expect(
      needsTokenizationFix(
        existing([{ name: "tenant_id", dataType: ["text"], tokenization: "word" }]),
        [textField("tenant_id")],
      ),
    ).toBe(true);
  });

  it("asks for a rebuild when the prop carries no tokenization at all", () => {
    expect(
      needsTokenizationFix(existing([{ name: "tenant_id", dataType: ["text"] }]), [
        textField("tenant_id"),
      ]),
    ).toBe(true);
  });

  it("accepts a class that already matches", () => {
    expect(
      needsTokenizationFix(
        existing([{ name: "tenant_id", dataType: ["text"], tokenization: "field" }]),
        [textField("tenant_id")],
      ),
    ).toBe(false);
  });

  it("ignores desired props that are not field-tokenized", () => {
    expect(
      needsTokenizationFix(existing([{ name: "content", dataType: ["text"] }]), [
        { name: "content", dataType: ["text"] },
      ]),
    ).toBe(false);
  });

  it("ignores props that are not text", () => {
    expect(
      needsTokenizationFix(existing([{ name: "count", dataType: ["number"] }]), [
        { name: "count", dataType: ["number"], tokenization: "field" },
      ]),
    ).toBe(false);
  });

  it("ignores a field-tokenized prop the class does not have yet", () => {
    // A missing property is the addProperty branch's problem, not a rebuild's.
    expect(needsTokenizationFix(existing([]), [textField("tenant_id")])).toBe(false);
    expect(needsTokenizationFix({ name: "Collection" }, [textField("tenant_id")])).toBe(false);
  });

  it("reports a single mismatch among many matching props", () => {
    expect(
      needsTokenizationFix(
        existing([
          { name: "tenant_id", dataType: ["text"], tokenization: "field" },
          { name: "user_id", dataType: ["text"], tokenization: "word" },
        ]),
        [textField("tenant_id"), textField("user_id")],
      ),
    ).toBe(true);
  });
});

/**
 * `ensureClassUpToDate` — the rebuild half of the schema pass.
 *
 * The boot pass can afford to drop a class and reimport its objects, because
 * the classes it owns are the platform's own. A tenant's collection class
 * cannot: it is shared with every other tenant that uses the collection, and
 * its rows are theirs. So the rebuild only ever creates a missing class or adds
 * a missing property — and these cases pin that it does nothing else.
 */
describe("ensureClassUpToDate", () => {
  const SCHEMA: ClassDefinition = {
    name: "Invoices",
    description: "Ingested collection: Invoices",
    vectorIndexType: "hnsw",
    properties: [
      { name: "content", dataType: ["text"] },
      { name: "tenant_id", dataType: ["text"] },
    ],
  };

  /** A client double implementing the slice the rebuild asks a client for. */
  function fakeClient(existing: Record<string, string[]>) {
    const classes = new Map(
      Object.entries(existing).map(([name, properties]) => [name, new Set(properties)]),
    );
    const created: ClassDefinition[] = [];
    const added: Array<{ class: string; property: string; dataType: string }> = [];

    const client: ClassUpgradeClient = {
      collections: {
        exists: async (name) => classes.has(name),
        createFromSchema: async (schema) => {
          created.push(schema);
          classes.set(schema.name, new Set(schema.properties.map((property) => property.name)));
        },
        get: (name) => ({
          config: {
            get: async () => ({
              properties: [...(classes.get(name) ?? [])].map((property) => ({ name: property })),
            }),
            addProperty: async (property) => {
              classes.get(name)?.add(property.name);
              added.push({ class: name, property: property.name, dataType: property.dataType });
            },
          },
        }),
      },
    };

    return { client, created, added };
  }

  it("creates a class that does not exist", async () => {
    const { client, created, added } = fakeClient({});

    const outcome = await ensureClassUpToDate(client, SCHEMA);

    expect(outcome).toEqual({
      className: "Invoices",
      status: "created",
      addedProperties: [],
    });
    expect(created).toHaveLength(1);
    expect(created[0]?.name).toBe("Invoices");
    expect(added).toEqual([]);
  });

  it("adds only the properties the class is missing", async () => {
    const { client, created, added } = fakeClient({ Invoices: ["content"] });

    const outcome = await ensureClassUpToDate(client, SCHEMA);

    expect(outcome.status).toBe("properties-added");
    expect(outcome.addedProperties).toEqual(["tenant_id"]);
    expect(created).toEqual([]);
    expect(added).toEqual([{ class: "Invoices", property: "tenant_id", dataType: "text" }]);
  });

  it("leaves a class that already matches alone", async () => {
    const { client, created, added } = fakeClient({ Invoices: ["content", "tenant_id"] });

    const outcome = await ensureClassUpToDate(client, SCHEMA);

    expect(outcome).toEqual({
      className: "Invoices",
      status: "up-to-date",
      addedProperties: [],
    });
    expect(created).toEqual([]);
    expect(added).toEqual([]);
  });

  it("is idempotent: a second run adds nothing", async () => {
    const { client, added } = fakeClient({ Invoices: ["content"] });

    await ensureClassUpToDate(client, SCHEMA);
    const second = await ensureClassUpToDate(client, SCHEMA);

    expect(second.status).toBe("up-to-date");
    expect(second.addedProperties).toEqual([]);
    expect(added).toHaveLength(1);
  });
});

/**
 * The schema table, checked offline.
 *
 * `initializeSchema` reads WEAVIATE_CLASSES to create classes, to decide whether a
 * class needs a tokenization rebuild, and to add missing properties. The types
 * cover the shape (one data type per property, known data types); these cover the
 * rules the types cannot express, which are the ones that break exact-match
 * filters at runtime and are invisible until a query silently returns nothing.
 */
import { describe, expect, it } from "bun:test";
import { WEAVIATE_CLASSES } from "../../src/infrastructure/weaviate/schemas";

const definitions = Object.values(WEAVIATE_CLASSES);

describe("WEAVIATE_CLASSES", () => {
  it("declares every class once, with a usable name", () => {
    const names = definitions.map((definition) => definition.name);
    expect(new Set(names).size).toBe(names.length);
    for (const name of names) {
      // Weaviate class names must start with an uppercase letter.
      expect(name).toMatch(/^[A-Z][A-Za-z0-9_]*$/);
    }
  });

  it("gives every class a description and at least one property", () => {
    for (const definition of definitions) {
      expect(definition.description).toBeTruthy();
      expect(definition.properties.length).toBeGreaterThan(0);
    }
  });

  it("field-tokenizes text properties only", () => {
    // Tokenization is meaningless on non-text types; a field-tokenized date or
    // number signals a copy-paste slip in a table nobody re-reads.
    for (const definition of definitions) {
      for (const property of definition.properties) {
        if (property.tokenization === "field") {
          expect({ className: definition.name, property }).toMatchObject({
            property: { dataType: ["text"] },
          });
        }
      }
    }
  });

  it("declares exactly one data type per property", () => {
    for (const definition of definitions) {
      for (const property of definition.properties) {
        expect(property.dataType).toHaveLength(1);
      }
    }
  });

  it("keeps the hnsw index on every class", () => {
    // Every class is created as hnsw; a missing or different value would silently
    // change how the collection is indexed on a fresh install.
    for (const definition of definitions) {
      expect(definition.vectorIndexType).toBe("hnsw");
    }
  });
});

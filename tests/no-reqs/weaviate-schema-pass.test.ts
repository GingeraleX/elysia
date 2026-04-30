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
import { needsTokenizationFix } from "../../src/infrastructure/weaviate/schema-pass";
import type { SchemaCollectionInfo } from "../../src/infrastructure/weaviate/schema-pass";
import type { ClassProperty } from "../../src/infrastructure/weaviate/schemas";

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

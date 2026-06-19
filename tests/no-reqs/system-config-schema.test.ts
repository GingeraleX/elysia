/**
 * system-config-schema.test.ts — the sections the page advertises are the ones the store holds.
 *
 * `GET /system/config/schema` is what the admin page renders its editable sections
 * from, and it is a hand-kept list beside a hand-kept seed. Nothing compared the
 * two: a section added to the seed would be invisible on the page (no one could
 * edit it), and a section listed here but absent from the seed would render an
 * empty editor. Neither shows up as an error anywhere — the page just quietly
 * loses a section.
 *
 * Pure data on both sides, so this needs no app and no HTTP.
 */
import { describe, expect, it } from "bun:test";
import { INITIAL_SYSTEM_CONFIG } from "../../src/presentation/routes/system-config-seed";
import { CONFIG_SCHEMA_SECTIONS as SCHEMA } from "../../src/presentation/routes/system-config-schema";

const advertised = new Map<string, { keys: readonly string[] }>(
  SCHEMA.map((section) => [section.name, section]),
);

/**
 * Served by `GET /system/config` but never offered as an editable section.
 *
 * `weaviateService` is the legacy duplicate of `weaviate` — the client reads
 * `weaviate`, and the section survives only so an old PATCH target keeps
 * answering. `uploads` is deployment configuration (directory, size limit, mime
 * types) that the page has never exposed and that no tenant should edit at
 * runtime. Neither is drift this checkpoint may fix: adding them to the schema
 * would put two new editors on the admin page, which is a product decision. Both
 * are named here so a *new* section still has to choose which list it joins.
 */
const SERVED_NOT_EDITABLE = ["weaviateService", "uploads"];

describe("the advertised config schema", () => {
  it("advertises every section the store holds, or lists why not", () => {
    const missing = Object.keys(INITIAL_SYSTEM_CONFIG).filter(
      (name) => !advertised.has(name) && !SERVED_NOT_EDITABLE.includes(name),
    );
    expect(missing).toEqual([]);
  });

  it("keeps the undocumented-exclusion list honest", () => {
    for (const name of SERVED_NOT_EDITABLE) expect(name in INITIAL_SYSTEM_CONFIG).toBe(true);
  });

  it("advertises no section the store does not hold", () => {
    const unknown = [...advertised.keys()].filter((name) => !(name in INITIAL_SYSTEM_CONFIG));
    expect(unknown).toEqual([]);
  });

  it("lists only keys the section actually has", () => {
    const stale: string[] = [];
    for (const section of SCHEMA) {
      const held = Object.keys(INITIAL_SYSTEM_CONFIG[section.name] ?? {});
      for (const key of section.keys) if (!held.includes(key)) stale.push(`${section.name}.${key}`);
    }
    expect(stale).toEqual([]);
  });
});

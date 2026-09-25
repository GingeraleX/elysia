/**
 * The defaults factory and the shared contract must describe the same object.
 *
 * `Settings`, `BackendConfig` and `FrontendConfig` are declared once, in
 * `@enviria/contracts`, and `backend/src/domain/config/defaults.ts` supplies the
 * server-side values. Types alone do not keep those two in step — a key added to
 * the factory and missed in the schema (or the reverse) compiles, and the
 * frontend discovers the gap at runtime as an `undefined` in a form.
 *
 * These cases pin the KEY SETS, not the values, so changing a default is free and
 * adding a field is a deliberate act in both places.
 */
import { describe, expect, it } from "bun:test";
import { backendConfigSchema, frontendConfigSchema, settingsSchema } from "@enviria/contracts";
import {
  defaultBackendConfig,
  defaultFrontendConfig,
  defaultSettings,
} from "../../src/domain/config/defaults";

const keys = (object: object): string[] => Object.keys(object).sort();
const schemaKeys = (schema: { properties: Record<string, unknown> }): string[] =>
  Object.keys(schema.properties).sort();

/** Keys the schema declares without `Type.Optional`. */
const requiredKeys = (schema: {
  properties: Record<string, unknown>;
  required?: string[];
}): string[] => [...(schema.required ?? [])].sort();

/** Both directions at once: nothing undeclared, nothing required missing. */
function expectKeysAgree(
  factory: object,
  schema: {
    properties: Record<string, unknown>;
    required?: string[];
  },
): void {
  const produced = keys(factory);
  // A key the factory invents is a key no consumer knows about.
  expect(produced.filter((key) => !schemaKeys(schema).includes(key))).toEqual([]);
  // A required key the factory omits arrives as `undefined` in a form.
  expect(requiredKeys(schema).filter((key) => !produced.includes(key))).toEqual([]);
}

describe("config defaults vs the shared contract", () => {
  it("should produce exactly the keys settingsSchema declares", () => {
    // The seven local tuning keys and RAW_AUDIT_ENABLED are optional on purpose:
    // absent means "use the model catalog's value", so the factory must not
    // invent them. Every required key, though, has to be there.
    expectKeysAgree(defaultSettings(), settingsSchema);
  });

  it("should leave owner-managed ERP absent until configured", () => {
    expect(defaultSettings().ERP).toBeUndefined();
  });

  it("should produce exactly the keys backendConfigSchema declares", () => {
    expectKeysAgree(defaultBackendConfig("config-1"), backendConfigSchema);
  });

  it("should produce exactly the keys frontendConfigSchema declares", () => {
    expect(keys(defaultFrontendConfig())).toEqual(schemaKeys(frontendConfigSchema));
  });

  it("should keep the three keys the frontend used to omit", () => {
    const settings = defaultSettings();
    // BASE_USE_REASONING / COMPLEX_USE_REASONING were missing from the frontend's
    // hand-written copy, so its decoder dropped them from every config it built.
    expect(typeof settings.BASE_USE_REASONING).toBe("boolean");
    expect(typeof settings.COMPLEX_USE_REASONING).toBe("boolean");
    expect(typeof settings.SETTINGS_ID).toBe("string");
  });

  it("should leave the model fields null when the environment does not set them", () => {
    const settings = defaultSettings({ BASE_MODEL: null, COMPLEX_MODEL: null });
    expect(settings.BASE_MODEL).toBeNull();
    expect(settings.COMPLEX_MODEL).toBeNull();
    // Same rule for the OCR aliases: null means "use the sibling default".
    expect(defaultSettings().CLOUD_OCR_MODEL).toBeNull();
    expect(defaultSettings().LOCAL_OCR_MODEL).toBeNull();
  });

  it("should carry overrides for the local tuning keys the schema calls optional", () => {
    const settings = defaultSettings({ LOCAL_GPU_MEM_GB: 16, LOCAL_FLASH_CTX: 8192 });
    expect(settings.LOCAL_GPU_MEM_GB).toBe(16);
    expect(settings.LOCAL_FLASH_CTX).toBe(8192);
  });

  it("should refuse a PROCESSING_MODE the build does not have", () => {
    const saved = process.env.PROCESSING_MODE;
    try {
      // The cast this replaces returned the env string verbatim, so a typo
      // became a third mode that matched no provider branch downstream.
      process.env.PROCESSING_MODE = "hybrid";
      expect(defaultSettings().PROCESSING_MODE).toBe("cloud");

      process.env.PROCESSING_MODE = "local";
      expect(defaultSettings().PROCESSING_MODE).toBe("local");

      delete process.env.PROCESSING_MODE;
      expect(defaultSettings().PROCESSING_MODE).toBe("cloud");
    } finally {
      if (saved === undefined) delete process.env.PROCESSING_MODE;
      else process.env.PROCESSING_MODE = saved;
    }
  });
});

/**
 * Unit tests for ThemeService
 * No external services required — all Weaviate calls are mocked.
 *
 * The service reads through the v3 collection API, so the double implements that
 * surface: `v3Client()` -> `collections.get()` -> `query.fetchObjects()` with a
 * `filter.byProperty(...).equal(...)` builder. Rows come back as `{ uuid,
 * properties }`, which is what the mapper reads.
 */

import { describe, it, expect, beforeEach } from "bun:test";
import type { ThemeService as ThemeServiceClass } from "../../src/services/theme-service";
import type { WeaviateService } from "../../src/weaviate/service";

// ── Mock collection API ─────────────────────────────────────────────────────

interface FakeObject {
  uuid: string;
  properties: Record<string, unknown>;
}

/** Filters handed to fetchObjects, in call order (one entry per filtered call). */
const recordedFilters: unknown[] = [];
let rows: FakeObject[] = [];

const collection = {
  filter: {
    byProperty: (name: string) => ({
      equal: (value: unknown) => ({ operator: "Equal", target: { property: name }, value }),
    }),
  },
  query: {
    fetchObjects: async (opts?: { filters?: unknown }) => {
      const filters = opts?.filters as { target?: { property?: string }; value?: unknown } | undefined;
      if (filters) recordedFilters.push(filters);
      // Evaluate the simple equality predicate so a domain retry really retries;
      // a compound (And/Or) filter falls through to the whole fixture set.
      const property = filters?.target?.property;
      const objects = property ? rows.filter((row) => row.properties[property] === filters?.value) : rows;
      return { objects };
    },
  },
  data: {
    insert: async () => "generated-id",
    update: async () => undefined,
    deleteById: async () => true,
  },
};

const mockWeaviateService = {
  v3Client: async () => ({ collections: { get: () => collection } }),
};

// ── Tests ───────────────────────────────────────────────────────────────────

describe("ThemeService", () => {
  let ThemeService: typeof ThemeServiceClass;

  beforeEach(async () => {
    rows = [];
    recordedFilters.length = 0;
    ({ ThemeService } = await import("../../src/services/theme-service"));
  });

  const themeRow = (overrides: Partial<Record<string, unknown>> = {}): FakeObject => ({
    uuid: "theme-1",
    properties: {
      uuid: "theme-1",
      tenant_id: "tenant-123",
      name: "Default",
      is_default: true,
      theme_json: "{}",
      primary_domain: "example.com",
      created_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-01-02T00:00:00.000Z",
      ...overrides,
    },
  });

  describe("listThemes", () => {
    it("should return an empty array when no themes exist", async () => {
      const service = new ThemeService(mockWeaviateService as unknown as WeaviateService);
      const result = await service.listThemes("tenant-123");
      expect(Array.isArray(result)).toBe(true);
      expect(result.length).toBe(0);
    });

    it("maps a stored row to a typed record", async () => {
      rows = [themeRow()];
      const service = new ThemeService(mockWeaviateService as unknown as WeaviateService);
      const [theme] = await service.listThemes("tenant-123");
      expect(theme.uuid).toBe("theme-1");
      expect(theme.name).toBe("Default");
      expect(theme.is_default).toBe(true);
      expect(theme.created_at).toBe("2026-01-01T00:00:00.000Z");
    });

    it("🔒 CRITICAL: should not return themes from another tenant", async () => {
      const service = new ThemeService(mockWeaviateService as unknown as WeaviateService);
      // Both calls should apply tenancy filter — listThemes for "tenant-A"
      // must not see data belonging to "tenant-B"
      const resultA = await service.listThemes("tenant-A");
      const resultB = await service.listThemes("tenant-B");
      expect(resultA).toEqual([]);
      expect(resultB).toEqual([]);

      expect(recordedFilters.length).toBeGreaterThanOrEqual(2);
      const filterA = recordedFilters[recordedFilters.length - 2] as {
        target?: { property?: string };
        value?: unknown;
      };
      const filterB = recordedFilters[recordedFilters.length - 1] as {
        target?: { property?: string };
        value?: unknown;
      };
      // The predicate is on tenant_id and carries the caller's tenant, not a constant
      expect(filterA.target?.property).toBe("tenant_id");
      expect(filterA.value).toBe("tenant-A");
      expect(filterB.target?.property).toBe("tenant_id");
      expect(filterB.value).toBe("tenant-B");
    });
  });

  describe("getActiveTheme", () => {
    it("should return null when no default theme exists", async () => {
      const service = new ThemeService(mockWeaviateService as unknown as WeaviateService);
      const result = await service.getActiveTheme("tenant-123");
      expect(result).toBeNull();
    });

    it("should return the default theme when one exists", async () => {
      rows = [themeRow()];
      const service = new ThemeService(mockWeaviateService as unknown as WeaviateService);
      const result = await service.getActiveTheme("tenant-123");
      expect(result).not.toBeNull();
      expect(result?.uuid).toBe("theme-1");
    });
  });

  describe("createTheme", () => {
    it("should create a theme with valid payload", async () => {
      const service = new ThemeService(mockWeaviateService as unknown as WeaviateService);
      const result = await service.createTheme("tenant-123", "user-1", {
        name: "My Theme",
        is_default: false,
        theme_json: JSON.stringify({ colors: { brand: "#fff" } }),
      });
      expect(result.name).toBe("My Theme");
      expect(result.tenant_id).toBe("tenant-123");
      expect(result.uuid).toBeDefined();
    });
  });

  describe("getThemeByDomain", () => {
    it("strips a subdomain and retries the parent domain", async () => {
      rows = [themeRow({ primary_domain: "myclient.com" })];
      const service = new ThemeService(mockWeaviateService as unknown as WeaviateService);
      const result = await service.getThemeByDomain("app.myclient.com");
      expect(result?.uuid).toBe("theme-1");
      const tried = recordedFilters.map((f) => (f as { value?: unknown }).value);
      expect(tried).toContain("app.myclient.com");
      expect(tried).toContain("myclient.com");
    });
  });

  describe("resolveThemeToCssVars", () => {
    it("should return empty map when no theme exists", async () => {
      const service = new ThemeService(mockWeaviateService as unknown as WeaviateService);
      const result = await service.resolveThemeToCssVars("tenant-123");
      expect(result).toEqual({});
    });

    it("should correctly map TenantTheme to CSS variable map", async () => {
      const themeJson = JSON.stringify({
        colors: {
          brand: "#7eff86",
          brandForeground: "#0a0a0a",
          surface: "#18181b",
          surfaceMuted: "#27272a",
          accent: "#0c79f2",
          accentForeground: "#ffffff",
          destructive: "#ef4444",
          border: "#3f3f46",
        },
        typography: { baseFontSizePx: 14, headingScaleRatio: 1.25 },
        layout: { borderRadiusBase: 6, spacingDensity: "default" },
      });
      rows = [themeRow({ theme_json: themeJson })];
      const service = new ThemeService(mockWeaviateService as unknown as WeaviateService);
      const vars = await service.resolveThemeToCssVars("tenant-123");
      expect(vars["--color-brand"]).toBe("#7eff86");
      expect(vars["--font-base-size"]).toBe("14px");
      expect(vars["--radius-base"]).toBe("6px");
    });
  });
});

/**
 * Unit tests for ThemeService
 * No external services required — all Weaviate calls are mocked.
 */

import { describe, it, expect, mock, beforeEach } from "bun:test";
import type { ThemeService as ThemeServiceClass } from "../../src/services/theme-service";
import type { WeaviateService } from "../../src/weaviate/service";

// ── Mock Weaviate client ────────────────────────────────────────────────────
// The generic keeps every mockImplementationOnce() able to return a populated
// TenantTheme row, not just the empty first response.
const mockDo = mock<() => Promise<{ data: { Get: { TenantTheme: unknown[] } } }>>(
  () =>
    Promise.resolve({
      data: {
        Get: {
          TenantTheme: [],
        },
      },
    })
);

const mockCreator = {
  withClassName: mock(() => mockCreator),
  withId: mock(() => mockCreator),
  withProperties: mock(() => mockCreator),
  do: mockDo,
};

const mockMerger = {
  withClassName: mock(() => mockMerger),
  withId: mock(() => mockMerger),
  withProperties: mock(() => mockMerger),
  do: mock(() => Promise.resolve({})),
};

const mockDeleter = {
  withClassName: mock(() => mockDeleter),
  withId: mock(() => mockDeleter),
  do: mock(() => Promise.resolve({})),
};

const mockGetQuery = {
  withClassName: mock(() => mockGetQuery),
  withFields: mock(() => mockGetQuery),
  // Takes a filter argument so the recorded calls carry it for assertions
  withWhere: mock((_filter?: unknown) => mockGetQuery),
  withLimit: mock(() => mockGetQuery),
  do: mockDo,
};

const mockClient = {
  graphql: {
    get: mock(() => mockGetQuery),
  },
  data: {
    creator: mock(() => mockCreator),
    merger: mock(() => mockMerger),
    deleter: mock(() => mockDeleter),
  },
};

/**
 * The service's only dependency: the client. The double used to expose a `client`
 * property because the service reached into it with a cast; the named accessor is
 * what it calls now, so the double implements the accessor.
 */
const mockWeaviateService = {
  graphqlClient: () => mockClient,
};

// ── Tests ───────────────────────────────────────────────────────────────────

describe("ThemeService", () => {
  let ThemeService: typeof ThemeServiceClass;

  beforeEach(async () => {
    // Reset mocks
    mockDo.mockImplementation(() => Promise.resolve({
      data: { Get: { TenantTheme: [] } },
    }));
    ({ ThemeService } = await import("../../src/services/theme-service"));
  });

  describe("listThemes", () => {
    it("should return an empty array when no themes exist", async () => {
      const service = new ThemeService(mockWeaviateService as unknown as WeaviateService);
      const result = await service.listThemes("tenant-123");
      expect(Array.isArray(result)).toBe(true);
      expect(result.length).toBe(0);
    });

    it("🔒 CRITICAL: should not return themes from another tenant", async () => {
      const service = new ThemeService(mockWeaviateService as unknown as WeaviateService);
      // Both calls should apply tenancy filter — listThemes for "tenant-A"
      // must not see data belonging to "tenant-B"
      const resultA = await service.listThemes("tenant-A");
      const resultB = await service.listThemes("tenant-B");
      // Both return empty (mocked); key assertion: the WHERE filter includes the tenant
      expect(resultA).toEqual([]);
      expect(resultB).toEqual([]);

      const lastCall = mockGetQuery.withWhere.mock.calls;
      expect(lastCall.length).toBeGreaterThanOrEqual(2);
      // Verify tenant filter was applied in both calls
      const [filterA] = lastCall[lastCall.length - 2];
      const [filterB] = lastCall[lastCall.length - 1];
      expect((filterA as { valueText?: string }).valueText).toBe("tenant-A");
      expect((filterB as { valueText?: string }).valueText).toBe("tenant-B");
    });
  });

  describe("getActiveTheme", () => {
    it("should return null when no default theme exists", async () => {
      const service = new ThemeService(mockWeaviateService as unknown as WeaviateService);
      const result = await service.getActiveTheme("tenant-123");
      expect(result).toBeNull();
    });

    it("should return the default theme when one exists", async () => {
      const fakeTheme = {
        uuid: "theme-1",
        tenant_id: "tenant-123",
        name: "Default",
        is_default: true,
        theme_json: "{}",
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };
      mockDo.mockImplementationOnce(() => Promise.resolve({
        data: { Get: { TenantTheme: [fakeTheme] } },
      }));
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
      mockDo.mockImplementationOnce(() => Promise.resolve({
        data: { Get: { TenantTheme: [{
          uuid: "t1", tenant_id: "tenant-123", name: "D", is_default: true,
          theme_json: themeJson, created_at: "", updated_at: "",
        }] } },
      }));
      const service = new ThemeService(mockWeaviateService as unknown as WeaviateService);
      const vars = await service.resolveThemeToCssVars("tenant-123");
      expect(vars["--color-brand"]).toBe("#7eff86");
      expect(vars["--font-base-size"]).toBe("14px");
      expect(vars["--radius-base"]).toBe("6px");
    });
  });
});


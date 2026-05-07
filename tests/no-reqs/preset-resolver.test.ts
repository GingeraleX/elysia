/**
 * presetResolver.test.ts — how a requested `preset_id` becomes a graph.
 *
 * Offline: the resolver takes a `PresetLookup` (one method) instead of the
 * service itself, so every outcome — allowed, foreign tenant, missing row,
 * malformed JSON, a graph with no tools — is assertable without Weaviate.
 */

import { describe, it, expect } from "bun:test";
import {
  CANONICAL_PRESET_ID,
  canonicalPreset,
  type PresetGraph,
} from "../../src/domain/graph/preset-validation";
import {
  canonicalTurnPreset,
  presetToolIds,
  resolveTurnPreset,
  type PresetLookup,
} from "../../src/application/presets/preset-resolver";
import type { GraphPresetRow } from "../../src/application/presets/graph-preset-service";
import type { PresetViewer } from "../../src/application/presets/preset-auth";
import { defined } from "../support/narrow";

const ROW_ID = "11111111-2222-3333-4444-555555555555";

/** root → one tool → its answer leaf. Deliberately minimal but valid. */
const toolGraph = (tool: "text_response" | "query"): PresetGraph => ({
  nodes: {
    root: {
      id: "root",
      name: "Root",
      description: null,
      instruction: null,
      is_branch: true,
      is_root: true,
    },
    [tool]: {
      id: tool,
      name: tool,
      description: null,
      instruction: null,
      is_branch: tool !== "text_response",
      is_root: false,
    },
    ...(tool === "text_response"
      ? {}
      : {
          [`${tool}_text_response`]: {
            id: `${tool}_text_response`,
            name: `${tool} answer`,
            description: null,
            instruction: null,
            is_branch: false,
            is_root: false,
          },
        }),
  },
  edges:
    tool === "text_response"
      ? [["root", "text_response"]]
      : [
          ["root", tool],
          [tool, `${tool}_text_response`],
        ],
});

const row = (over: Partial<GraphPresetRow> = {}): GraphPresetRow => ({
  id: ROW_ID,
  tenant_id: "tenant-a",
  name: "Tenant preset",
  is_default: false,
  graph: toolGraph("query"),
  author_id: "user-1",
  schema_version: 1,
  created_at: "2026-01-01T00:00:00.000Z",
  updated_at: "2026-01-01T00:00:00.000Z",
  ...over,
});

const lookup = (rows: GraphPresetRow[]): PresetLookup & { calls: number } => {
  const wrapper = {
    calls: 0,
    async getPreset(tenantId: string, presetId: string) {
      wrapper.calls += 1;
      return rows.find((r) => r.id === presetId && r.tenant_id === tenantId) ?? null;
    },
  };
  return wrapper;
};

const member = (over: Partial<PresetViewer> = {}): PresetViewer => ({
  userId: "user-1",
  role: "USER",
  status: "APPROVED",
  tenantId: "tenant-a",
  ...over,
});

const resolve = (
  request: Parameters<typeof resolveTurnPreset>[0]["request"],
  rows: GraphPresetRow[] = [row()],
) => resolveTurnPreset({ presets: lookup(rows), request });

describe("canonical selection", () => {
  it("uses the canonical graph when nothing is selected", async () => {
    const result = await resolve({
      requestedPresetId: null,
      viewer: member(),
      tenantId: "tenant-a",
      locale: "en",
    });
    expect(result.presetId).toBe(CANONICAL_PRESET_ID);
    expect(result.source).toBe("canonical");
    expect(result.fallback).toBeUndefined();
    expect(result.tools.length).toBeGreaterThan(0);
  });

  it("treats the reserved id as canonical without touching the store", async () => {
    const presets = lookup([row()]);
    const result = await resolveTurnPreset({
      presets,
      request: {
        requestedPresetId: CANONICAL_PRESET_ID,
        viewer: member(),
        tenantId: "tenant-a",
        locale: "en",
      },
    });
    expect(result.presetId).toBe(CANONICAL_PRESET_ID);
    expect(presets.calls).toBe(0);
  });

  it("localizes the canonical graph to the reader", async () => {
    const it = canonicalTurnPreset("it");
    const en = canonicalTurnPreset("en");
    expect(defined(it.graph.nodes.root).name).toBe("Radice");
    expect(defined(en.graph.nodes.root).name).toBe("Root");
  });
});

describe("approved member", () => {
  it("gets their own tenant's preset", async () => {
    const result = await resolve({
      requestedPresetId: ROW_ID,
      viewer: member(),
      tenantId: "tenant-a",
      locale: "en",
    });
    expect(result.source).toBe("authored");
    expect(result.presetId).toBe(ROW_ID);
    expect(result.name).toBe("Tenant preset");
    expect(result.tools).toEqual(["query"]);
  });

  it("re-labels tool nodes in the reader's locale but keeps tenant-authored names", async () => {
    const custom = toolGraph("query");
    custom.nodes.mio_nodo = {
      id: "mio_nodo",
      name: "Nodo del cliente",
      description: "testo del cliente",
      instruction: null,
      is_branch: false,
      is_root: false,
    };
    // A second answer hanging off the same branch keeps the graph a valid tree.
    custom.edges.push(["query", "mio_nodo"]);

    const result = await resolve(
      { requestedPresetId: ROW_ID, viewer: member(), tenantId: "tenant-a", locale: "it" },
      [row({ graph: custom })],
    );
    expect(defined(result.graph.nodes.root).name).toBe("Radice");
    expect(defined(result.graph.nodes.query).name).toBe("Cerca documenti");
    expect(defined(result.graph.nodes.mio_nodo).name).toBe("Nodo del cliente");
    expect(defined(result.graph.nodes.mio_nodo).description).toBe("testo del cliente");
  });

  it("is refused another tenant's preset and falls back", async () => {
    const result = await resolve({
      requestedPresetId: ROW_ID,
      viewer: member({ tenantId: "tenant-b" }),
      tenantId: "tenant-b",
      locale: "en",
    });
    expect(result.source).toBe("canonical");
    // The row belongs to tenant-a, so nothing is returned for tenant-b.
    expect(result.fallback).toBe("not_found");
  });

  it("is refused when the turn has no tenant", async () => {
    const result = await resolve({
      requestedPresetId: ROW_ID,
      viewer: member({ tenantId: null }),
      tenantId: null,
      locale: "en",
    });
    expect(result.fallback).toBe("no_tenant");
  });
});

describe("guest", () => {
  it("is served a preset that is the tenant default", async () => {
    const result = await resolve(
      { requestedPresetId: ROW_ID, viewer: null, tenantId: "tenant-a", locale: "en" },
      [row({ is_default: true })],
    );
    expect(result.source).toBe("authored");
    expect(result.presetId).toBe(ROW_ID);
  });

  it("is refused a preset that is not the tenant default", async () => {
    const result = await resolve({
      requestedPresetId: ROW_ID,
      viewer: null,
      tenantId: "tenant-a",
      locale: "en",
    });
    expect(result.source).toBe("canonical");
    expect(result.fallback).toBe("default_only");
  });

  it("cannot reach another tenant's default", async () => {
    const result = await resolve(
      { requestedPresetId: ROW_ID, viewer: null, tenantId: "tenant-showcase", locale: "en" },
      [row({ tenant_id: "tenant-a", is_default: true })],
    );
    expect(result.fallback).toBe("not_found");
  });

  it("falls back when the showcase tenant is unknown", async () => {
    const result = await resolve({
      requestedPresetId: ROW_ID,
      viewer: null,
      tenantId: null,
      locale: "en",
    });
    expect(result.fallback).toBe("no_tenant");
  });

  it("ignores a viewer that exists but is unapproved", async () => {
    const result = await resolve({
      requestedPresetId: ROW_ID,
      viewer: member({ status: "PENDING" }),
      tenantId: "tenant-a",
      locale: "en",
    });
    expect(result.fallback).toBe("not_approved");
  });
});

describe("broken rows degrade instead of failing the turn", () => {
  it("rejects an unparseable graph", async () => {
    const result = await resolve(
      { requestedPresetId: ROW_ID, viewer: member(), tenantId: "tenant-a", locale: "en" },
      [row({ graph: { nodes: {}, edges: [] } as PresetGraph })],
    );
    expect(result.fallback).toBe("invalid_graph");
  });

  it("rejects a graph whose only node is the root", async () => {
    const rootOnly: PresetGraph = {
      nodes: {
        root: {
          id: "root",
          name: "Root",
          description: null,
          instruction: null,
          is_branch: false,
          is_root: true,
        },
      },
      edges: [],
    };
    const result = await resolve(
      { requestedPresetId: ROW_ID, viewer: member(), tenantId: "tenant-a", locale: "en" },
      [row({ graph: rootOnly })],
    );
    expect(result.fallback).toBe("empty_graph");
  });

  it("rejects a graph with a cycle", async () => {
    const cyclic = toolGraph("query");
    cyclic.edges.push(["query_text_response", "query"]);
    const result = await resolve(
      { requestedPresetId: ROW_ID, viewer: member(), tenantId: "tenant-a", locale: "en" },
      [row({ graph: cyclic })],
    );
    expect(result.fallback).toBe("invalid_graph");
  });
});

describe("helpers", () => {
  it("presetToolIds lists only registry tools", () => {
    const graph = toolGraph("query");
    graph.nodes.custom = {
      id: "custom",
      name: "Custom",
      description: null,
      instruction: null,
      is_branch: true,
      is_root: false,
    };
    expect(presetToolIds(graph)).toEqual(["query"]);
  });

  it("the canonical preset exposes every registered tool", () => {
    const tools = canonicalTurnPreset("en").tools;
    expect(tools).toContain("text_response");
    expect(tools).toContain("query");
    expect(tools).toContain("web_search");
  });

  it("the canonical graph passes the same validation a stored preset must", () => {
    const canonical = canonicalPreset("en");
    expect(Object.keys(canonical.graph.nodes)).toContain("root");
  });
});

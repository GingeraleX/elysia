/**
 * GraphPresetService — CRUD for tenant-authored flow graphs in Weaviate.
 *
 * Mirrors `ThemeService`: the JSON shape travels in one text property, the
 * fields that need filtering (`tenant_id`, `is_default`) are real properties,
 * and every statement carries the tenancy predicate.
 *
 * Two rules this module exists to keep:
 *   1. Nothing here touches Prisma or the in-memory tool-toggle map. A preset is
 *      tenant domain data, so it lives in Weaviate with the rest of it.
 *   2. Reads and deletes verify tenancy first. Weaviate addresses objects by
 *      GUID, so a delete-by-id without a `tenant_id` check would let one tenant
 *      remove another's preset with a lucky id.
 */

import { Filters } from "weaviate-client";
import type { WeaviateField } from "weaviate-client";
import type { WeaviateService } from "../../infrastructure/weaviate/service";
import {
  asBoolean,
  asIsoString,
  asNumber,
  asString,
} from "../../infrastructure/weaviate/graphql-result";
import type { GraphQLRow } from "../../infrastructure/weaviate/graphql-result";
import { logInfo } from "../../shared/pipeline-logger";
import { PRESET_SCHEMA_VERSION, type PresetGraph } from "../../domain/graph/preset-validation";

const CLASS = "GraphPreset";

/** Rows as the v3 collection API returns them: fields are read through coercions. */
type Row = Record<string, WeaviateField>;

/** A stored preset, with its JSON already parsed. */
export interface GraphPresetRow {
  id: string;
  tenant_id: string;
  name: string;
  is_default: boolean;
  graph: PresetGraph;
  author_id: string;
  schema_version: number;
  created_at: string;
  updated_at: string;
}

/** The graph shape travels as JSON text properties; fields are decoded below. */
function parseGraph(row: GraphQLRow): PresetGraph | null {
  try {
    const nodes = JSON.parse(asString(row, "nodes_json") ?? "");
    const edges = JSON.parse(asString(row, "edges_json") ?? "");
    if (typeof nodes !== "object" || nodes === null || !Array.isArray(edges)) return null;
    return { nodes, edges } as PresetGraph;
  } catch {
    return null;
  }
}

function toRow(row: GraphQLRow): GraphPresetRow | null {
  const graph = parseGraph(row);
  // A row whose JSON no longer parses is not a preset we can serve. Skipping it
  // is better than failing the whole listing for every tenant member.
  const id = asString(row, "uuid");
  if (!graph || !id) return null;
  return {
    id,
    tenant_id: asString(row, "tenant_id") ?? "",
    name: asString(row, "name") ?? "",
    is_default: asBoolean(row, "is_default") === true,
    graph,
    author_id: asString(row, "author_id") ?? "",
    schema_version: asNumber(row, "schema_version") ?? PRESET_SCHEMA_VERSION,
    created_at: asIsoString(row, "created_at") ?? "",
    updated_at: asIsoString(row, "updated_at") ?? "",
  };
}

/**
 * The one capability authored presets need: the v3 client.
 *
 * This used to be the whole service, reached through an `as unknown as { client }`
 * cast — indexing past a private field, so a rename of that field would not have
 * failed the build. The named accessor is the same value without the lie.
 */
export type PresetDataPort = Pick<WeaviateService, "v3Client">;

export class GraphPresetService {
  constructor(private readonly weaviate: PresetDataPort) {}

  private async collection() {
    return (await this.weaviate.v3Client()).collections.get<Row>(CLASS);
  }

  /** Every authored preset for a tenant. The canonical one is synthesised. */
  async listPresets(tenantId: string): Promise<GraphPresetRow[]> {
    if (!tenantId) return [];
    try {
      const collection = await this.collection();
      const { objects } = await collection.query.fetchObjects({
        filters: collection.filter.byProperty("tenant_id").equal(tenantId),
        limit: 200,
      });

      return objects
        .map((object) => toRow(object.properties))
        .filter((r): r is GraphPresetRow => r !== null);
    } catch {
      return [];
    }
  }

  /** One preset, scoped to the tenant. A foreign id reads as absent. */
  async getPreset(tenantId: string, presetId: string): Promise<GraphPresetRow | null> {
    if (!tenantId || !presetId) return null;
    try {
      const collection = await this.collection();
      const { objects } = await collection.query.fetchObjects({
        filters: Filters.and(
          collection.filter.byProperty("tenant_id").equal(tenantId),
          collection.filter.byProperty("uuid").equal(presetId),
        ),
        limit: 1,
      });

      const object = objects[0];
      return object ? toRow(object.properties) : null;
    } catch {
      return null;
    }
  }

  async createPreset(input: {
    tenantId: string;
    authorId: string;
    name: string;
    graph: PresetGraph;
    isDefault?: boolean;
  }): Promise<GraphPresetRow> {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const isDefault = input.isDefault === true;

    if (isDefault) await this.clearDefaultPresets(input.tenantId, id);

    const presetProperties: Row = {
      uuid: id,
      tenant_id: input.tenantId,
      name: input.name,
      is_default: isDefault,
      nodes_json: JSON.stringify(input.graph.nodes),
      edges_json: JSON.stringify(input.graph.edges),
      author_id: input.authorId,
      schema_version: PRESET_SCHEMA_VERSION,
      created_at: now,
      updated_at: now,
    };
    // The preset's own uuid is also its object id: every read, patch and delete in
    // this module addresses the row by it.
    await (await this.collection()).data.insert({ id, properties: presetProperties });

    logInfo(`[presets] created ${id} for tenant ${input.tenantId}`);
    return {
      id,
      tenant_id: input.tenantId,
      name: input.name,
      is_default: isDefault,
      graph: input.graph,
      author_id: input.authorId,
      schema_version: PRESET_SCHEMA_VERSION,
      created_at: now,
      updated_at: now,
    };
  }

  /**
   * Patch a preset. Returns null when the id is not this tenant's.
   *
   * `author_id` is rewritten on every update: the field records who last wrote
   * the preset, which is what an operator reviewing a tenant needs.
   */
  async updatePreset(
    tenantId: string,
    presetId: string,
    patch: { name?: string; graph?: PresetGraph; isDefault?: boolean },
    authorId: string,
  ): Promise<GraphPresetRow | null> {
    const existing = await this.getPreset(tenantId, presetId);
    if (!existing) return null;

    if (patch.isDefault === true) await this.clearDefaultPresets(tenantId, presetId);

    const properties: Row = {
      author_id: authorId,
      updated_at: new Date().toISOString(),
    };
    if (patch.name !== undefined) properties.name = patch.name;
    if (patch.graph !== undefined) {
      properties.nodes_json = JSON.stringify(patch.graph.nodes);
      properties.edges_json = JSON.stringify(patch.graph.edges);
      properties.schema_version = PRESET_SCHEMA_VERSION;
    }
    if (patch.isDefault !== undefined) properties.is_default = patch.isDefault;

    // data.update is a PATCH: it writes only these properties, leaving the graph
    // and tenant_id of a name-only rename untouched.
    await (await this.collection()).data.update({ id: presetId, properties });

    return this.getPreset(tenantId, presetId);
  }

  /** Delete a preset. A foreign id is a no-op that reports "not found". */
  async deletePreset(tenantId: string, presetId: string): Promise<boolean> {
    const existing = await this.getPreset(tenantId, presetId);
    if (!existing) return false;

    await (await this.collection()).data.deleteById(presetId);
    logInfo(`[presets] deleted ${presetId} for tenant ${tenantId}`);

    // Deleting the default leaves the tenant without one; the canonical preset
    // takes over, which is the documented fallback rather than an error state.
    if (existing.is_default) await this.clearDefaultPresets(tenantId, presetId);
    return true;
  }

  /** Make one preset the tenant's default; every other row is unset. */
  async setDefaultPreset(tenantId: string, presetId: string): Promise<GraphPresetRow | null> {
    const existing = await this.getPreset(tenantId, presetId);
    if (!existing) return null;
    await this.clearDefaultPresets(tenantId, presetId);
    await (
      await this.collection()
    ).data.update({
      id: presetId,
      properties: { is_default: true, updated_at: new Date().toISOString() },
    });
    return this.getPreset(tenantId, presetId);
  }

  private async clearDefaultPresets(tenantId: string, excludeId: string): Promise<void> {
    const presets = await this.listPresets(tenantId);
    const collection = await this.collection();
    for (const preset of presets) {
      if (preset.id !== excludeId && preset.is_default) {
        await collection.data.update({
          id: preset.id,
          properties: { is_default: false },
        });
      }
    }
  }
}

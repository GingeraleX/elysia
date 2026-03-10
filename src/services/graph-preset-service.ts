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

import type { WeaviateClient } from "weaviate-ts-client";
import type { WeaviateService } from "../weaviate/service";
import { logInfo } from "./pipeline-logger";
import { PRESET_SCHEMA_VERSION, type PresetGraph } from "./preset-validation";

const CLASS = "GraphPreset";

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

/** The raw GraphQL row: the graph shape is a JSON string on the wire. */
interface RawPresetRow {
  uuid?: string;
  tenant_id?: string;
  name?: string;
  is_default?: boolean;
  nodes_json?: string;
  edges_json?: string;
  author_id?: string;
  schema_version?: number;
  created_at?: string;
  updated_at?: string;
}

const FIELDS =
  "uuid tenant_id name is_default nodes_json edges_json author_id schema_version created_at updated_at";

function parseGraph(row: RawPresetRow): PresetGraph | null {
  try {
    const nodes = JSON.parse(row.nodes_json ?? "");
    const edges = JSON.parse(row.edges_json ?? "");
    if (typeof nodes !== "object" || nodes === null || !Array.isArray(edges)) return null;
    return { nodes, edges } as PresetGraph;
  } catch {
    return null;
  }
}

function toRow(raw: RawPresetRow): GraphPresetRow | null {
  const graph = parseGraph(raw);
  // A row whose JSON no longer parses is not a preset we can serve. Skipping it
  // is better than failing the whole listing for every tenant member.
  if (!graph || !raw.uuid) return null;
  return {
    id: raw.uuid,
    tenant_id: raw.tenant_id ?? "",
    name: raw.name ?? "",
    is_default: raw.is_default === true,
    graph,
    author_id: raw.author_id ?? "",
    schema_version: typeof raw.schema_version === "number" ? raw.schema_version : PRESET_SCHEMA_VERSION,
    created_at: raw.created_at ?? "",
    updated_at: raw.updated_at ?? "",
  };
}

/**
 * The one capability authored presets need: the raw client.
 *
 * This used to be the whole service, reached through an `as unknown as { client }`
 * cast — indexing past a private field, so a rename of that field would not have
 * failed the build. The named accessor is the same value without the lie.
 */
export type PresetDataPort = Pick<WeaviateService, "graphqlClient">;

export class GraphPresetService {
  constructor(private readonly weaviate: PresetDataPort) {}

  private get client(): WeaviateClient {
    return this.weaviate.graphqlClient();
  }

  private tenancyFilter(tenantId: string) {
    return {
      path: ["tenant_id"],
      operator: "Equal" as const,
      valueText: tenantId,
    };
  }

  /** Every authored preset for a tenant. The canonical one is synthesised. */
  async listPresets(tenantId: string): Promise<GraphPresetRow[]> {
    if (!tenantId) return [];
    try {
      const res = await this.client.graphql
        .get()
        .withClassName(CLASS)
        .withFields(FIELDS)
        .withWhere(this.tenancyFilter(tenantId))
        .withLimit(200)
        .do();

      const raw = (res?.data?.Get?.[CLASS] ?? []) as RawPresetRow[];
      return raw.map(toRow).filter((r): r is GraphPresetRow => r !== null);
    } catch {
      return [];
    }
  }

  /** One preset, scoped to the tenant. A foreign id reads as absent. */
  async getPreset(tenantId: string, presetId: string): Promise<GraphPresetRow | null> {
    if (!tenantId || !presetId) return null;
    try {
      const res = await this.client.graphql
        .get()
        .withClassName(CLASS)
        .withFields(FIELDS)
        .withWhere({
          operator: "And",
          operands: [
            this.tenancyFilter(tenantId),
            { path: ["uuid"], operator: "Equal", valueText: presetId },
          ],
        })
        .withLimit(1)
        .do();

      const raw = (res?.data?.Get?.[CLASS]?.[0] ?? null) as RawPresetRow | null;
      return raw ? toRow(raw) : null;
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

    await this.client.data
      .creator()
      .withClassName(CLASS)
      .withId(id)
      .withProperties({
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
      })
      .do();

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
    authorId: string
  ): Promise<GraphPresetRow | null> {
    const existing = await this.getPreset(tenantId, presetId);
    if (!existing) return null;

    if (patch.isDefault === true) await this.clearDefaultPresets(tenantId, presetId);

    const properties: Record<string, unknown> = {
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

    await this.client.data.merger().withClassName(CLASS).withId(presetId).withProperties(properties).do();

    return this.getPreset(tenantId, presetId);
  }

  /** Delete a preset. A foreign id is a no-op that reports "not found". */
  async deletePreset(tenantId: string, presetId: string): Promise<boolean> {
    const existing = await this.getPreset(tenantId, presetId);
    if (!existing) return false;

    await this.client.data.deleter().withClassName(CLASS).withId(presetId).do();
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
    await this.client.data
      .merger()
      .withClassName(CLASS)
      .withId(presetId)
      .withProperties({ is_default: true, updated_at: new Date().toISOString() })
      .do();
    return this.getPreset(tenantId, presetId);
  }

  private async clearDefaultPresets(tenantId: string, excludeId: string): Promise<void> {
    const presets = await this.listPresets(tenantId);
    for (const preset of presets) {
      if (preset.id !== excludeId && preset.is_default) {
        await this.client.data
          .merger()
          .withClassName(CLASS)
          .withId(preset.id)
          .withProperties({ is_default: false })
          .do();
      }
    }
  }
}

/**
 * The `Analysis` class: pre-processed metadata about a tenant's data.
 *
 * A collection's fields, their inferred types, sample values and summary live in
 * a second record keyed by the collection id, not inside the data class — so
 * everything here is a read-modify-write on a document that the analyser wrote
 * and that `updateCollectionMetadata` may have reshaped since.
 */

import {
  metadataFieldsFrom,
  parseDisplayTypes,
  parseJson,
  type Row,
} from "./collection-row-fields";
import { asNumber, asString } from "./graphql-result";
import type { CollectionMetadata } from "./service";
import type { WeaviateQueryPort } from "./tenant-repository";

/** Metadata rows for collections that have been analysed at least once. */
export class CollectionAnalysisMetadata {
  constructor(private readonly port: WeaviateQueryPort) {}

  /**
   * Get preprocessed metadata for a collection (stored in Analysis class)
   */

  async getCollectionMetadata(collectionName: string): Promise<CollectionMetadata | null> {
    return this.port.retry(async () => {
      const collection = (await this.port.v3()).collections.get<Row>("Analysis");
      const { objects } = await collection.query.fetchObjects({
        filters: collection.filter.byProperty("collection_id").equal(collectionName),
        limit: 1,
      });

      const row = objects[0]?.properties;
      if (!row) return null;

      const fieldDisplayTypes = parseDisplayTypes(asString(row, "field_display_types"));

      // { [fieldName]: MetadataField } dictionary that the frontend MetadataCollection
      // type expects, from whichever shape is stored.
      const fields = metadataFieldsFrom(parseJson(asString(row, "field_metadata")));

      // Build mappings in the format MetadataMappingsEditor expects:
      //   { displayType: { dataFieldName: dataFieldName } }
      // The card key is the display type; each row is a field that maps to that type.
      // (Semantic-role–aware mapping requires a richer LLM prompt and is done via the editor.)
      const mappings: Record<string, Record<string, string>> = {};
      for (const [fieldName, displayType] of Object.entries(fieldDisplayTypes)) {
        const dt = displayType as string;
        if (!mappings[dt]) mappings[dt] = {};
        mappings[dt][fieldName] = fieldName; // data field → same value (passthrough)
      }

      return {
        name: collectionName,
        fields,
        mappings,
        field_display_types: fieldDisplayTypes,
        length: asNumber(row, "field_count") || 0,
        summary: asString(row, "summary") || "",
        named_vectors: [],
        vectorizer: { vectorizer: "none", model: "none" },
      };
    });
  }

  /**
   * Update collection metadata
   */

  async updateCollectionMetadata(
    collectionName: string,
    updates: object,
  ): Promise<CollectionMetadata | null> {
    return this.port.retry(async () => {
      const existing = await this.getCollectionMetadata(collectionName);
      if (!existing) return null;
      const patch = updates as Record<string, unknown>;

      // Re-fetch with id for update
      const collection = (await this.port.v3()).collections.get<Row>("Analysis");
      const { objects } = await collection.query.fetchObjects({
        filters: collection.filter.byProperty("collection_id").equal(collectionName),
        limit: 1,
      });

      const row = objects[0];
      if (!row) return existing;

      const updatedFields = (patch.fields as Record<string, unknown>) || existing.fields;
      const updatedSummary = (patch.summary as string) ?? existing.summary;
      let updatedFieldDisplayTypes = existing.field_display_types ?? {};
      if (patch.field_display_types) {
        updatedFieldDisplayTypes = {
          ...updatedFieldDisplayTypes,
          ...(patch.field_display_types as Record<string, string>),
        };
      }
      // Also accept `mappings` (AnalysisResult shape) as field_display_types
      if (patch.mappings && typeof patch.mappings === "object") {
        updatedFieldDisplayTypes = {
          ...updatedFieldDisplayTypes,
          ...(patch.mappings as Record<string, string>),
        };
      }

      await collection.data.update({
        id: row.uuid,
        properties: {
          field_metadata: JSON.stringify(updatedFields),
          field_display_types: JSON.stringify(updatedFieldDisplayTypes),
          summary: updatedSummary,
        },
      });

      return {
        ...existing,
        fields: updatedFields,
        summary: updatedSummary,
        field_display_types: updatedFieldDisplayTypes,
      };
    });
  }

  /**
   * Delete collection metadata
   */

  async deleteCollectionMetadata(collectionName: string): Promise<void> {
    return this.port.retry(async () => {
      const collection = (await this.port.v3()).collections.get<Row>("Analysis");
      const { objects } = await collection.query.fetchObjects({
        filters: collection.filter.byProperty("collection_id").equal(collectionName),
        limit: 1,
      });

      const row = objects[0];
      if (row) {
        await collection.data.deleteById(row.uuid);
      }
    });
  }
}

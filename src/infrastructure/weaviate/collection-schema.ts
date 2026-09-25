/**
 * The live schema of a tenant's collection — the properties it has, and their
 * types.
 *
 * A model cannot filter on a property it does not know exists, and a filter
 * cannot be compiled against a schema that is remembered rather than read: the
 * tenant's collections change under a running turn. So the schema is read from
 * the database, for this turn, and this is the read that does it.
 *
 * The types are the client's own (`text`, `int`, `number`, `boolean`, `date`
 * and their list forms), because that is what a property has — and the
 * compiler and the prompt speak that vocabulary. A property whose type this
 * app does not know is left out rather than guessed at: a wrong type is
 * refused later, while a missing property is simply not filterable.
 */

import type { PropertyDataType } from "@enviria/contracts";
import type { PropertyTypes } from "../../domain/retrieval/filter-model";
import type { WeaviateQueryPort } from "./tenant-repository";

/** The types a collection's property can have, as the client spells them. */
const PROPERTY_TYPES: ReadonlySet<string> = new Set([
  "text",
  "int",
  "number",
  "boolean",
  "date",
  "text[]",
  "int[]",
  "number[]",
  "boolean[]",
  "date[]",
]);

/**
 * Whether a type is one this app speaks.
 *
 * The client's own spelling, so a property's type is not translated into a
 * second vocabulary that could drift from it.
 */
function isPropertyType(value: string): value is PropertyDataType {
  return PROPERTY_TYPES.has(value);
}

/** The schema of a tenant's collections. */
export class CollectionSchema {
  constructor(private readonly port: WeaviateQueryPort) {}

  /**
   * The properties of one collection, and their types.
   *
   * A collection that cannot be read has no properties: a turn that cannot see
   * the schema asks fewer questions, and a turn that cannot see the schema at
   * all still answers.
   */
  async propertyTypes(collection_name: string): Promise<PropertyTypes> {
    return this.port.retry(async () => {
      try {
        const config = await (await this.port.v3()).collections.get(collection_name).config.get();
        const types: Record<string, PropertyDataType> = {};
        for (const property of config.properties) {
          if (!isPropertyType(property.dataType)) continue;
          types[property.name] = property.dataType;
        }
        return types;
      } catch {
        return {};
      }
    });
  }
}

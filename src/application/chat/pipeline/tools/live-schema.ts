/**
 * The tenant's current schema, read for the turn that needs it.
 *
 * A model cannot filter on a property it does not know exists, and it cannot
 * aggregate a metric over one either, so the schema is read from the database
 * for this turn — never remembered from an earlier one.
 *
 * Two tools need it: the query tool (which collections, which filters, which
 * order) and the aggregate tool (which collections, which metrics, which
 * filter). So the reading lives here, once: two copies would drift, and a drift
 * would show up as a filter the search understands and the aggregation does not
 * — two filter languages in one app, which is the one thing the filter
 * compiler exists to prevent.
 */

import type { PropertyTypes } from "../../../../domain/retrieval/filter-model";
import type { ChatTurnService } from "../../chat-turn-port";

/** The part of the data port the schema is read through. */
export type SchemaReader = Pick<ChatTurnService, "collectionPropertyTypes">;

/**
 * The properties of each collection, as they are right now.
 *
 * A collection that cannot be read has no properties: a turn that cannot see
 * the schema asks fewer questions, and a turn that cannot see it at all still
 * answers.
 */
export async function readLiveSchema(
  service: SchemaReader,
  collectionNames: readonly string[],
): Promise<Record<string, PropertyTypes>> {
  const schema: Record<string, PropertyTypes> = {};
  for (const name of collectionNames) {
    try {
      schema[name] = await service.collectionPropertyTypes(name);
    } catch {
      schema[name] = {};
    }
  }
  return schema;
}

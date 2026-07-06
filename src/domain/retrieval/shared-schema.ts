/**
 * The properties every collection of a shape has.
 *
 * A shape is run against every collection it names, so a property only one of
 * them has is not a property the shape can use: the aggregation would compute a
 * metric over a property the second collection does not have, and the filter
 * would compare a property that is not there.
 *
 * The type is the first collection's: where two collections disagree about a
 * type, the compiler's repair settles it per collection when the filter is
 * built.
 */

import type { PropertyDataType } from "@enviria/contracts";
import type { PropertyTypes } from "./filter-model";

export function sharedSchema(
  collections: readonly string[],
  propertyTypes: Readonly<Record<string, PropertyTypes>>,
): PropertyTypes {
  const [first, ...rest] = collections;
  const schema = first === undefined ? {} : (propertyTypes[first] ?? {});
  const shared: Record<string, PropertyDataType> = {};
  for (const [name, type] of Object.entries(schema)) {
    if (rest.every((collection) => propertyTypes[collection]?.[name] === type)) {
      shared[name] = type;
    }
  }
  return shared;
}

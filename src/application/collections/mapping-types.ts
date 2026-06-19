/**
 * The set of display mapping types an analysis may suggest for a field.
 *
 * Held as a `const` tuple so the union type and the runtime membership test
 * come from the same list: `isMappingType` is what the analysis stage uses to
 * drop a hallucinated type before it reaches the Weaviate write, and
 * `MAPPING_TYPE_NAMES` is what the prompt enumerates as the allowed answers.
 * Adding a type therefore touches one file; the client picks it up through
 * the decoder's rejection path, and any switch on the union below fails
 * `noImplicitReturns` until every arm is updated.
 */
export const MAPPING_TYPE_NAMES = [
  "text",
  "image",
  "table",
  "chart_bar",
  "chart_line",
  "chart_scatter",
  "entity",
  "document",
  "product",
  "person",
  "event",
  "link",
] as const;

export type MappingType = (typeof MAPPING_TYPE_NAMES)[number];

/**
 * Runtime narrowing for a value coming out of an LLM response.
 *
 * The analysis used to write `v as MappingType` after an `includes()` check,
 * which is TypeScript-legal but hides that a mismatched string silently
 * reaches the persisted metadata. Returning the value or `undefined` instead
 * keeps the caller in `MappingType` without a cast.
 */
export function asMappingType(value: unknown): MappingType | undefined {
  return MAPPING_TYPE_NAMES.find((candidate) => candidate === value);
}

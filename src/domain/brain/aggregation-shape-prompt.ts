/**
 * The prompt that asks a model what to aggregate.
 *
 * Upstream asks the same question with a DSPy signature
 * (`AggregationPrompt`, prompt_templates.py 265) and answers it with upstream's
 * `AggregationOutput` (util.py 158): the collections, the filters, the property
 * to group by, and one list of metrics per kind of property. This prompt asks
 * for exactly that, so the answer is read by the same reader upstream reads it
 * with.
 *
 * The prompt carries the tenant's *current* schema: the collections the turn may
 * aggregate and the properties each of them has, with their types. A model that
 * cannot see a property cannot compute a metric over it, and a model that
 * cannot see a type puts the metric in the wrong list — which the reader
 * refuses, because a sum over a text is not a number the database can compute.
 *
 * The prompt says nothing about how the answer is read. The reader of the
 * answer lives in `domain/retrieval/aggregation-shape.ts`, and the two agree on
 * one JSON object.
 */

import type { PromptCollection } from "./query-shape-prompt";

/**
 * The collection a prompt offers, with its properties and their types.
 *
 * Re-exported: the shape of a collection is the same for the search prompt and
 * for the aggregation prompt, and a caller of this module should not have to
 * know that the two share it.
 */
export type { PromptCollection };

/** What the prompt is built from. */
export interface AggregationShapePromptInput {
  /** The question the turn is answering. */
  readonly question: string;
  /** The collections the model may aggregate. */
  readonly collections: readonly PromptCollection[];
}

/**
 * The prompt, in the two halves a chat completion wants.
 *
 * The system half says what an answer looks like; the user half says what the
 * question is and what it may ask about. The schema goes in the user half
 * because it is *about* this question — a different tenant's schema is a
 * different prompt.
 */
export function buildAggregationShapePrompt(input: AggregationShapePromptInput): {
  system: string;
  user: string;
} {
  return { system: SHAPE_SYSTEM_PROMPT, user: shapeUserPrompt(input) };
}

/**
 * What an answer looks like, and the rules that make it computable.
 *
 * Upstream's lists, kept: a metric is written in the list of its property's
 * kind, and the metrics of a kind are the ones the database can compute over
 * it. A date has no mean and no sum, so asking for one would be asking for a
 * number that does not exist.
 */
const SHAPE_SYSTEM_PROMPT = `You are a database analyst. Turn the user's question into one structured aggregation over the collections you are given.

Answer with ONE JSON object and nothing else. No prose, no explanation, no code fence:

{
  "target_collections": ["<collection name>"],
  "filter_buckets": [
    {
      "operator": "AND" | "OR",
      "filters": [
        { "kind": "<filter kind>", "property_name": "<property>", "operator": "<operator>", "value": <value> },
        { "operator": "AND", "filters": [ ... ] }
      ]
    }
  ],
  "groupby_property": "<property>",
  "integer_property_aggregations": [ { "property_name": "<property>", "metrics": ["<metric>"] } ],
  "float_property_aggregations": [ { "property_name": "<property>", "metrics": ["<metric>"] } ],
  "text_property_aggregations": [ { "property_name": "<property>", "metrics": ["<metric>"] } ],
  "boolean_property_aggregations": [ { "property_name": "<property>", "metrics": ["<metric>"] } ],
  "date_property_aggregations": [ { "property_name": "<property>", "metrics": ["<metric>"] } ]
}

Rules:

- target_collections: only the collections listed below. Use every collection that can answer the question.
- filter_buckets: how the filters are combined. "AND" when both are needed, "OR" when either is. Buckets nest.
  - "kind" must match the type of the property: "integer" for an int, "number" for a number, "text" for a text, "boolean" for a boolean, "date" for a date, "list" for a list of values, and "creationTime" for when the record was created.
  - "operator" is one of: =, !=, <, >, <=, >=, LIKE, CONTAINS_ANY, CONTAINS_ALL, IS_NULL.
  - "value" must fit the property: a number for a number, a list of values for a list, a text for a text.
  - a "creationTime" filter has no "property_name": it compares when the record was created.
- groupby_property: the property to split the records by. Leave it out when the question asks for one number over everything.
- Every metric goes in the list of its property's kind:
  - an "int" property goes in integer_property_aggregations, with MIN, MAX, MEAN, MEDIAN, MODE, SUM or COUNT.
  - a "number" property goes in float_property_aggregations, with MIN, MAX, MEAN, MEDIAN, MODE, SUM or COUNT.
  - a "text" property goes in text_property_aggregations, with TOP_OCCURRENCES or COUNT.
  - a "boolean" property goes in boolean_property_aggregations, with TOTAL_TRUE, TOTAL_FALSE, PERCENTAGE_TRUE, PERCENTAGE_FALSE or COUNT.
  - a "date" property goes in date_property_aggregations, with MIN, MAX, MEDIAN, MODE or COUNT.
  - a property whose type ends in "[]" holds a list: there is no metric over a list, so do not aggregate it.
- One property may carry several metrics: ask for what the question needs and nothing more.
- When the question asks how many records there are, and names no property, leave every list out: the count of every record is computed anyway.`;

/**
 * The question, and what it may ask about.
 *
 * The collections are listed with their properties and their types, so the
 * model puts the metric in the list its property belongs to.
 */
function shapeUserPrompt(input: AggregationShapePromptInput): string {
  const lines = [`Question: ${input.question}`, "", "Collections you may aggregate:"];
  for (const collection of input.collections) {
    lines.push(`- ${collection.name}`);
    for (const [property, type] of Object.entries(collection.propertyTypes)) {
      lines.push(`    ${property}: ${type}`);
    }
  }
  return lines.join("\n");
}

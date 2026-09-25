/**
 * The prompt that asks a model for the shape of a search.
 *
 * Upstream asks the same question with a DSPy signature
 * (`QueryCreatorPrompt`, prompt_templates.py 244) and a second prompt that
 * spells out the answer's format (`construct_query_output_prompt`, 127). Both
 * are about the same thing — the model must answer with a query the database
 * can run — so they are one prompt here.
 *
 * The prompt carries the tenant's *current* schema: the collections the turn
 * may search and the properties each of them has, with their types. A model
 * that cannot see a property cannot filter on it, and a model that cannot see
 * a type writes a filter of the wrong kind — which is the mistake the
 * compiler's repair exists to fix, and the mistake that is cheapest to not
 * make in the first place.
 *
 * The prompt says nothing about how the answer is read. The reader of the
 * answer lives in `domain/retrieval/query-shape.ts`, and the two agree on one
 * JSON object.
 */

import type { PropertyTypes } from "../retrieval/filter-model";

/**
 * One collection the model may search, with the properties it has.
 *
 * The property types are the tenant's live schema, read from the database for
 * this turn — never a copy from an earlier turn.
 */
export interface PromptCollection {
  /** The collection's name, as the model must write it. */
  readonly name: string;
  /** The properties of the collection, and their types. */
  readonly propertyTypes: PropertyTypes;
}

/** What the prompt is built from. */
export interface QueryShapePromptInput {
  /** The question the turn is answering. */
  readonly question: string;
  /** The collections the model may choose from. */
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
export function buildQueryShapePrompt(input: QueryShapePromptInput): {
  system: string;
  user: string;
} {
  return { system: SHAPE_SYSTEM_PROMPT, user: shapeUserPrompt(input) };
}

/**
 * What an answer looks like, and the rules that make it runnable.
 *
 * Upstream's rules, kept: the filter's kind must match the property's type,
 * `length` is only for the properties that have a length, the creation time
 * names no property, and the limit is capped.
 */
const SHAPE_SYSTEM_PROMPT = `You are a database query builder. Turn the user's question into one structured search of the collections you are given.

Answer with ONE JSON object and nothing else. No prose, no explanation, no code fence:

{
  "target_collections": ["<collection name>"],
  "search_type": "hybrid" | "keyword" | "vector" | "filter_only",
  "search_query": "<the text to search for>",
  "sort_by": { "property_name": "<property>", "direction": "ascending" | "descending" },
  "filter_buckets": [
    {
      "operator": "AND" | "OR",
      "filters": [
        { "kind": "<filter kind>", "property_name": "<property>", "operator": "<operator>", "value": <value> },
        { "operator": "AND", "filters": [ ... ] }
      ]
    }
  ],
  "limit": <how many records>
}

Rules:

- target_collections: only the collections listed below. Use every collection that can answer the question.
- search_type:
  - "hybrid": the words and the meaning of the question together. The default.
  - "keyword": the words of the question, exactly.
  - "vector": the meaning of the question.
  - "filter_only": no text search at all — the filters and the sort are the whole question.
- search_query: the text to search for. Leave it out for "filter_only".
- sort_by: only for "filter_only", where the order is part of the question. Without it, the first records the database finds are the answer.
- filter_buckets: how the filters are combined. "AND" when both are needed, "OR" when either is. Buckets nest, so (A and B) or (C and D) is an "OR" bucket holding two "AND" buckets.
- A filter compares one property with one value:
  - "kind" must match the type of the property: "integer" for an int, "number" for a number, "text" for a text, "boolean" for a boolean, "date" for a date, "list" for a list of values, and "creationTime" for when the record was created.
  - "operator" is one of: =, !=, <, >, <=, >=, LIKE, CONTAINS_ANY, CONTAINS_ALL, IS_NULL.
  - "value" must fit the property: a number for a number, a list of values for a list, a text for a text.
  - "length": true compares the LENGTH of the property instead of its value. Only for an int, a number or a list.
  - a "creationTime" filter has no "property_name": it compares when the record was created.
- limit: how many records to ask for, at most 100.`;

/**
 * The question, and what it may ask about.
 *
 * The collections are listed with their properties and their types, so the
 * model writes a filter the database can read.
 */
function shapeUserPrompt(input: QueryShapePromptInput): string {
  const lines = [`Question: ${input.question}`, "", "Collections you may search:"];
  for (const collection of input.collections) {
    lines.push(`- ${collection.name}`);
    for (const [property, type] of Object.entries(collection.propertyTypes)) {
      lines.push(`    ${property}: ${type}`);
    }
  }
  return lines.join("\n");
}

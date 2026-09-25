/**
 * The aggregation context: the numbers the database computed, as the model
 * reads them.
 *
 * The sibling of the environment context (`environment-context.ts`): the
 * retrieved records are turned into prompt text there, and the computed
 * statistics are turned into prompt text here. Both are the only place their
 * subject becomes prompt text, so a change to the format lands here and nowhere
 * else.
 *
 * The numbers are stated as what they are — numbers the database computed over
 * every record that matched — and never as an estimate. A model that is told
 * "about fifty records" writes "about fifty"; a model that is told "17 records"
 * writes "17". So the count is written out, and the metric names itself.
 *
 * The count of every record is not written twice: a group already says how many
 * records it holds, so the metric that repeats it is left out.
 */

import type {
  AggregateGroup,
  AggregateMetricValue,
  CollectionAggregation,
} from "../retrieval/aggregation-result";

/**
 * The numbers, as a block of prompt text.
 *
 * There is always a block: a turn whose aggregation failed has no statistics to
 * give, and saying so is better than leaving the model with nothing to read —
 * a model with no context fills the gap with a number of its own.
 */
export function buildAggregationContext(aggregations: readonly CollectionAggregation[]): string {
  const sections = aggregations.map(aggregationSection).filter((section) => section !== "");
  if (sections.length === 0) {
    return [
      HEADER,
      "",
      "No statistics could be computed for this question.",
      "",
      "INSTRUCTIONS FOR THIS RESPONSE:",
      "- Do NOT invent figures, counts or averages.",
      "- Tell the user the statistics could not be computed.",
      "- Answer from your own knowledge only if it is clearly framed as such.",
    ].join("\n");
  }
  return [
    HEADER,
    "",
    "These statistics were computed by the database over every record that matched. They are exact.",
    ...sections,
  ].join("\n");
}

/** What the section says about itself, before the numbers. */
const HEADER = "## AGGREGATION RESULTS";

/** One collection's numbers, as a section. */
function aggregationSection(aggregation: CollectionAggregation): string {
  const lines = [collectionHeading(aggregation)];
  for (const group of aggregation.groups) {
    lines.push(groupLine(group));
  }
  return lines.join("\n");
}

/**
 * The heading of a collection's numbers.
 *
 * It says how many records the numbers were computed over, and — when the
 * records were split — how they were split and into how many groups. A reader
 * (and a model) that knows the split can read the groups below it.
 */
function collectionHeading(aggregation: CollectionAggregation): string {
  const records = aggregation.groups.reduce((sum, group) => sum + group.count, 0);
  if (aggregation.groupBy === undefined) {
    return `### ${aggregation.collection} — ${records} record(s)`;
  }
  return `### ${aggregation.collection} — grouped by ${aggregation.groupBy}, ${aggregation.groups.length} group(s), ${records} record(s)`;
}

/** One group of records, as a line. */
function groupLine(group: AggregateGroup): string {
  const metrics = group.metrics.map(metricText).filter((text) => text !== "");
  const name =
    group.group === undefined
      ? `${group.count} record(s)`
      : `"${group.group}" (${group.count} record(s))`;
  return metrics.length === 0 ? `- ${name}` : `- ${name}: ${metrics.join("; ")}`;
}

/**
 * One metric, as a phrase.
 *
 * A metric with several values — the top occurrences of a text — is written as
 * the list it is; a metric with one is written as the number it is.
 */
function metricText(metric: AggregateMetricValue): string {
  const subject = metric.property === undefined ? "every record" : metric.property;
  if (metric.occurrences !== undefined) {
    const occurrences = metric.occurrences.map((one) => `"${one.value}" (${one.count})`).join(", ");
    return `${metric.metric} of ${subject}: ${occurrences}`;
  }
  if (metric.value === undefined) return "";
  // The count of every record is the group's own count: saying it twice helps
  // nobody.
  if (metric.property === undefined && metric.metric === "COUNT") return "";
  return `${metric.metric} of ${subject}: ${metric.value}`;
}

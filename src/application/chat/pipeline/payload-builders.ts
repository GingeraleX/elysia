import { recordContent, recordTitle } from "../../../domain/brain/environment-context";
import { chartFieldsOf } from "../../../domain/display/chart-fields";
import type { Messages } from "../../../domain/locales/types";
import type {
  AggregateMetricValue,
  CollectionAggregation,
} from "../../../domain/retrieval/aggregation-result";
import { chunkSpansOf } from "../../../domain/retrieval/parent-documents";
import type { ThreadMessage } from "../../../domain/retrieval/thread-messages";
import { asText } from "../../../shared/text";

/** The chart a set of records can be drawn as. */
export interface BarChart {
  title: string;
  description: string;
  x_axis_label: string;
  y_axis_label: string;
  data: { x_labels: (string | number)[]; y_values: { [k: string]: number[] } };
}

/** The chart a set of records is drawn as, as the payload the answer carries. */
export interface ChartPayload {
  type: "bar_chart";
  objects: Record<string, unknown>[];
  metadata: {
    collection_name: string;
    query_text: string;
    return_type: string;
    output_type: string;
  };
}

/**
 * The chart these records can be drawn as, or null when they cannot support
 * one.
 *
 * The fields are chosen by `chartFieldsOf`, which reads them the way a reader
 * would name them — so a chart of live business records is "the amount, by the
 * quote's name", not "the row id, by whatever string came first".
 *
 * The sentence under the title is written in the reader's language: the chart
 * is persisted with the turn, so its wording is stored in the language it was
 * drawn in.
 */
export function tryBuildBarChart(
  items: unknown[],
  collectionName: string,
  query: string,
  messages: Messages,
): BarChart | null {
  if (!items || items.length === 0) return null;

  const records = items as Record<string, unknown>[];
  const fields = chartFieldsOf(records);
  if (fields === null) return null;
  const { labelKey, valueKey } = fields;

  // Strategy 1: label + numeric → a bar per label, as high as the measure.
  if (valueKey !== null) {
    const slice = records.slice(0, 20);
    const x_labels = slice.map((record) => String(record[labelKey] ?? ""));
    const y_values: { [k: string]: number[] } = {};
    y_values[valueKey] = slice.map((record) => Number(record[valueKey] ?? 0));
    return {
      title: query.slice(0, 60),
      description: chartDescription(messages.chart.measureByLabel, {
        value: valueKey,
        label: labelKey,
        collection: collectionName,
      }),
      x_axis_label: labelKey,
      y_axis_label: valueKey,
      data: { x_labels, y_values },
    };
  }

  // Strategy 2: count by a categorical label field.
  const counts: Record<string, number> = {};
  for (const record of records) {
    const value = String(record[labelKey] ?? "unknown");
    counts[value] = (counts[value] ?? 0) + 1;
  }
  const sorted = Object.entries(counts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 15);
  const x_labels = sorted.map(([value]) => value);
  const y_values: { [k: string]: number[] } = { count: sorted.map(([, count]) => count) };
  return {
    title: query.slice(0, 60),
    description: chartDescription(messages.chart.countByLabel, {
      value: "count",
      label: labelKey,
      collection: collectionName,
    }),
    x_axis_label: labelKey,
    y_axis_label: "count",
    data: { x_labels, y_values },
  };
}

/** The chart's sentence, with the chart's own fields filled into it. */
function chartDescription(
  template: string,
  fields: { value: string; label: string; collection: string },
): string {
  return template
    .replace("{value}", fields.value)
    .replace("{label}", fields.label)
    .replace("{collection}", fields.collection);
}

/**
 * The durable fence a deterministic answer renders its records in.
 *
 * The same ```display_payload``` block the answer model would emit, written by
 * the tool instead: it is persisted with the turn and re-parsed on reload, and
 * the origin named in the metadata keeps separated sources labeled.
 */
export function displayPayloadFence(
  type: string,
  objects: Record<string, unknown>[],
  origin: { collection_name: string; query_text: string },
  metadata?: { return_type?: string; output_type?: string },
): string {
  const payload = {
    type,
    objects,
    metadata: {
      ...origin,
      return_type: metadata?.return_type ?? "objects",
      output_type: metadata?.output_type ?? "original",
    },
  };
  return `\`\`\`display_payload\n${JSON.stringify(payload)}\n\`\`\``;
}

/**
 * The chart these records are drawn as, as the payload the reader's answer
 * carries it in.
 *
 * `null` when the records cannot support a chart: the caller shows the rows
 * instead, because a reader who asked for a picture of the data is better
 * served by the data than by a picture of nothing.
 */
export function chartPayload(
  records: readonly Record<string, unknown>[],
  origin: { collection_name: string; query_text: string },
  messages: Messages,
): ChartPayload | null {
  const chart = tryBuildBarChart([...records], origin.collection_name, origin.query_text, messages);
  if (!chart) return null;
  return {
    type: "bar_chart",
    objects: [chart as unknown as Record<string, unknown>],
    metadata: {
      ...origin,
      return_type: "visualization",
      output_type: "chart",
    },
  };
}

/** The chart payload in the fence the answer carries it in. */
export function chartPayloadFence(payload: ChartPayload): string {
  return displayPayloadFence(payload.type, payload.objects, payload.metadata, {
    return_type: payload.metadata.return_type,
    output_type: payload.metadata.output_type,
  });
}

/**
 * The card the chat shows for one retrieved record.
 *
 * The title and the body come from the domain projections, so the card and
 * the text a re-ranker scores read the same fields.
 */
export function toDocumentPayload(
  item: Record<string, unknown>,
  collectionName: string,
): Record<string, unknown> {
  // Title: try common field names in priority order
  const title = recordTitle(item);

  // Author: try common author fields
  const author = asText(
    item.doc_author ??
      item.author ??
      item.ticket_author ??
      item.message_author ??
      item.created_by ??
      item.owner,
  );

  // Date: try common date fields
  const date = asText(
    item.doc_date ?? item.primary_date ?? item.created_at ?? item.ticket_updated_at ?? item.date,
  );

  // Content preview: main text field
  const content = recordContent(item);

  return {
    title,
    author,
    date,
    content,
    category: asText(item.category),
    collection_name: collectionName,
    // The spans of the chunks that answered from this record. A record that
    // answered as a whole has none: there is nothing to point at inside it.
    chunk_spans: chunkSpansOf(item),
    _REF_ID: asText(item._uuid ?? item._REF_ID),
  };
}

/**
 * The card the chat shows for one message.
 *
 * The shape is the one the frontend's message display reads: the message, who
 * wrote it, when, and the conversation it belongs to. `relevant` says whether
 * this is the message that answered the question — a message on its own is
 * never relevant, because the conversation around it is what makes it an
 * answer.
 */
export function toMessagePayload(message: ThreadMessage): Record<string, unknown> {
  return {
    relevant: message.relevant,
    conversation_id: message.conversationId,
    message_id: message.messageId,
    author: message.author,
    content: message.content,
    timestamp: message.timestamp,
  };
}

/**
 * The rows the chat shows for one aggregation.
 *
 * One row per group, with the group in the first column and each metric in a
 * column of its own. The column names say what the number is — "MEAN of
 * primary_value" — so a reader does not have to guess what a column holds, and
 * the row count is the number of groups the database returned.
 */
export function toAggregationRows(aggregation: CollectionAggregation): Record<string, unknown>[] {
  return aggregation.groups.map((group) => {
    const row: Record<string, unknown> = {};
    if (group.group !== undefined) row["group"] = group.group;
    row["records"] = group.count;
    for (const metric of group.metrics) {
      row[metricColumn(metric)] = metricValue(metric);
    }
    return row;
  });
}

/** The column a metric is shown in: its name, and the property it is over. */
function metricColumn(metric: AggregateMetricValue): string {
  return metric.property === undefined ? metric.metric : `${metric.metric} of ${metric.property}`;
}

/** The value of a metric, as the table shows it. */
function metricValue(metric: AggregateMetricValue): string | number {
  if (metric.occurrences !== undefined) {
    return metric.occurrences.map((one) => `${one.value} (${one.count})`).join(", ");
  }
  return metric.value ?? "";
}

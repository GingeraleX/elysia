import { recordContent, recordTitle } from "../../../domain/brain/environment-context";
import type {
  AggregateMetricValue,
  CollectionAggregation,
} from "../../../domain/retrieval/aggregation-result";
import { chunkSpansOf } from "../../../domain/retrieval/parent-documents";
import type { ThreadMessage } from "../../../domain/retrieval/thread-messages";
import { asText } from "../../../shared/text";

export function tryBuildBarChart(
  items: unknown[],
  collectionName: string,
  query: string,
): {
  title: string;
  description: string;
  x_axis_label: string;
  y_axis_label: string;
  data: { x_labels: (string | number)[]; y_values: { [k: string]: number[] } };
} | null {
  if (!items || items.length === 0) return null;

  const SKIP = new Set(["uuid", "_REF_ID", "ELYSIA_SUMMARY", "chunk_spans", "raw_details"]);
  const sample = items[0] as Record<string, unknown>;
  const keys = Object.keys(sample).filter((k) => !SKIP.has(k) && !k.startsWith("_"));

  // Find numeric fields (values that parse as finite numbers)
  const numericKeys = keys.filter((k) => {
    const v = sample[k];
    return typeof v === "number" && isFinite(v as number);
  });

  // Find short string label fields (categorical, not long-form text)
  const labelKeys = keys.filter((k) => {
    const v = sample[k];
    return typeof v === "string" && (v as string).length <= 60 && (v as string).length > 0;
  });

  // The first candidates are read once and checked: the index types are
  // `string | undefined`, and only a present key can name a column.
  const [labelKey] = labelKeys;
  const [valueKey] = numericKeys;

  // Strategy 1: label + numeric → scatter/bar of value per label
  if (labelKey !== undefined && valueKey !== undefined) {
    const slice = (items as Record<string, unknown>[]).slice(0, 20);
    const x_labels = slice.map((i) => String(i[labelKey] ?? ""));
    const y_values: { [k: string]: number[] } = {};
    y_values[valueKey] = slice.map((i) => Number(i[valueKey] ?? 0));
    return {
      title: query.slice(0, 60),
      description: `${valueKey} by ${labelKey} from ${collectionName}`,
      x_axis_label: labelKey,
      y_axis_label: valueKey,
      data: { x_labels, y_values },
    };
  }

  // Strategy 2: count by a categorical label field
  if (labelKey !== undefined) {
    const counts: Record<string, number> = {};
    for (const item of items as Record<string, unknown>[]) {
      const val = String(item[labelKey] ?? "unknown");
      counts[val] = (counts[val] ?? 0) + 1;
    }
    const sorted = Object.entries(counts)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 15);
    const x_labels = sorted.map(([k]) => k);
    const y_values: { [k: string]: number[] } = { count: sorted.map(([, v]) => v) };
    return {
      title: query.slice(0, 60),
      description: `Count by ${labelKey} from ${collectionName}`,
      x_axis_label: labelKey,
      y_axis_label: "count",
      data: { x_labels, y_values },
    };
  }

  return null;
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

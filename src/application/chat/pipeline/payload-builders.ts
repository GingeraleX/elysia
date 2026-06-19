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

export function toDocumentPayload(
  item: Record<string, unknown>,
  collectionName: string,
): Record<string, unknown> {
  const str = (v: unknown): string =>
    typeof v === "string" ? v : typeof v === "number" ? String(v) : "";

  // Title: try common field names in priority order
  const title =
    str(
      item.doc_title ??
        item.title ??
        item.name ??
        item.subject ??
        item.product_name ??
        item.service_name ??
        item.service ??
        item.heading,
    ) ||
    str(item.content).slice(0, 80) ||
    str(item.ELYSIA_SUMMARY).slice(0, 80) ||
    "Document";

  // Author: try common author fields
  const author = str(
    item.doc_author ??
      item.author ??
      item.ticket_author ??
      item.message_author ??
      item.created_by ??
      item.owner,
  );

  // Date: try common date fields
  const date = str(
    item.doc_date ?? item.primary_date ?? item.created_at ?? item.ticket_updated_at ?? item.date,
  );

  // Content preview: main text field
  const content = str(
    item.content ??
      item.ELYSIA_SUMMARY ??
      item.description ??
      item.product_description ??
      item.summary ??
      item.body,
  );

  return {
    title,
    author,
    date,
    content,
    category: str(item.category),
    collection_name: collectionName,
    chunk_spans: [],
    _REF_ID: str(item._uuid ?? item._REF_ID),
  };
}

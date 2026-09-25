/**
 * Which fields of a set of records a chart can be drawn from.
 *
 * A chart is two fields: the one that names each bar and the one that gives it
 * its height. Picking them by hand is what a reader would do — "the quote's
 * amount, by the quote's name" — and picking them by accident is what a chart
 * of row ids by row names is.
 *
 * So the fields are read in the order a reader would name them: the measure
 * first (an amount, a probability, a quantity), then the thing it belongs to.
 * The bookkeeping fields are never either: a row's id, the user who wrote it,
 * the moment it changed. A relation's id is not a value of its own either — a
 * partner id measures nothing.
 *
 * When the records carry no measure at all, the chart counts them per kind
 * instead. Counting is only honest over a field that groups rows, so a field
 * that names the row itself is not a kind: counting by it draws one bar of one
 * for every row, which says nothing.
 */

/** Fields that identify a row or say when it changed: never a measure, never a label. */
const TECHNICAL_FIELDS = new Set([
  "id",
  "uuid",
  "active",
  "company_id",
  "parent_id",
  "user_id",
  "create_uid",
  "write_uid",
  "create_date",
  "write_date",
  "display_name",
  "lang",
  "tz",
  "__type",
  "__last_update",
  "chunk_spans",
  "raw_details",
  "ELYSIA_SUMMARY",
]);

/**
 * Fields that hold prose.
 *
 * A text is not a kind and not a measure: counting the rows by their body
 * would draw one bar per distinct paragraph, which says nothing about the
 * records.
 */
const PROSE_FIELDS = new Set([
  "content",
  "text",
  "body",
  "description",
  "comment",
  "comments",
  "notes",
  "snippet",
  "message",
  "html",
  "raw_content",
]);

/**
 * The fields that name a row, in the order they are preferred.
 *
 * Exact matches only: a field like `filename` contains "name" but names a
 * file, not the thing in it.
 */
const IDENTITY_FIELDS = [
  "name",
  "title",
  "doc_title",
  "subject",
  "label",
  "code",
  "ref",
  "number",
  "product_name",
  "partner_name",
  "customer_name",
];

/**
 * The fields that measure something, in the order they are preferred.
 *
 * Matched as a fragment, because a system's own names qualify them: an order's
 * total is `amount_total` and a lead's is `probability`.
 */
const MEASURE_FIELDS = [
  "amount",
  "total",
  "price",
  "qty",
  "quantity",
  "revenue",
  "value",
  "score",
  "probability",
  "rating",
  "percent",
  "margin",
  "tax",
  "cost",
  "count",
];

/** The fields that group rows into kinds, in the order they are preferred. */
const CATEGORY_FIELDS = [
  "category",
  "type",
  "status",
  "state",
  "kind",
  "stage",
  "group",
  "origin",
  "source",
  "country",
  "collection_name",
  "collection",
  "department",
  "team",
];

/** The two fields a chart is drawn from. */
export interface ChartFields {
  /** The field whose values name the bars. */
  labelKey: string;
  /**
   * The field whose values are the bar heights.
   *
   * Null when the records carry no measure and the chart counts them per kind
   * instead.
   */
  valueKey: string | null;
}

/**
 * A field that holds a relation's id rather than a value of its own.
 *
 * `partner_id` is a number, and charting it measures nothing but the database's
 * numbering.
 */
function isRelationField(key: string): boolean {
  return /(^|_)ids?$/.test(key);
}

/** The first field of the list that is exactly one of the names. */
function pickExact(fields: readonly string[], names: readonly string[]): string | undefined {
  for (const name of names) {
    const found = fields.find((field) => field.toLowerCase() === name);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** The first field of the list whose name contains one of the fragments. */
function pickByFragment(
  fields: readonly string[],
  fragments: readonly string[],
): string | undefined {
  for (const fragment of fragments) {
    const found = fields.find((field) => field.toLowerCase().includes(fragment));
    if (found !== undefined) return found;
  }
  return undefined;
}

/**
 * The fields a chart of these records can be drawn from, or null when the
 * records cannot support one.
 *
 * The first record is the sample: a set of records is read as one shape, and a
 * record that carries a field the first one lacks is not a field of the set.
 */
export function chartFieldsOf(items: readonly Record<string, unknown>[]): ChartFields | null {
  const sample = items[0];
  if (sample === undefined) return null;

  const keys = Object.keys(sample).filter(
    (key) =>
      !TECHNICAL_FIELDS.has(key) &&
      !PROSE_FIELDS.has(key) &&
      !key.startsWith("_") &&
      !isRelationField(key),
  );

  const numeric = keys.filter((key) => {
    const value = sample[key];
    return typeof value === "number" && Number.isFinite(value);
  });
  const textual = keys.filter((key) => {
    const value = sample[key];
    return typeof value === "string" && value.length > 0 && value.length <= 60;
  });

  // A measure and a label: the chart the reader asked for.
  const valueKey = pickByFragment(numeric, MEASURE_FIELDS) ?? numeric[0];
  if (valueKey !== undefined) {
    const labelKey = pickExact(textual, IDENTITY_FIELDS) ?? textual[0];
    if (labelKey !== undefined) return { labelKey, valueKey };
  }

  // No measure: count the rows per kind. A field that names the row is not a
  // kind — counting by it draws one bar of one for every row.
  const labelKey =
    pickExact(textual, CATEGORY_FIELDS) ??
    pickByFragment(textual, CATEGORY_FIELDS) ??
    textual.find((field) => !IDENTITY_FIELDS.includes(field.toLowerCase()));
  if (labelKey === undefined) return null;

  return { labelKey, valueKey: null };
}

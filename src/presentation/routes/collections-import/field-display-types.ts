/**
 * How a field should be displayed, guessed from its name and sample values.
 *
 * Pure and I/O-free: no client, no file, no settings. It is the one part of the
 * import preview that can be exhaustively tested, and it decides what the user
 * sees in the confirm step — an `image` field rendered as text is the difference
 * between a gallery and a column of URLs.
 */

/**
 * Detect a display type for each field using field-name keywords + sample-value heuristics.
 * Falls back to "text" for unrecognised fields.
 * All decisions are case-insensitive and pure (no I/O, unit-testable).
 */
export function detectFieldDisplayTypes(
  fields: string[],
  sampleRecords: Record<string, unknown>[],
): Record<string, string> {
  const result: Record<string, string> = {};

  for (const field of fields) {
    const lower = field.toLowerCase();
    // Split on underscores, hyphens, spaces and dots so compound names like
    // "image_url", "source-link", "created at" are matched segment-by-segment.
    // This avoids the \b word-boundary limitation where `_` is a \w character.
    const segments = lower.split(/[_\-\s.]+/).filter(Boolean);
    const hasSeg = (keywords: string[]) => segments.some((s) => keywords.includes(s));
    // The same joined form, so the two names that are only special as a pair
    // (`created_at` is a date, `created_by` is a person) match whatever separator
    // the file used: a CSV header often says "created-at" or "created at".
    const joined = segments.join("_");

    // Collect sample values for this field (up to 10 non-null)
    const sampleValues = sampleRecords
      .map((r) => r[field])
      .filter((v) => v != null && v !== "")
      .slice(0, 10)
      .map(String);

    // ── Image (segment or full-name match)
    if (
      hasSeg([
        "image",
        "img",
        "photo",
        "picture",
        "thumbnail",
        "avatar",
        "banner",
        "cover",
        "portrait",
      ])
    ) {
      result[field] = "image";
      continue;
    }

    // ── URL / link
    if (hasSeg(["url", "href", "link", "website", "webpage", "source", "uri"])) {
      result[field] = "link";
      continue;
    }

    // ── Person / contact
    if (
      hasSeg([
        "email",
        "phone",
        "mobile",
        "tel",
        "contact",
        "address",
        "nombre",
        "person",
        "user",
        "customer",
        "client",
        "employee",
        "staff",
        "member",
      ])
    ) {
      result[field] = "person";
      continue;
    }

    // ── Event / temporal
    if (
      hasSeg(["date", "time", "timestamp", "start", "end", "deadline", "schedule", "due"]) ||
      joined === "created_at" ||
      joined === "updated_at"
    ) {
      result[field] = "event";
      continue;
    }

    // ── Product
    if (
      hasSeg([
        "product",
        "item",
        "sku",
        "barcode",
        "catalog",
        "price",
        "cost",
        "amount",
        "euro",
        "usd",
        "gbp",
        "currency",
        "revenue",
        "total",
        "salary",
        "budget",
      ])
    ) {
      result[field] = "product";
      continue;
    }

    // ── Document
    if (
      hasSeg([
        "document",
        "doc",
        "file",
        "attachment",
        "pdf",
        "article",
        "wiki",
        "page",
        "chapter",
        "section",
        "report",
      ])
    ) {
      result[field] = "document";
      continue;
    }

    // ── Numeric → chart_bar (detect from sample values if no keyword match)
    const allNumeric = sampleValues.length > 0 && sampleValues.every((v) => !isNaN(Number(v)));
    if (
      allNumeric ||
      hasSeg([
        "count",
        "qty",
        "quantity",
        "score",
        "rating",
        "rank",
        "index",
        "num",
        "number",
        "percentage",
        "percent",
        "avg",
        "average",
        "sum",
        "volume",
      ])
    ) {
      result[field] = "chart_bar";
      continue;
    }

    // ── Image URL detected from value samples
    if (sampleValues.some((v) => /^https?:\/\/.+\.(png|jpe?g|gif|webp|svg|bmp)/i.test(v))) {
      result[field] = "image";
      continue;
    }

    // ── URL detected from value samples
    if (sampleValues.some((v) => /^https?:\/\//i.test(v))) {
      result[field] = "link";
      continue;
    }

    // ── Default
    result[field] = "text";
  }

  return result;
}

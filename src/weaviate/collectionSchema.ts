/**
 * Canonical data-collection schema.
 *
 * Mirrors `elysia/api/services/ingestion.py::index_to_weaviate` (the original
 * Python pipeline) and the property list of the legacy
 * `services/weaviate-collection.ts` service. It is the single list the live
 * write paths use:
 *
 *   - routes/data-import.ts   (POST /api/import/start)
 *   - index.ts                (/ws/query → process_collection)
 *
 * Before this module existed each of those declared its own properties — the
 * import route a six-property subset, the websocket path a thirteen-property
 * one — so the same rows rendered with completely different report columns
 * depending on which path happened to write them. Keeping one list here means
 * a collection looks the same however it was created, and `ensureCollectionSchema`
 * can grow an older class in place instead of silently dropping the rich
 * fields it does not know yet.
 */

export type WeaviateDataType =
  | "text"
  | "text[]"
  | "int"
  | "int[]"
  | "number"
  | "number[]"
  | "boolean"
  | "date";

export interface CollectionProperty {
  name: string;
  dataType: WeaviateDataType[];
  description?: string;
}

/** Bookkeeping every record carries, whichever path wrote it. */
export const CORE_PROPERTIES: CollectionProperty[] = [
  { name: "record_id", dataType: ["text"], description: "Unique record identifier" },
  { name: "content", dataType: ["text"], description: "Main content field — embedded for vector search" },
  { name: "tenant_id", dataType: ["text"], description: "Tenant ID for multi-tenancy" },
  { name: "source_type", dataType: ["text"], description: "Source type (text, csv, pdf, image)" },
  { name: "file_name", dataType: ["text"], description: "Original file name" },
  { name: "chunk_index", dataType: ["int"], description: "Chunk index for multi-part documents" },
];

/** Business fields extracted by the ingestion engine. */
export const RICH_PROPERTIES: CollectionProperty[] = [
  { name: "category", dataType: ["text"], description: "Business category (Staff Profile, Financial Report, etc.)" },
  { name: "keywords", dataType: ["text[]"], description: "Keywords for hybrid / BM25 search" },
  { name: "primary_date", dataType: ["text"], description: "Primary date of the record (YYYY-MM-DD)" },
  { name: "primary_value", dataType: ["number"], description: "Primary numeric value (price, amount, score…)" },
  { name: "status", dataType: ["text"], description: "Record status (Open/Closed/Active…)" },
  { name: "priority", dataType: ["text"], description: "Priority level (High/Medium/Low)" },
  { name: "image_url", dataType: ["text"], description: "Image URL for product/person display cards" },
  { name: "chart_labels", dataType: ["text[]"], description: "X-axis labels for chart rendering" },
  { name: "chart_values", dataType: ["number[]"], description: "Y-axis numeric values for chart rendering" },
  {
    name: "raw_details",
    dataType: ["text"],
    description: "Full structured payload as JSON string (absolute truth for LLM)",
  },
  { name: "source_filename", dataType: ["text"], description: "File the record was extracted from" },

  // ── Ticket / issue fields ────────────────────────────────────────────────
  { name: "ticket_url", dataType: ["text"], description: "URL to the original ticket/issue" },
  { name: "ticket_author", dataType: ["text"], description: "Author/reporter of the ticket" },
  { name: "ticket_updated_at", dataType: ["text"], description: "Last updated date of the ticket" },
  { name: "ticket_comments", dataType: ["int"], description: "Number of comments on the ticket" },

  // ── Product / ecommerce fields ───────────────────────────────────────────
  { name: "product_name", dataType: ["text"], description: "Product name" },
  { name: "product_brand", dataType: ["text"], description: "Product brand" },
  { name: "product_category", dataType: ["text"], description: "Product category" },
  { name: "product_subcategory", dataType: ["text"], description: "Product subcategory" },
  { name: "product_price", dataType: ["number"], description: "Product price" },
  { name: "product_rating", dataType: ["number"], description: "Product rating (0-5)" },
  { name: "product_colors", dataType: ["text[]"], description: "Available colors" },
  { name: "product_tags", dataType: ["text[]"], description: "Product tags" },
  { name: "product_description", dataType: ["text"], description: "Product description" },

  // ── Conversation / thread fields ─────────────────────────────────────────
  { name: "conversation_id", dataType: ["text"], description: "Conversation/thread identifier" },
  {
    name: "conversation_messages",
    dataType: ["text"],
    description: "JSON array of messages: [{author, content, timestamp, relevant}]",
  },

  // ── Single message fields ────────────────────────────────────────────────
  { name: "message_author", dataType: ["text"], description: "Author of the message" },
  { name: "message_timestamp", dataType: ["text"], description: "Timestamp of the message (ISO 8601)" },

  // ── Document / knowledge base fields ─────────────────────────────────────
  { name: "doc_title", dataType: ["text"], description: "Document title" },
  { name: "doc_author", dataType: ["text"], description: "Document author" },
  { name: "doc_date", dataType: ["text"], description: "Document publication date" },
  { name: "doc_collection_name", dataType: ["text"], description: "Source collection/dataset name" },
];

/** The full property list a collection is created with. */
export const COLLECTION_PROPERTIES: CollectionProperty[] = [
  ...CORE_PROPERTIES,
  ...RICH_PROPERTIES,
];

/** Body for POST /v1/schema. Vectors are supplied by us, never by Weaviate. */
export function buildCollectionClass(className: string, description = `Collection for ${className}`) {
  return {
    class: className,
    description,
    vectorizer: "none",
    vectorIndexType: "hnsw",
    properties: COLLECTION_PROPERTIES,
  };
}

/**
 * Report-column vocabulary the explorer understands (apps' DataTable renders a
 * different icon per value). Anything unknown falls back to `text` there.
 */
export type DisplayType = "text" | "text[]" | "number" | "number[]" | "boolean" | "uuid" | "object" | "object[]";

export function toDisplayType(dataTypes: readonly string[] | string | undefined): DisplayType {
  const dt = Array.isArray(dataTypes) ? dataTypes[0] : dataTypes;
  switch (dt) {
    case "text[]":
    case "string[]":
      return "text[]";
    case "int":
    case "int[]":
    case "number":
    case "number[]":
      return Array.isArray(dataTypes) && String(dataTypes[0]).endsWith("[]") ? "number[]" : "number";
    case "boolean":
      return "boolean";
    case "uuid":
      return "uuid";
    case "object":
      return "object";
    case "object[]":
      return "object[]";
    default:
      return "text";
  }
}

/** Same mapping, inferred from a value that has no schema entry (flattened JSON). */
export function inferDisplayType(value: unknown): DisplayType {
  if (Array.isArray(value)) {
    return value.some((v) => typeof v === "number") ? "number[]" : "text[]";
  }
  if (typeof value === "number") return "number";
  if (typeof value === "boolean") return "boolean";
  if (value !== null && typeof value === "object") return "object";
  return "text";
}

/**
 * Map an extracted record onto the canonical property bag.
 *
 * Both live write paths go through here so a row written by the JSON import
 * route and the same row written by the websocket pipeline are byte-identical:
 * same fields, same normalisation, and `raw_details` always carrying the whole
 * original record so nothing is lost to the fixed property list.
 */
export function buildRecordProperties(opts: {
  record?: Record<string, any> | null;
  content: string;
  tenantId: string;
  chunkIndex?: number;
  sourceType?: string;
  fileName?: string;
  recordId?: string;
}): Record<string, unknown> {
  const record = (opts.record ?? {}) as Record<string, any>;

  const str = (value: unknown): string =>
    value === undefined || value === null ? "" : typeof value === "string" ? value : String(value);

  const num = (value: unknown): number => {
    if (typeof value === "number") return Number.isFinite(value) ? value : 0;
    if (value === null || value === undefined || value === "") return 0;
    // Same normalisation as the Python pipeline: drop currency symbols and labels,
    // then read the last separator as the decimal one, so both "1.900,50" and
    // "1,900.50" become 1900.5 instead of NaN → 0.
    let clean = String(value).replace(/[^0-9.,+-]/g, "");
    const lastComma = clean.lastIndexOf(",");
    const lastDot = clean.lastIndexOf(".");
    if (lastComma > -1 && lastDot > -1) {
      clean = lastComma > lastDot
        ? clean.replace(/\./g, "").replace(",", ".")
        : clean.replace(/,/g, "");
    } else if (lastComma > -1) {
      clean = clean.replace(",", ".");
    }
    const parsed = Number(clean);
    return Number.isFinite(parsed) ? parsed : 0;
  };

  const textArray = (value: unknown): string[] =>
    Array.isArray(value) ? value.map(String) : value ? [String(value)] : [];

  const numberArray = (value: unknown): number[] =>
    Array.isArray(value) ? value.map(num) : [];

  const fileName = opts.fileName || str(record.source_filename) || str(record.file_name);
  const rawDetails = record.raw_details ?? record;

  return {
    // ── Bookkeeping ──────────────────────────────────────────────────────
    record_id:
      opts.recordId ||
      str(record.record_id ?? record.id) ||
      `${fileName || "record"}#${opts.chunkIndex ?? 0}`,
    content: opts.content || str(record.content),
    tenant_id: opts.tenantId,
    source_type: opts.sourceType || str(record.source_type) || "imported",
    file_name: fileName || "unknown",
    chunk_index: opts.chunkIndex ?? 0,

    // ── Business fields ──────────────────────────────────────────────────
    category: str(record.category),
    keywords: textArray(record.keywords),
    primary_date: str(record.primary_date),
    primary_value: num(record.primary_value),
    status: str(record.status),
    priority: str(record.priority),
    image_url: str(record.image_url),
    chart_labels: textArray(record.chart_labels),
    chart_values: numberArray(record.chart_values),
    raw_details:
      typeof rawDetails === "string" ? rawDetails : JSON.stringify(rawDetails ?? {}),
    source_filename: fileName,

    // ── Ticket fields ────────────────────────────────────────────────────
    ticket_url: str(record.ticket_url),
    ticket_author: str(record.ticket_author),
    ticket_updated_at: str(record.ticket_updated_at),
    ticket_comments: num(record.ticket_comments),

    // ── Product fields ───────────────────────────────────────────────────
    product_name: str(record.product_name),
    product_brand: str(record.product_brand),
    product_category: str(record.product_category),
    product_subcategory: str(record.product_subcategory),
    product_price: num(record.product_price),
    product_rating: num(record.product_rating),
    product_colors: textArray(record.product_colors),
    product_tags: textArray(record.product_tags),
    product_description: str(record.product_description),

    // ── Conversation fields ───────────────────────────────────────────────
    conversation_id: str(record.conversation_id),
    conversation_messages:
      typeof record.conversation_messages === "string"
        ? record.conversation_messages
        : JSON.stringify(record.conversation_messages ?? []),

    // ── Single message fields ────────────────────────────────────────────
    message_author: str(record.message_author),
    message_timestamp: str(record.message_timestamp),

    // ── Document fields ──────────────────────────────────────────────────
    doc_title: str(record.doc_title ?? record.title),
    doc_author: str(record.doc_author ?? record.author),
    doc_date: str(record.doc_date ?? record.primary_date),
    doc_collection_name: str(record.doc_collection_name) || fileName,
  };
}

type SchemaClient = {
  schema: {
    classGetter: () => { withClassName: (n: string) => { do: () => Promise<any> } };
    classCreator: () => { withClass: (c: any) => { do: () => Promise<any> } };
    propertyCreator: () => {
      withClassName: (n: string) => {
        withProperty: (p: any) => { do: () => Promise<any> };
      };
    };
  };
};

/**
 * Create the class when it is missing, and add whichever canonical properties
 * an older class is short of.
 *
 * Growing the schema in place matters: collections written by the legacy
 * import path only have six properties, and Weaviate rejects an insert that
 * carries an undeclared one. Without this, re-importing into such a collection
 * silently drops every rich field.
 *
 * Returns the property names that exist once the call settles, so callers can
 * avoid writing fields the server refused.
 */
export async function ensureCollectionSchema(
  client: SchemaClient,
  className: string,
  description?: string
): Promise<{ created: boolean; added: string[]; properties: string[] }> {
  let existing: any = null;
  try {
    existing = await client.schema.classGetter().withClassName(className).do();
  } catch {
    existing = null;
  }

  if (!existing || !existing.class) {
    await client.schema.classCreator().withClass(buildCollectionClass(className, description)).do();
    return {
      created: true,
      added: COLLECTION_PROPERTIES.map((p) => p.name),
      properties: COLLECTION_PROPERTIES.map((p) => p.name),
    };
  }

  const present = new Set<string>(
    (existing.properties || []).map((p: any) => p.name as string)
  );
  const missing = COLLECTION_PROPERTIES.filter((p) => !present.has(p.name));
  const added: string[] = [];

  for (const property of missing) {
    try {
      await client.schema
        .propertyCreator()
        .withClassName(className)
        .withProperty(property)
        .do();
      added.push(property.name);
    } catch (error) {
      // A concurrent writer may have added it first — that is success for us.
      const message = error instanceof Error ? error.message : String(error);
      if (!/already (has|exists)|exists/i.test(message)) {
        console.warn(`[collectionSchema] Could not add ${className}.${property.name}: ${message}`);
      }
    }
  }

  return {
    created: false,
    added,
    properties: [...present, ...added],
  };
}

/**
 * Environment context: Weaviate records → the block the model reads.
 *
 * `format_environment_context()` from the Python tree, plus the two helpers it
 * needs: reading `raw_details` and guessing the company identity from record
 * metadata. This is the only place a retrieved record is turned into prompt
 * text, so a change to the context format lands here and nowhere else.
 */

import { asText } from "../../shared/text";

export interface EnvRecord {
  category?: string;
  content?: string;
  source_filename?: string;
  primary_date?: string;
  primary_value?: number | string;
  raw_details?: string | Record<string, unknown>;
  chart_labels?: string[];
  chart_values?: number[];
  status?: string;
  priority?: string;
  image_url?: string;
  // Ticket
  ticket_url?: string;
  ticket_author?: string;
  ticket_updated_at?: string;
  ticket_comments?: number;
  // Product
  product_name?: string;
  product_brand?: string;
  product_category?: string;
  product_subcategory?: string;
  product_price?: number;
  product_rating?: number;
  product_colors?: string[];
  product_tags?: string[];
  product_description?: string;
  // Conversation / thread
  conversation_id?: string;
  conversation_messages?: Array<{
    author: string;
    content: string;
    timestamp: string;
    relevant: boolean;
  }>;
  // Single message
  message_author?: string;
  message_timestamp?: string;
  // Document
  doc_title?: string;
  doc_author?: string;
  doc_date?: string;
  doc_collection_name?: string;
  [key: string]: unknown;
}

/**
 * The heading a retrieved record states for itself.
 *
 * Empty when the record names itself in no title field — the body is then the
 * whole of it, and a title made of the body's first words would only repeat it.
 */
export function recordHeading(item: Record<string, unknown>): string {
  return asText(
    item.doc_title ??
      item.title ??
      item.name ??
      item.subject ??
      item.product_name ??
      item.service_name ??
      item.service ??
      item.heading,
  );
}

/**
 * The display title of a retrieved record.
 *
 * One place, so the document card the chat shows, the source the turn trace
 * records and the text a re-ranker scores all name the same thing.
 */
export function recordTitle(item: Record<string, unknown>): string {
  return (
    recordHeading(item) ||
    asText(item.content).slice(0, 80) ||
    asText(item.ELYSIA_SUMMARY).slice(0, 80) ||
    "Document"
  );
}

/**
 * The body of a retrieved record: the text a reader would read.
 *
 * The same fields the document card shows, in the same order, so what a
 * re-ranker scores is what the user is shown.
 */
export function recordContent(item: Record<string, unknown>): string {
  return asText(
    item.content ??
      item.ELYSIA_SUMMARY ??
      item.description ??
      item.product_description ??
      item.summary ??
      item.body,
  );
}

function parseRawDetails(
  raw: string | Record<string, unknown> | undefined,
): Record<string, unknown> {
  if (!raw) return {};
  if (typeof raw === "object") return raw as Record<string, unknown>;
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

/**
 * Detects the company/identity from retrieved records.
 * Ports: remote/elysia/elysia/api/utils/verticals.py detect_corporate_identity()
 *
 * Scans source_filename and raw_details.company_name to find the most
 * frequent entity — used to inject a dynamic persona into the system prompt.
 */
export function detectCorporateIdentity(results: EnvRecord[]): string {
  const candidates: string[] = [];

  for (const r of results) {
    // 1. Explicit company_name in raw_details
    const raw = parseRawDetails(r.raw_details);
    if (raw.company_name && typeof raw.company_name === "string") {
      candidates.push(raw.company_name);
    }

    // 2. Guess from source_filename separators (e.g. "Studio Martelli - Financials.pdf")
    const fn = String(r.source_filename ?? "");
    const separators = [" - ", " — ", " – "];
    for (const sep of separators) {
      if (fn.includes(sep)) {
        candidates.push((fn.split(sep)[0] ?? fn).trim());
        break;
      }
    }
  }

  if (candidates.length === 0) return "";

  // Return most frequent candidate
  const freq = candidates.reduce(
    (acc, c) => {
      acc[c] = (acc[c] || 0) + 1;
      return acc;
    },
    {} as Record<string, number>,
  );

  const [mostFrequent] = Object.entries(freq).sort((a, b) => b[1] - a[1]);
  return mostFrequent?.[0] ?? "";
}

/**
 * Formats Weaviate search results (environment objects) into a rich context
 * string for the LLM — mirrors format_environment_context() in brain.py.
 *
 * @param results - Flat array of Weaviate result objects (from any tool)
 * @param emptyNotice - Text used when there are no results. `""` drops the
 *   knowledge-base wording entirely, for turns answered from another source
 *   (web search) where "import documents" guidance would be wrong.
 * @returns Formatted context string ready to be appended to the LLM prompt
 */
export function formatEnvironmentContext(results: EnvRecord[], emptyNotice?: string): string {
  if (!results || results.length === 0) {
    if (emptyNotice !== undefined) return emptyNotice;
    return `No matching documents were found in the knowledge base for this query.

INSTRUCTIONS FOR THIS RESPONSE:
- Do NOT say "I don't have access" or imply a technical limitation — the system is working correctly but this specific topic is not covered by the imported documents.
- Respond in the SAME LANGUAGE as the user's question.
- Tell the user clearly: the knowledge base does not contain documents covering this topic yet.
- Suggest they go to the **Data** tab to import relevant documents (PDFs, CSV files, etc.).
- If the question is conversational (greeting, meta request), answer it directly without mentioning documents.`;
  }

  const blocks: string[] = [];
  let validCount = 0;

  const today = new Date().toLocaleDateString("en-GB"); // DD/MM/YYYY

  for (const res of results) {
    const category = res.category ?? "General";
    const content = res.content ?? "";
    const source = res.source_filename ?? "Unknown";
    const pDate = res.primary_date;
    const pVal = res.primary_value;

    // ── SANITIZATION FILTER ──────────────────────────────────────────
    // Prevent the system prompt itself from being fed back into the LLM context
    if (
      String(source).includes("SystemCoreDirective") ||
      String(content).includes("SystemCoreDirective")
    ) {
      continue;
    }
    // ─────────────────────────────────────────────────────────────────

    const rawDetails = parseRawDetails(
      res.raw_details as string | Record<string, unknown> | undefined,
    );
    validCount++;

    let block = `
[RECORD #${validCount}]
> **SOURCE:** ${source}
> **CATEGORY:** ${String(category).toUpperCase()}
> **REFERENCE DATE:** ${pDate ?? "N/A"}
> **MAIN VALUE:** ${pVal ?? 0}
> **NARRATIVE CONTEXT:** ${content}
`;

    // Inject raw data as "Absolute Truth"
    const rawEntries = Object.entries(rawDetails);
    if (rawEntries.length > 0) {
      block += "> **TECHNICAL DETAILS (Absolute Truth):**\n";
      for (const [k, v] of rawEntries) {
        const lk = k.toLowerCase();
        const isCurrency = ["cost", "price", "value", "total", "amount"].some((x) =>
          lk.includes(x),
        );
        const valStr = isCurrency ? `$${v}` : String(v);
        block += `  - ${k}: ${valStr}\n`;
      }
    }

    // Inject status and priority if present
    if (res.status && String(res.status).trim()) {
      block += `> **STATUS:** ${res.status}\n`;
    }
    if (res.priority && String(res.priority).trim()) {
      block += `> **PRIORITY:** ${res.priority}\n`;
    }

    // Inject chart data — critical for visualization-aware responses
    const chartLabels = Array.isArray(res.chart_labels) ? (res.chart_labels as string[]) : [];
    const chartValues = Array.isArray(res.chart_values) ? (res.chart_values as number[]) : [];
    if (chartLabels.length > 0 && chartValues.length > 0) {
      block += `> **CHART DATA AVAILABLE:**\n`;
      block += `>   labels: [${chartLabels.join(", ")}]\n`;
      block += `>   values: [${chartValues.join(", ")}]\n`;
      block += `>   → Emit a chart_payload using this data in your response.\n`;
    }

    // Inject ticket fields
    if (res.ticket_url || res.ticket_author) {
      block += `> **TICKET DATA:**\n`;
      if (res.ticket_author) block += `>   author: ${res.ticket_author}\n`;
      if (res.ticket_url) block += `>   url: ${res.ticket_url}\n`;
      if (res.ticket_updated_at) block += `>   updated_at: ${res.ticket_updated_at}\n`;
      if (res.ticket_comments !== undefined) block += `>   comments: ${res.ticket_comments}\n`;
      block += `>   → Emit a ticket display_payload for this record.\n`;
    }

    // Inject product fields
    if (res.product_name || res.product_brand) {
      block += `> **PRODUCT DATA:**\n`;
      if (res.product_name) block += `>   name: ${res.product_name}\n`;
      if (res.product_brand) block += `>   brand: ${res.product_brand}\n`;
      if (res.product_price) block += `>   price: ${res.product_price}\n`;
      if (res.product_rating) block += `>   rating: ${res.product_rating}\n`;
      if (res.product_category) block += `>   category: ${res.product_category}\n`;
      if (res.product_subcategory) block += `>   subcategory: ${res.product_subcategory}\n`;
      if (res.product_description) block += `>   description: ${res.product_description}\n`;
      if (res.image_url) block += `>   image: ${res.image_url}\n`;
      if (Array.isArray(res.product_colors) && (res.product_colors as string[]).length > 0)
        block += `>   colors: [${(res.product_colors as string[]).join(", ")}]\n`;
      if (Array.isArray(res.product_tags) && (res.product_tags as string[]).length > 0)
        block += `>   tags: [${(res.product_tags as string[]).join(", ")}]\n`;
      block += `>   → Emit an ecommerce display_payload for this record.\n`;
    }

    // Inject conversation messages
    const convMessages = Array.isArray(res.conversation_messages)
      ? (res.conversation_messages as Array<{
          author: string;
          content: string;
          timestamp: string;
          relevant: boolean;
        }>)
      : [];
    if (convMessages.length > 0 || res.conversation_id) {
      block += `> **CONVERSATION DATA:** id=${res.conversation_id ?? "unknown"}, messages=${convMessages.length}\n`;
      convMessages.slice(0, 3).forEach((m) => {
        block += `>   [${m.timestamp ?? ""}] ${m.author ?? "?"}: ${String(m.content ?? "").slice(0, 100)}\n`;
      });
      block += `>   → Emit a conversation display_payload for this record.\n`;
    }

    // Inject single message fields
    if (res.message_author) {
      block += `> **MESSAGE DATA:** author=${res.message_author}, timestamp=${res.message_timestamp ?? "unknown"}\n`;
      block += `>   → Emit a message display_payload for this record.\n`;
    }

    // Inject document fields
    if (res.doc_title) {
      block += `> **DOCUMENT DATA:** title="${res.doc_title}"`;
      if (res.doc_author) block += `, author=${res.doc_author}`;
      if (res.doc_date) block += `, date=${res.doc_date}`;
      block += `\n>   → Emit a document display_payload for this record.\n`;
    }

    blocks.push(block);
  }

  if (blocks.length === 0) {
    return "No relevant documents found after filtering.";
  }

  const footer =
    "\n\n(REMINDER: Answer the question directly. Do NOT explain how you searched for the data.)";

  return `TODAY: ${today}\n\n${blocks.join("\n")}${footer}`;
}

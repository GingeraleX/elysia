/**
 * The record shape every extraction path produces.
 *
 * Lives here rather than in the engine so the parsing helpers, the local and
 * cloud extractors and the persistence layer can all name the same type without
 * importing the module that happens to build it.
 */
export interface ExtractedRecord {
  content: string;
  category: string;
  keywords: string[];
  primary_date: string | null;
  primary_value: unknown;
  status: string;
  priority: string;
  image_url: string;
  chart_labels: string[];
  chart_values: number[];
  raw_details: unknown;
  source_filename?: string;
  // ── Ticket / issue display fields ──────────────────────────────────
  ticket_url?: string;
  ticket_author?: string;
  ticket_updated_at?: string;
  ticket_comments?: number;
  // ── Product / ecommerce display fields ─────────────────────────────
  product_name?: string;
  product_brand?: string;
  product_category?: string;
  product_subcategory?: string;
  product_price?: number;
  product_rating?: number;
  product_colors?: string[];
  product_tags?: string[];
  product_description?: string;
  // ── Conversation / thread display fields ───────────────────────────
  conversation_id?: string;
  conversation_messages?: Array<{
    author: string;
    content: string;
    timestamp: string;
    relevant: boolean;
  }>;
  // ── Single message display fields ──────────────────────────────────
  message_author?: string;
  message_timestamp?: string;
  // ── Document display fields ────────────────────────────────────────
  doc_title?: string;
  doc_author?: string;
  doc_date?: string;
  doc_collection_name?: string;
}

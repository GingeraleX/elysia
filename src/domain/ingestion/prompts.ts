/**
 * The extraction prompts.
 *
 * Pure strings with one interpolation each: no imports, no transport, no state.
 * They used to sit between the URL helpers and the cloud client, which meant a
 * test that only wanted to compare prompt text had to load the whole engine.
 */

/** The 7 canonical business categories (English keys — stored in Weaviate schema) */
export const BUSINESS_CATEGORIES = [
  "Staff Profile",
  "Operational Procedure",
  "Service Catalog",
  "Client Record",
  "Supplier Record",
  "Financial Transaction",
  "Financial Report",
] as const;

// ─────────────────────────────────────────────────
// EXTRACTION PROMPT
// Full bilingual (Italian-primary) port of importer.py V6.0 FINAL GOLDEN
// Includes all structural repair rules (TIPO A-F) and semantic parsing hints.
// ─────────────────────────────────────────────────

export function buildExtractionPrompt(context: string): string {
  return `You are a Senior Data Engineer. Extract structured JSON from corporate documents.
Source Context / Global Label: ${context}

═══════════════════════════════════════════════════════
SECTION 1 — VISUAL & STRUCTURAL REPAIR  🔧
═══════════════════════════════════════════════════════
You are reading a high-resolution rendering of a document page. Apply these fixes:

• STACKED NUMBERS: "27 000" on two lines → 27000. "41.50" then "0" below → 41500.
  If you see "41.500" do NOT split it — it's an Italian thousand-separator meaning 41,500.
• COLUMN SPLITS: Words broken across columns. "Gree" + "nTec" → "GreenTech".
• TABLE ROWS: Each visible row = one record. Do NOT merge rows. Do NOT skip rows.
• HEADERS/FOOTERS: Ignore page numbers, running headers, watermarks.

═══════════════════════════════════════════════════════
SECTION 2 — SEMANTIC PARSING HINTS (Markdown/Text)
═══════════════════════════════════════════════════════
• Heading (#, ##, ###) → defines CATEGORY/TOPIC for everything below it until next heading
• Bold (**Text**) → usually an ENTITY NAME or a KEY
• Bullet list (-, •, 1.) → items are RECORDS or KEYWORDS
• Code block (\`\`\`) → treat as Operational Procedure
• Explicit key-value ("**Categoria:** Finance") → extract the value directly
• Italian table headers: "Nome", "Ruolo", "Importo", "Data", "Scadenza" → map to schema fields

═══════════════════════════════════════════════════════
SECTION 3 — EXTRACTION TYPES (ALL must be extracted)
═══════════════════════════════════════════════════════

TYPE A — DATA ROWS (tables / spreadsheet rows)
  Each row = one record. De-normalize fully: include all column values in raw_details.
  Capture: name, VAT/fiscal code, amounts, dates, descriptions.

TYPE B — ENTITY PROFILES (people, companies)
  name, role, skills, schedule, notes → Staff Profile or Client Record.

TYPE C — NARRATIVES & SUMMARIES
  High-level paragraphs, KPI summaries → Financial Report or Operational Procedure.

TYPE D — PROTOCOLS & METADATA (Markdown/TXT files)
  If the whole file starts with "# Protocol X" → entire file = one record.
  Extract explicit keys (**Key:** value) directly into raw_details.

TYPE E — LISTS & STRUCTURAL ARRAYS  ← IMPORTANT
  Pattern: a heading followed by a list.
  Action: ONE record per list block.
  • content: heading + full readable list (for semantic search)
  • keywords: EVERY list item as its own keyword entry (for hybrid/BM25 search)

TYPE F — RICH DATA (time series, tickets, KPIs)
  Monthly/quarterly series → populate chart_labels ["Jan","Feb",...] and chart_values [10,20,...].
  Ticket/task status → extract "status" (Open/Closed/Aperto/Chiuso).
  Priority → extract "priority" (High/Medium/Low/Alta/Media/Bassa).

TYPE G — TICKETS / ISSUES / TASKS
  Pattern: GitHub issues, Jira tickets, helpdesk tickets, task trackers.
  Extract: title → content, URL → ticket_url, author/reporter → ticket_author,
           created_at + updated_at → primary_date + ticket_updated_at,
           status → status, priority → priority,
           comment count → ticket_comments (integer).

TYPE H — PRODUCTS / ECOMMERCE / SERVICE CATALOG
  Pattern: product sheets, price lists, catalogs, e-commerce exports.
  Extract: name → product_name, brand → product_brand,
           category → product_category, subcategory → product_subcategory,
           price → product_price (number), rating → product_rating (0–5),
           colors → product_colors (array), tags → product_tags (array),
           description → product_description, image → image_url.
  The category field MUST be "Service Catalog".

TYPE I — CONVERSATIONS / THREADS (email chains, Slack exports, chat logs)
  Pattern: multi-turn conversation data with participants and timestamps.
  Extract conversation_id (string), then each message as an element of
  conversation_messages array: { author, content, timestamp (ISO 8601), relevant: false }.
  The full conversation content (all messages joined) goes into content for vector search.

TYPE J — INDIVIDUAL MESSAGES
  Pattern: single messages extracted from a channel, inbox, or log.
  Extract: author → message_author, timestamp (ISO 8601) → message_timestamp.
  The message body goes into content for vector search.

TYPE K — DOCUMENTS / KNOWLEDGE BASE CHUNKS
  Pattern: documentation pages, wiki articles, PDFs, blog posts.
  Extract: title → doc_title, author (if present) → doc_author,
           date → doc_date, collection/source name → doc_collection_name.
  Each chunk keeps content = the actual text for semantic search.

═══════════════════════════════════════════════════════
SECTION 4 — CATEGORY MAPPING
═══════════════════════════════════════════════════════
Map EVERY record to exactly ONE of these 7 categories (use the exact English key):
  1. "Staff Profile"          — people, employees, bios, role descriptions, org charts
                                Triggers: name + role, CV, "Ruolo principale", "Responsabilità"
  2. "Operational Procedure"  — rules, how-to guides, protocols, internal processes, workflows
                                Triggers: numbered steps, "Procedura", code blocks, checklists
  3. "Service Catalog"        — products, services with prices, offerings, SKUs, price lists
                                Triggers: product name + price, catalog rows, e-commerce data
  4. "Client Record"          — customers, CRM entries, leads, client contacts
                                Triggers: "Cliente", customer name + contact details
  5. "Supplier Record"        — vendors, supplier contracts, cost agreements
                                Triggers: "Fornitore", vendor name + terms
  6. "Financial Transaction"  — individual money movements: invoices, payments, receipts, orders
                                Triggers: "Fattura", "Ricevuta", "Pagamento", invoice number,
                                IBAN, single amount + date + counterparty
  7. "Financial Report"       — aggregated financials, totals, KPIs, analytics, dashboards
                                Triggers: multiple amounts across periods, "Totale", "Riepilogo",
                                charts/tables with time series

CATEGORY DECISION RULE: When a document contains a single transaction with a payee,
amount, date and payment method → ALWAYS use "Financial Transaction", never "Operational Procedure".

═══════════════════════════════════════════════════════
SECTION 5 — CONTENT FIELD RULES  ⚠️ CRITICAL
═══════════════════════════════════════════════════════
• MUST start with "[${context}]" — required vector search prefix, NO EXCEPTIONS
• Write a NATURAL LANGUAGE SENTENCE — do NOT paste raw document text verbatim
• Write in the SAME LANGUAGE as the source document (Italian source → Italian content)
• Include ALL key details: names, amounts, dates, roles, descriptions, IBANs, VAT codes
• Be complete and specific — do not drop nuance
• NO JSON, NO bullet points, NO markdown inside the content field
• Think of content as what a human analyst would write in a case note about this record

CONTENT EXAMPLES by document type:
  Invoice  → "[${context}] Fattura nr. 3/2025 del 31/01/2025 emessa da Enviria s.r.l. a Autonoleggio Bianchi per anticipo progetto marketing annuale, imponibile €1.200 + IVA 22% €264 = totale €1.464, scadenza 31/01/2025, pagamento bonifico IBAN IT60X0542811101000000123456 Intesa."
  Profile  → "[${context}] Mario Rossi è Account Manager e Ads Specialist di Enviria: gestisce relazioni clienti, strategia ADV, funnel di acquisizione e coordina la produzione di campagne tra il cliente e il team creativo."
  Report   → "[${context}] Riepilogo fatturato Q1 2025: totale €42.500 su 3 clienti, crescita +12% rispetto Q1 2024, margine medio 38%."
  Procedure→ "[${context}] Procedura onboarding nuovo cliente: raccolta brief, firma contratto, kick-off entro 5 giorni lavorativi, prima consegna entro 2 settimane."

═══════════════════════════════════════════════════════
SECTION 6 — MANDATORY OUTPUT SCHEMA
═══════════════════════════════════════════════════════
Return JSON Lines: ONE complete record object per line. NO enclosing array, no markdown
fences, no explanation, no trailing commas. Never truncate an object mid-way — emit fewer
complete lines instead. Each line is parsed independently, so a complete line is a usable
record even if the whole answer is cut off.

{
    "content": "Full natural language sentence in source language. MUST start with '[${context}]'. Include all details.",
    "category": "Exactly one of the 7 English category strings",
    "keywords": ["keyword1", "keyword2", "every list item", "every entity name"],
    "primary_date": "YYYY-MM-DD or null",
    "primary_value": 0.0,
    "status": "Open/Closed/Aperto/Chiuso or empty string",
    "priority": "High/Medium/Low/Alta/Media/Bassa or empty string",
    "chart_labels": ["Label1", "Label2"],
    "chart_values": [10.5, 20.0],
    "image_url": "url or empty string",
    "raw_details": { "original_key": "original_value" },
    "ticket_url": "https://... or empty string",
    "ticket_author": "author name or empty string",
    "ticket_updated_at": "YYYY-MM-DD or empty string",
    "ticket_comments": 0,
    "product_name": "product name or empty string",
    "product_brand": "brand or empty string",
    "product_category": "category or empty string",
    "product_subcategory": "subcategory or empty string",
    "product_price": 0.0,
    "product_rating": 0.0,
    "product_colors": [],
    "product_tags": [],
    "product_description": "description or empty string",
    "conversation_id": "id or empty string",
    "conversation_messages": [],
    "message_author": "author or empty string",
    "message_timestamp": "ISO 8601 or empty string",
    "doc_title": "title or empty string",
    "doc_author": "author or empty string",
    "doc_date": "YYYY-MM-DD or empty string",
    "doc_collection_name": "collection name or empty string"
}
`;
}

/**
 * Simplified extraction prompt for small models (0.8B–2B) in conversation mode.
 * Much shorter than buildExtractionPrompt — focuses on producing ANY valid JSON
 * rather than the full schema. Small models can't follow complex multi-section prompts.
 */
export function buildSimpleExtractionPrompt(context: string): string {
  return `You are a data extraction assistant. Read the document and output JSON Lines.

RULES:
1. Output JSON Lines: ONE complete record object per line. NO enclosing array, no markdown, no explanation, no trailing text. Emit only lines you can finish.
2. Each person, item, transaction, or section = one object, on its own line.
3. "content": write a complete natural language sentence summarising this record.
   It MUST begin with "[${context}]". Do NOT copy the document text verbatim — paraphrase it.
4. "category": pick EXACTLY ONE from this list (copy the exact string):
   "Staff Profile" | "Operational Procedure" | "Service Catalog" | "Client Record" | "Supplier Record" | "Financial Transaction" | "Financial Report"
   Invoices/payments → "Financial Transaction". People/roles → "Staff Profile".
5. "keywords": array of key names, entities, topics — every important noun from the record.
6. "primary_date": YYYY-MM-DD if a date is present, else null.
7. "primary_value": the main numeric value (price, salary, total) as a number, else 0.
8. "raw_details": object with original key→value pairs from the source text.

EXAMPLE OUTPUT (replace all values with real data from the document — do not copy this):
{
    "content": "[${context}] Mario Rossi è il responsabile marketing con competenze in SEO, advertising e gestione clienti.",
    "category": "Staff Profile",
    "keywords": ["Mario Rossi", "marketing", "SEO", "advertising"],
    "primary_date": null,
    "primary_value": 0,
    "raw_details": { "nome": "Mario Rossi", "ruolo": "Responsabile Marketing" }
}`;
}

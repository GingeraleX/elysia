/**
 * ToolRegistry — the single source of truth for the decision tree's tools.
 *
 * Mirrors the reference implementation (elysia/tools/*, tree.add_tool):
 *   - every tool carries a `description` that is long enough to act as the
 *     docstring the decision agent reads (what it does, its input, what it
 *     returns, when to use it and when not to);
 *   - `status` is the short progress label shown while the tool runs;
 *   - `end` marks the tools that are allowed to terminate the tree;
 *   - availability is a property of the deployment (a tool that needs SearXNG
 *     or a collection is simply not registered without it), which is the
 *     equivalent of `is_tool_available()` in the Python tree.
 *
 * Both the WS query pipeline (AgentService) and the REST tool routes read this
 * module, so `/tools/available` can never drift from what the agent can
 * actually pick again.
 */

export type ToolName =
  | "text_response"
  | "query"
  | "aggregate"
  | "visualize"
  | "retrieve_structured"
  | "web_search";

export interface ToolSpec {
  id: ToolName;
  /** Human-readable name for the UI / route consumers. */
  label: string;
  category: "response" | "retrieval" | "analysis" | "web";
  /** Docstring the decision agent reads. Keep it comprehensive. */
  description: string;
  /** Progress label while the tool runs (frontend shows the localized form). */
  status: string;
  /** Elysia's `end=True`: this tool may finish the decision tree. */
  end: boolean;
  requiresCollections: boolean;
  requiresWebSearch: boolean;
  /** Leaf node ids this tool can land on in the tree payload. */
  outcomes: string[];
}

export const TOOL_SPECS: Record<ToolName, ToolSpec> = {
  text_response: {
    id: "text_response",
    label: "Text Response",
    category: "response",
    description:
      "Answer the user directly using general knowledge or the current conversation. " +
      "Use this for greetings, identity questions ('Who are you?'), " +
      "questions about your capabilities, or anything that does NOT require searching documents.",
    status: "Writing response…",
    end: true,
    requiresCollections: false,
    requiresWebSearch: false,
    outcomes: ["text_response"],
  },
  query: {
    id: "query",
    label: "Search Documents",
    category: "retrieval",
    description:
      "Search the knowledge base (vector search) to retrieve relevant records, then synthesize an answer. " +
      "Use this when the user asks about specific data, documents, people, financials, procedures, or any business content.",
    status: "Searching documents…",
    end: true,
    requiresCollections: true,
    requiresWebSearch: false,
    outcomes: ["query_text_response"],
  },
  aggregate: {
    id: "aggregate",
    label: "Aggregate",
    category: "analysis",
    description:
      "Perform statistical aggregation over a collection: count, sum, average, group-by. " +
      "Use this when the user asks 'how many', 'total', 'average', 'sum of' something across documents.",
    status: "Aggregating records…",
    end: true,
    requiresCollections: true,
    requiresWebSearch: false,
    outcomes: ["aggregate_text_response"],
  },
  visualize: {
    id: "visualize",
    label: "Visualize",
    category: "analysis",
    description:
      "Retrieve data and render it as a visual chart (bar, line, scatter, histogram). " +
      "Use this when the user asks to 'plot', 'chart', 'graph', 'visualize', 'show a trend', " +
      "'distribution of', 'compare X vs Y', or any request that implies a visual output.",
    status: "Building chart…",
    end: true,
    requiresCollections: true,
    requiresWebSearch: false,
    outcomes: ["visualize_text_response"],
  },
  retrieve_structured: {
    id: "retrieve_structured",
    label: "Retrieve Structured",
    category: "retrieval",
    description:
      "Retrieve records and display them as rich structured cards (tickets, products, documents, messages, threads). " +
      "Use this when the user asks to 'list', 'show', 'find', 'search for' specific entities " +
      "like issues, tickets, products, items, emails, messages, or documents.",
    status: "Retrieving records…",
    end: true,
    requiresCollections: true,
    requiresWebSearch: false,
    outcomes: ["retrieve_structured_text_response"],
  },
  web_search: {
    id: "web_search",
    label: "Web Search",
    category: "web",
    description:
      "Search the live internet (SearXNG) and answer from the pages found. " +
      "Input: the user's question, used as the search query. " +
      "Returns up to 6 ranked pages (title, URL, snippet, publication date); the answer " +
      "must cite them as markdown links. " +
      "Use it for anything outside the user's own documents: news and current events, " +
      "prices and availability, releases and versions, weather, travel, public companies " +
      "and people, definitions, or any fact that changes over time. " +
      "Do NOT use it for the user's private data — documents, records, customers, orders, " +
      "products, procedures or internal reports — even when the wording sounds general.",
    status: "Searching the web…",
    end: true,
    requiresCollections: false,
    requiresWebSearch: true,
    outcomes: ["web_search_text_response"],
  },
};

/** Tool name → docstring, for the decision prompt. */
export const TOOL_DESCRIPTIONS: Record<ToolName, string> = Object.fromEntries(
  Object.values(TOOL_SPECS).map((spec) => [spec.id, spec.description])
) as Record<ToolName, string>;

export interface RegistryOptions {
  hasCollections: boolean;
  webSearch: boolean;
}

/**
 * Tools registered for this deployment + request. A tool whose dependency is
 * missing is not offered to the agent at all (adding it would let the model
 * choose something the pipeline cannot run).
 */
export function registeredTools(opts: RegistryOptions): ToolSpec[] {
  return Object.values(TOOL_SPECS).filter((spec) => {
    if (spec.requiresWebSearch && !opts.webSearch) return false;
    if (spec.requiresCollections && !opts.hasCollections) return false;
    return true;
  });
}

export function registeredToolNames(opts: RegistryOptions): ToolName[] {
  return registeredTools(opts).map((spec) => spec.id);
}

/**
 * Per-user opt-outs, set through POST /tools/:user_id/remove.
 *
 * In-memory by design: this mirrors the reference `add_tool`/`remove_tool` API
 * surface and is intentionally restart-scoped, since the persisted source of
 * truth for a tenant's capabilities is its collections + deployment config.
 */
const disabledByUser = new Map<string, Set<ToolName>>();

export function setToolEnabled(userId: string, tool: ToolName, enabled: boolean): void {
  if (!userId) return;
  const disabled = disabledByUser.get(userId) ?? new Set<ToolName>();
  if (enabled) disabled.delete(tool);
  else disabled.add(tool);
  if (disabled.size === 0) disabledByUser.delete(userId);
  else disabledByUser.set(userId, disabled);
}

export function disabledToolsFor(userId: string | undefined): ToolName[] {
  if (!userId) return [];
  return [...(disabledByUser.get(userId) ?? [])];
}

export function isToolEnabledFor(userId: string | undefined, tool: ToolName): boolean {
  return !disabledToolsFor(userId).includes(tool);
}

/** Leaf node ids a tool can land on — used to reconstruct the flow view. */
export function outcomesFor(tool: string): string[] {
  const spec = TOOL_SPECS[tool as ToolName];
  return spec ? spec.outcomes : [];
}

/** Canonical leaf id for a tool + decision (Elysia's `end` node). */
export function primaryOutcome(tool: string): string {
  const outcomes = outcomesFor(tool);
  return outcomes[0] ?? `${tool}_text_response`;
}

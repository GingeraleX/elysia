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

export interface ToolSpec {
  /**
   * Machine id. `ToolName` is derived from the registry's keys, so this is a
   * plain string and each row keeps its literal type through `satisfies` —
   * which is what makes a new tool a one-row change.
   */
  id: string;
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

/**
 * The catalog. `satisfies` (not an annotation) is what keeps each `id` a literal
 * type: `ToolName` below is derived from these keys, so adding a row extends the
 * union everywhere and nothing else has to be edited to declare the tool.
 */
export const TOOL_SPECS = {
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
} satisfies Record<string, ToolSpec>;

/** Every machine id, derived from the catalog — never a second list to keep in sync. */
export type ToolName = keyof typeof TOOL_SPECS;

/** Runtime narrowing for ids that cross a boundary (request bodies, stored turns). */
export function isToolName(value: unknown): value is ToolName {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(TOOL_SPECS, value);
}

export interface RegistryOptions {
  hasCollections: boolean;
  webSearch: boolean;
}

/**
 * Tools registered for this deployment + request. A tool whose dependency is
 * missing is not offered to the agent at all (adding it would let the model
 * choose something the pipeline cannot run).
 */
export function registeredTools(
  opts: RegistryOptions,
  specs: readonly ToolSpec[] = Object.values(TOOL_SPECS),
): ToolSpec[] {
  return specs.filter((spec) => {
    if (spec.requiresWebSearch && !opts.webSearch) return false;
    if (spec.requiresCollections && !opts.hasCollections) return false;
    return true;
  });
}

export function registeredToolNames(opts: RegistryOptions): ToolName[] {
  return registeredTools(opts).map((spec) => spec.id as ToolName);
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
  return isToolName(tool) ? TOOL_SPECS[tool].outcomes : [];
}

/** Canonical leaf id for a tool + decision (Elysia's `end` node). */
export function primaryOutcome(tool: string): string {
  const outcomes = outcomesFor(tool);
  return outcomes[0] ?? `${tool}_text_response`;
}

/**
 * The registry as a port.
 *
 * Everything above is the implementation: one catalog, and the functions that
 * read it and hold the per-user opt-outs. This interface is the contract the
 * request path depends on instead, so a turn can be handed a different
 * registry — a test catalog with a seventh tool, a tenant-scoped subset —
 * without a module mock that replaces the file for every other test in the
 * process, which is the failure mode `--isolate` exists to contain.
 *
 * The methods mirror the free functions deliberately: the default instance
 * delegates to them rather than re-implementing them, so there is one
 * behaviour to keep correct and no chance of the two drifting.
 */
export interface ToolRegistry {
  /** Every tool the catalog knows, registered here or not. */
  readonly specs: readonly ToolSpec[];
  /** Runtime narrowing for ids that cross a boundary. */
  isToolName(value: unknown): value is ToolName;
  /** The rows whose declared dependencies this deployment satisfies. */
  registered(opts: RegistryOptions): ToolSpec[];
  /** The same rows, by id. */
  registeredNames(opts: RegistryOptions): ToolName[];
  /** The authored row for a tool. */
  spec(tool: ToolName): ToolSpec;
  /** Tool ids this user switched off. */
  disabledFor(userId: string | undefined): ToolName[];
  isEnabledFor(userId: string | undefined, tool: ToolName): boolean;
  /** Switch a tool off or back on for one user. */
  setEnabled(userId: string, tool: ToolName, enabled: boolean): void;
  /** Leaf node ids a tool can land on. */
  outcomes(tool: string): string[];
  /** The canonical leaf id for a tool. */
  primaryOutcome(tool: string): string;
}

/** The process-wide registry: the catalog above, with its per-user opt-outs. */
export const toolRegistry: ToolRegistry = {
  specs: Object.values(TOOL_SPECS),
  isToolName,
  registered: registeredTools,
  registeredNames: registeredToolNames,
  spec: (tool) => TOOL_SPECS[tool],
  disabledFor: disabledToolsFor,
  isEnabledFor: isToolEnabledFor,
  setEnabled: setToolEnabled,
  outcomes: outcomesFor,
  primaryOutcome,
};

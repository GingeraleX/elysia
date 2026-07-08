/**
 * Keyword routing registry.
 *
 * The evaluator here runs BEFORE the decision LLM: when web_search is not
 * registered, a hard-coded pattern match answers the turn faster and more
 * predictably than a model call. When web_search IS registered, the
 * orchestrator skips this evaluator entirely — the model has to see the
 * request, because keyword lists claiming the branch were what turned
 * "find/summarise/price…" questions into a documents search even when the
 * answer lived on the internet.
 *
 * Adding a tool shape therefore means adding a rule here (or calling
 * `registerKeywordRule` from a plugin module), not editing the evaluator —
 * the routing core stays open for extension and closed for modification.
 */
import type { AgentDecision } from "./agent-decision";
import type { GraphReasoningKey } from "../../domain/graph/graph-model";

export interface KeywordRule {
  readonly id: string;
  /** Collection-backed tools are only reachable when the tenant has data. */
  readonly requiresCollections: boolean;
  readonly patterns: readonly RegExp[];
  readonly decision: {
    tool: AgentDecision["tool"];
    reasoningKey: NonNullable<AgentDecision["reasoningKey"]>;
    displayHint?: NonNullable<AgentDecision["displayHint"]>;
  };
}

const keywordRules: KeywordRule[] = [
  {
    id: "aggregate",
    requiresCollections: true,
    patterns: [
      /\bhow many\b/i,
      /\btotal\b.*\b(of|per)\b/i,
      /\b(sum|average|avg|count|conteggio|totale|media)\b/i,
      /\bquanti\b/i,
      /\bquante\b/i,
    ],
    decision: { tool: "aggregate", reasoningKey: "aggregateKeyword" },
  },
  {
    id: "visualize",
    requiresCollections: true,
    patterns: [
      /\b(plot|chart|graph|visuali[sz]e?|visualizza|grafico)\b/i,
      /\b(bar chart|line chart|scatter|histogram|istogramma)\b/i,
      /\bshow (a |me a |the )?(trend|distribution|comparison|graph|chart|plot)\b/i,
      /\bcompare\b.+\bvs\b/i,
      /\bdistribution of\b/i,
      /\bover time\b/i,
    ],
    decision: { tool: "visualize", reasoningKey: "visualizeKeyword" },
  },
  {
    id: "table",
    requiresCollections: true,
    patterns: [
      /\b(table|tabella|elenco|lista)\b/i,
      /\bfai (una |la )?tabella\b/i,
      /\b(show|display|render|give|create).*(table|tabella|grid)\b/i,
      /\b(list (all|the|me)|show me a list|dammi (una |la )?lista)\b/i,
      /\b(elenca|mostrami|dammi).*(servi[cz]|prodott|record|item|voci|voice)\b/i,
    ],
    decision: { tool: "retrieve_structured", displayHint: "table", reasoningKey: "tableRequest" },
  },
  {
    id: "ticket",
    requiresCollections: true,
    patterns: [/\b(issue|ticket|bug|task|pr|pull request|github)\b/i],
    decision: {
      tool: "retrieve_structured",
      displayHint: "ticket",
      reasoningKey: "ticketRetrieval",
    },
  },
  {
    id: "product",
    requiresCollections: true,
    // Plurals and the Italian stem: "3 prodotti" and "3 products" name the same
    // display, and a request that names it in either must not fall through.
    patterns: [
      /\b(products?|prodott[oi]|items?|dress|dresses|clothing|shoes?|ecommerce|catalogs?|shops?|buy|prices?)\b/i,
    ],
    decision: {
      tool: "retrieve_structured",
      displayHint: "ecommerce",
      reasoningKey: "productRetrieval",
    },
  },
  {
    id: "document",
    requiresCollections: true,
    patterns: [/\b(document|doc|article|wiki|page|pdf|chapter|section)\b/i],
    decision: {
      tool: "retrieve_structured",
      displayHint: "document",
      reasoningKey: "documentRetrieval",
    },
  },
  {
    id: "conversation",
    requiresCollections: true,
    patterns: [/\b(conversation|thread|chat|email chain|slack|channel)\b/i],
    decision: {
      tool: "retrieve_structured",
      displayHint: "conversation",
      reasoningKey: "threadRetrieval",
    },
  },
  {
    id: "message",
    requiresCollections: true,
    patterns: [/\b(message|messages|dm|direct message|inbox|sent by|from:)\b/i],
    decision: {
      tool: "retrieve_structured",
      displayHint: "message",
      reasoningKey: "messageRetrieval",
    },
  },
];

/** Add a rule at the lowest priority. Existing rules keep their order. */
export function registerKeywordRule(rule: KeywordRule): void {
  keywordRules.push(rule);
}

/** Registered rule ids, in evaluation order — used by tests and diagnostics. */
export function keywordRuleIds(): string[] {
  return keywordRules.map((rule) => rule.id);
}

/**
 * Runs the evaluator. Returns null when nothing matches and the tenant has
 * collections, so the caller hands the turn to the decision LLM. When the
 * tenant has NO collections the answer is always `text_response` — there is
 * nothing to retrieve — which is why the last arm bypasses the caller's
 * fallback branch.
 */
export function decideByKeyword(
  q: string,
  hasCollections: boolean,
  rules: readonly KeywordRule[] = keywordRules,
): AgentDecision | null {
  for (const rule of rules) {
    if (rule.requiresCollections && !hasCollections) continue;
    if (rule.patterns.some((pattern) => pattern.test(q))) {
      return { ...rule.decision, reasoning: "", fallback: false };
    }
  }

  // No collections available: nothing to retrieve, so answer in prose.
  if (!hasCollections) {
    return {
      tool: "text_response",
      reasoningKey: "noCollections" satisfies GraphReasoningKey,
      reasoning: "",
      fallback: false,
    };
  }

  return null;
}

/**
 * The display a request names, or nothing when it names none.
 *
 * A recall re-presents items the reader was already shown, so it needs the
 * display without needing a tool: the same nouns decide both, and reading them
 * twice from one table is what keeps a "products" request rendering as products
 * whichever path claimed it.
 *
 * `requiresCollections` is deliberately not consulted — a recall answers from the
 * conversation and has no collections of its own.
 */
export function displayHintFor(
  query: string,
  rules: readonly KeywordRule[] = keywordRules,
): AgentDecision["displayHint"] {
  for (const rule of rules) {
    const hint = rule.decision.displayHint;
    if (!hint) continue;
    if (rule.patterns.some((pattern) => pattern.test(query))) return hint;
  }
  return undefined;
}

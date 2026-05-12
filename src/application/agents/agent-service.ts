/**
 * AgentService — Lightweight Intent Router
 *
 * Ports the decision-node logic from remote/elysia/elysia/tree/tree.py async_run()
 * and remote/elysia/elysia/tree/prompt_templates.py DecisionPrompt.
 *
 * Instead of full dspy, we use a fast structured-output LLM call to decide
 * which tool to invoke before executing it. This replaces the flat
 * "always Weaviate → LLM" path with a two-step decision loop.
 *
 * Tool set mirrors the original tree (simplified to what TS can execute):
 *   "text_response"  — answer directly, no retrieval needed
 *   "query"          — vector search collections, then synthesize answer
 *   "aggregate"      — count/sum/stats query over a collection
 *   "visualize"      — retrieve records and render a chart
 *   "retrieve_structured" — retrieve records as typed cards
 *   "web_search"     — live internet search through SearXNG
 *
 * Tools are registered the way Elysia's @tool decorator works: each carries a
 * description detailed enough to serve as the docstring the decision agent
 * reads (what it does, what it takes, when to prefer it) and the agent chooses.
 * web_search is registered whenever the deployment has SearXNG credentials, so
 * the agent can route to the internet on its own — there is no per-message
 * opt-in, exactly like tree.add_tool() in the reference implementation.
 *
 * Phase 3 GAP-7 fix from plan_chat.md
 */

import type { ModelEndpoint } from "../../domain/inference/model-registry";
import type { GraphReasoningKey } from "../../domain/graph/graph-model";
import {
  toolRegistry,
  type ToolName,
  type ToolRegistry,
  type ToolSpec,
} from "../../domain/graph/tool-registry";

export type { ToolName };

export interface AgentDecision {
  tool: ToolName;
  /** For retrieve_structured: which display type the caller should use */
  displayHint?: "ticket" | "ecommerce" | "document" | "conversation" | "message" | "table";
  /**
   * System-authored reasoning as a key into the locale's `graph.reasoning.*`
   * resources. Set for every fast-path and fallback decision so the flow view
   * localizes it instead of showing a hardcoded English sentence; the caller
   * resolves it with `reasoningText(key, locale)`. When present, `reasoning`
   * below is empty.
   */
  reasoningKey?: GraphReasoningKey;
  /**
   * Free-form reasoning produced by the routing LLM itself — the model's own
   * words, not localizable. Empty for fast-path/fallback decisions, which carry
   * a `reasoningKey` instead.
   */
  reasoning: string;
  /** true when decision LLM could not determine intent or timed out — fall back to "query" */
  fallback: boolean;
}

/**
 * Build the routing prompt from the catalog it is handed.
 *
 * Every tool-dependent sentence — the offered list, the "unavailable because
 * no collections" note, and the documents-vs-internet policy — is derived from
 * the specs rather than written per tool id. A new registry row therefore
 * reaches the model without editing this function; the default catalog
 * reproduces the previous wording byte for byte, which is what the default
 * catalog test pins.
 */
export function buildRoutingPrompt(input: {
  userQuery: string;
  hasCollections: boolean;
  conversationHistory: string;
  availableTools: readonly string[];
  /** The full catalog, so tools that exist but are not offered can be named. */
  specs?: readonly ToolSpec[];
}): { system: string; user: string } {
  const {
    userQuery,
    hasCollections,
    conversationHistory,
    availableTools,
    specs = toolRegistry.specs,
  } = input;

  const offered = availableTools
    .map((id) => specs.find((spec) => spec.id === id))
    .filter((spec): spec is ToolSpec => spec !== undefined);

  const quoted = (list: readonly ToolSpec[]) => list.map((spec) => `"${spec.id}"`).join("/");
  const listOf = (list: readonly ToolSpec[]) => {
    const ids = list.map((spec) => `"${spec.id}"`);
    if (ids.length <= 1) return ids.join("");
    return `${ids.slice(0, -1).join(", ")} and ${ids[ids.length - 1]}`;
  };
  const ofCategory = (category: ToolSpec["category"]) =>
    offered.filter((spec) => spec.category === category);

  const toolList = offered.map((spec) => `- "${spec.id}": ${spec.description}`).join("\n");

  // A dependency the deployment does not satisfy is stated once, naming every
  // tool it removes — including tools added after this code was written.
  const unavailable = specs.filter((spec) => spec.requiresCollections && !hasCollections);
  const unavailableNote =
    unavailable.length > 0
      ? `\n\nNOTE: ${listOf(unavailable)} are UNAVAILABLE because no knowledge base collections are selected by the user.`
      : "";

  // Catalog order is the routing order: the first collection-backed tool is the
  // default document path, the rest are the alternatives a request can name.
  const documentTools = offered.filter((spec) => spec.requiresCollections);
  const [primaryDocument, ...alternativeDocuments] = documentTools;
  const web = ofCategory("web");
  const lines: string[] = [];
  if (primaryDocument) {
    const alternatives =
      alternativeDocuments.length > 0 ? ` (or ${quoted(alternativeDocuments)})` : "";
    lines.push(
      `- The user's own documents, records, customers, orders, products or reports → "${primaryDocument.id}"${alternatives}.`,
    );
  }
  if (web.length > 0) {
    lines.push(`- Anything outside those documents, or that changes over time → ${quoted(web)}.`);
  }
  const responses = ofCategory("response");
  if (responses.length > 0) {
    lines.push(`- Conversation, greetings, capability questions → ${quoted(responses)}.`);
  }
  if (web.length > 0) {
    lines.push(
      "- If the question could be answered either way, prefer the documents unless it is clearly about the outside world.",
    );
  }

  const policyNote =
    web.length > 0 ? `\n\nROUTING POLICY (documents vs internet):\n${lines.join("\n")}` : "";

  const historySection = conversationHistory
    ? `\n\nRecent conversation:\n${conversationHistory}`
    : "";

  return {
    system: `You are a routing agent for an AI assistant. Your ONLY job is to select the best tool for the user's request.

Available tools:
${toolList}${unavailableNote}${policyNote}

Respond with ONLY valid JSON in this exact format:
{"tool": "<tool_name>", "reasoning": "<one sentence why>"}

Do not add any other text before or after the JSON.`,
    user: `${historySection}\n\nUser message: "${userQuery}"\n\nWhich tool should handle this?`,
  };
}

/**
 * Regex fast paths for the knowledge-base tools. They run only while
 * web_search is NOT registered: with the internet tool available these lists
 * claim the branch before the decision agent sees the request, which is how
 * "find/summarise/price…" questions landed in Search Documents even when the
 * answer lived on the web.
 */
/**
 * Keyword routing as a registry, in priority order.
 *
 * Adding a tool shape means adding a rule here — or calling
 * `registerKeywordRule` from a plugin module — without touching the evaluator,
 * so the routing core stays closed for modification.
 */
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
    patterns: [/\b(product|item|dress|clothing|shoe|ecommerce|catalog|shop|buy|price)\b/i],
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
    return { tool: "text_response", reasoningKey: "noCollections", reasoning: "", fallback: false };
  }

  return null;
}

/**
 * Parse the routing answer.
 *
 * Reasoning models sometimes wrap the object in prose or a code fence, and a
 * truncated sample leaves the closing brace missing. One unparsable answer used
 * to drop the whole turn onto the keyword fallback — i.e. straight back into
 * "Search Documents" — so salvage the first complete {...} block instead.
 */
function parseDecision(raw: string): { tool?: string; reasoning?: string } | null {
  const cleaned = raw
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "")
    .trim();

  const candidates = [cleaned];
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start >= 0 && end > start) candidates.push(cleaned.slice(start, end + 1));

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as { tool?: string; reasoning?: string };
      if (parsed && typeof parsed === "object") return parsed;
    } catch {
      /* try the next candidate */
    }
  }
  return null;
}

/**
 * Recover the tool name when the answer is not parseable JSON.
 *
 * A gateway that routes "auto" to whatever model is free sometimes answers in
 * prose ("I would use query because…") or with a JSON object cut short. The
 * tool name is still in there, so read it from the structured-looking part
 * before giving up on the answer.
 */
function extractTool(raw: string, allowed: ToolName[]): ToolName | null {
  const parsed = parseDecision(raw);
  if (parsed?.tool && allowed.includes(parsed.tool as ToolName)) return parsed.tool as ToolName;

  // {"tool": "query" …} or tool=query, including truncated objects.
  const labelled = raw.match(/["']?tool["']?\s*[:=]\s*["']?([a-z_]+)/i)?.[1];
  if (labelled && allowed.includes(labelled as ToolName)) return labelled as ToolName;

  // Distinctive names (underscored) survive even in plain prose, so take the
  // first one mentioned. "query" is NOT scanned loose: it is an ordinary English
  // word and would match the explanation, not the decision.
  let earliest: { at: number; tool: ToolName } | null = null;
  for (const tool of allowed) {
    if (!tool.includes("_")) continue;
    const at = raw.toLowerCase().indexOf(tool);
    if (at >= 0 && (!earliest || at < earliest.at)) earliest = { at, tool };
  }
  if (earliest) return earliest.tool;

  // A bare one-word answer.
  const bare = raw
    .trim()
    .replace(/[.\s"'`]/g, "")
    .toLowerCase();
  if (allowed.includes(bare as ToolName)) return bare as ToolName;

  return null;
}

/**
 * Degraded-routing hint: ONLY consulted when the decision agent is unavailable.
 * Deliberately narrow — with a working model this never runs, and a wrong guess
 * here is worse than the documents default.
 */
function looksExternal(q: string): boolean {
  // Internal-data wording wins: "quanti ordini ieri?" is about their records
  // even though it carries a date, and the web cannot answer it.
  const internal =
    /\b(my|our|nostr[oi]|mie[io]|mio|mia|company|azienda|cliente|clienti|order|orders|ordine|ordini|invoice|fattura|fatture|report|document|documento|documenti|quanti|quante|how many)\b/i;
  if (internal.test(q)) return false;
  return /\b(news|notizie|latest|breaking|today|oggi|yesterday|ieri|current|attuale|who won|chi ha vinto|weather|meteo|bitcoin|crypto|ethereum|stock price|exchange rate)\b/i.test(
    q,
  );
}

/**
 * Vocabulary of the user's own business data.
 *
 * A question like "what are the pricing differences between the Business plan
 * and the On-Premise plan?" is about the tenant's documents — the collection is
 * even called Business — but the decision agent reads "Business plan" as a
 * public product and sent the turn to the internet, answering with a
 * competitor's SaaS pricing. When the wording is clearly about offers, prices,
 * contracts, clients, tickets or documents, the documents win and the model is
 * not asked.
 */
const INTERNAL_TERMS =
  /\b(pricing|price list|listino|prezzi|price|plan|plans|piano|piani|offerta|offering|contract|contratto|invoice|fattura|fatture|order|ordine|ordini|client|cliente|clienti|customer|prodotto|prodotti|product|products|licen[cs]e|licenza|maintenance|manutenzione|canone|sla|ticket|support|supporto|document|documento|documenti|report|procedur|policy|tenant|feature|funzionalità|module|modulo)\b/i;

/** Requests shaped like chart/table/count work belong to the analysis tools. */
const ANALYSIS_TERMS =
  /\b(plot|chart|graph|visuali[sz]e?|grafico|dashboard|table|tabella|list|elenco|elenca|count|conta|quanti|quante|how many|average|media|sum|totale|breakdown|distribution|distribuzione|trend|compare|confronta)\b/i;

function looksInternal(q: string): boolean {
  // "plot the price trend" is a chart request, not a lookup — leave those to
  // the decision agent so visualize/aggregate/retrieve_structured stay reachable.
  return INTERNAL_TERMS.test(q) && !looksExternal(q) && !ANALYSIS_TERMS.test(q);
}

/**
 * Deployment capability passed by the caller: web_search is registered when a
 * SearXNG instance is configured. Nothing in the UI toggles it.
 */
export interface DecisionOptions {
  webSearch?: boolean;
  /** Per-user opt-outs (POST /tools/:user_id/remove); empty for most callers. */
  userId?: string;
  /**
   * The tools the active graph preset allows. Undefined means "whatever the
   * registry allows" (the canonical preset). A preset is a statement about
   * which branches may be taken, so this narrows the candidate list rather
   * than only hiding nodes from the picture: a tool the tenant left out is
   * never offered to the router, not even through a fast-path regex.
   */
  presetTools?: ToolName[];
  /**
   * The registry to route against. The process-wide one by default; a caller
   * holding a narrowed catalog (a preset's, a test's) passes its own so the
   * candidate list and the prompt come from the same source.
   */
  registry?: ToolRegistry;
}

/**
 * Calls the LLM for a routing decision.
 * Uses the BASE (fast/cheap) model — decision is a trivial task.
 * Times out in 12s to avoid blocking the main query flow.
 * On failure it falls back to a tool that can still answer: "query" when the
 * user has collections, otherwise web_search (or text_response without web).
 */
export async function decideIntent(
  userQuery: string,
  hasCollections: boolean,
  conversationHistory: string,
  ep: ModelEndpoint,
  opts: DecisionOptions = {},
): Promise<AgentDecision> {
  const webSearch = opts.webSearch === true;
  const registry = opts.registry ?? toolRegistry;
  // Candidate list for this deployment: whatever the registry says is
  // registered here (web_search only with SearXNG credentials, knowledge tools
  // only with collections), minus this user's opt-outs. Every fast path below
  // and the prompt itself read from this list, so a disabled tool can never
  // come back through a regex.
  const disabled = registry.disabledFor(opts.userId);
  const presetTools = opts.presetTools;
  const allowedTools = registry
    .registeredNames({ hasCollections, webSearch })
    .filter((name) => !disabled.includes(name))
    .filter((name) => !presetTools || presetTools.includes(name));
  const can = (tool: ToolName) => allowedTools.includes(tool);
  // Fast-path heuristics — skip LLM call for obvious cases to save latency
  const q = userQuery.trim().toLowerCase();

  // Identity / capability questions → always text_response, no LLM needed.
  //
  // `can` is checked here as well as at the keyword call site: an active preset
  // that removed the direct-answer branch must not be re-entered through a
  // regex, or the picture the preset drew would disagree with the branch run.
  const identityPatterns = [
    /^who are you/i,
    /^what (is|are) your name/i,
    /^(hi|hello|hey|ciao|salve|buongiorno)\b/i,
    /^what can you do/i,
    /^help me$/i,
    /^what do you know/i,
  ];
  if (can("text_response") && identityPatterns.some((p) => p.test(q))) {
    return {
      tool: "text_response",
      reasoningKey: "identityGreeting",
      reasoning: "",
      fallback: false,
    };
  }

  // Conversational / meta requests (language change, style, clarification) → text_response
  // The language must be a real language name: a bare \w+ also matched ordinary
  // instructions like "Answer in two sentences using only the document", which
  // silently skipped retrieval for a perfectly good document question.
  const LANG =
    "(english|italian|italiano|inglese|french|francese|german|tedesco|spanish|spagnolo|portuguese|portoghese|dutch|olandese|chinese|cinese|japanese|giapponese|arabic|arabo|russian|russo)";
  const conversationalPatterns = [
    new RegExp(`\\b(parlami|rispondimi|scrivi|dimmi)\\s+(in|solo\\s+in)\\s+${LANG}\\b`, "i"), // "parlami in inglese"
    new RegExp(`\\bspeak\\s+(to\\s+me\\s+)?in\\s+${LANG}\\b`, "i"), // "speak to me in English"
    new RegExp(`\\b(answer|respond|reply|write)\\s+(to\\s+me\\s+)?in\\s+${LANG}\\b`, "i"), // "respond in Italian"
    /^(riprova|retry|ripeti|again|try again)$/i, // bare retry commands
    /^(ok|okay|va bene|capito|grazie|thanks|thank you|prego)\.?$/i, // acknowledgements
    /^(si|sì|no|yes|nope|yep|sure|of course|certo|esatto)\.?$/i, // affirmations
  ];
  if (can("text_response") && conversationalPatterns.some((p) => p.test(q))) {
    return {
      tool: "text_response",
      reasoningKey: "conversationalMeta",
      reasoning: "",
      fallback: false,
    };
  }

  // Explicit internet phrasing ("search the web", "google it", "cerca online")
  // is unambiguous, so it skips the model call. Everything else — including
  // questions that merely sound document-ish — is left to the decision agent:
  // keyword lists cannot tell "find the warranty doc" from "find today's news".
  if (webSearch && can("web_search")) {
    const explicitWebPatterns = [
      /\b(search|look)\s+(it\s+)?(up\s+)?(on\s+)?(the\s+)?(web|internet|online)\b/i,
      /\b(cerca|guarda|trova|cercami)\b.*\b(online|internet|web)\b/i,
      /\bgoogle\b/i,
    ];
    if (explicitWebPatterns.some((p) => p.test(q))) {
      return { tool: "web_search", reasoningKey: "explicitWeb", reasoning: "", fallback: false };
    }
  }

  // ── Internal vocabulary beats the internet ──────────────────────────────
  // Unless the user explicitly asked for the web (handled above), a question
  // about offers, prices, contracts, clients, tickets or documents is about
  // their own data. Letting the model decide sent "Business plan vs On-Premise"
  // pricing to SearXNG, which answered with a competitor's public pricing.
  if (webSearch && hasCollections && can("query") && looksInternal(q)) {
    return {
      tool: "query",
      reasoningKey: "internalBusinessData",
      reasoning: "",
      fallback: false,
    };
  }

  // ── Keyword fast paths — no-web fallback only ───────────────────────────
  // When web_search is registered the decision agent chooses between every
  // tool; the regex lists would otherwise steal the branch before it sees the
  // request. Without web search they stay in place as the zero-latency path.
  if (!webSearch) {
    const keywordDecision = decideByKeyword(q, hasCollections);
    if (keywordDecision && can(keywordDecision.tool)) return keywordDecision;
  }

  // Everything else → ask the decision agent (base/fast model)
  const { system, user } = buildRoutingPrompt({
    userQuery,
    hasCollections,
    conversationHistory,
    availableTools: allowedTools,
  });

  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (ep.apiKey) headers["Authorization"] = `Bearer ${ep.apiKey}`;

  // response_format:json_object is only supported by OpenAI-compatible cloud APIs.
  // Local inference servers (Ollama, llama-server, LM Studio) typically return 400/422
  // for this field — the prompt already enforces JSON-only output so it's not needed.
  const isCloud =
    ep.provider === "openai" || ep.provider === "openrouter" || ep.provider === "anthropic";
  const isLocal = !isCloud;

  // Two attempts: a gateway that swaps models between calls occasionally answers
  // with prose or a JSON object cut off at max_tokens, and one bad sample used to
  // drop the whole turn onto the fallback tool.
  //
  // 12s, not 8s: the gateway routes "auto" to whatever model is free and a
  // reasoning model routinely takes 9–11s. At 8s those calls timed out twice in
  // a row and the turn fell back to "query" — which is precisely how a web
  // question ended up in Search Documents. A timeout is not retried (waiting
  // twice for the same slow model just delays the answer).
  const DECISION_TIMEOUT_MS = 12_000;

  let parsed: { tool?: string; reasoning?: string } | null = null;
  let recovered: ToolName | null = null;
  let failure = "";
  for (let attempt = 0; attempt < 2 && !parsed && !recovered; attempt++) {
    try {
      const res = await fetch(ep.url, {
        method: "POST",
        headers,
        body: JSON.stringify({
          model: ep.model,
          messages: [
            { role: "system", content: system },
            { role: "user", content: user },
          ],
          max_tokens: 300,
          temperature: 0.0, // deterministic routing
          ...(isCloud ? { response_format: { type: "json_object" } } : {}),
          ...(isLocal ? { repetition_penalty: 1.1 } : {}),
        }),
        signal: AbortSignal.timeout(DECISION_TIMEOUT_MS),
      });

      if (!res.ok) {
        failure = `HTTP ${res.status}`;
        throw new Error(failure);
      }

      const data = (await res.json()) as {
        choices?: { message?: { content?: string; reasoning_content?: string } }[];
      };
      const msg = data?.choices?.[0]?.message;
      // Some thinking models put the actual answer in reasoning_content when content is empty
      const raw = (msg?.content?.trim() || msg?.reasoning_content?.trim()) ?? "";
      parsed = parseDecision(raw);
      // Unparsable JSON is often still a usable answer — the tool name is in the
      // text. Accept it instead of spending the second call.
      if (!parsed) {
        recovered = extractTool(raw, allowedTools);
        if (!recovered) failure = "unparsable decision";
      }
    } catch (err) {
      const name = (err as Error)?.name;
      failure = failure || (err as Error)?.message || "request failed";
      if (name === "TimeoutError" || name === "AbortError") break;
    }
  }

  if (parsed) {
    // A tool the registry did not offer is not runnable: answer directly rather
    // than pushing an unsupported hop (e.g. "query" with no collections) into
    // the pipeline.
    const tool = allowedTools.includes(parsed.tool as ToolName)
      ? (parsed.tool as ToolName)
      : "text_response";

    return { tool, reasoning: parsed.reasoning ?? "", fallback: false };
  }

  if (recovered) {
    return { tool: recovered, reasoningKey: "recoveredNonJson", reasoning: "", fallback: false };
  }

  // Fall back to a tool that can still produce an answer. Logged: a silent
  // fallback hides the fact that routing degraded to "whatever the user has".
  // A query about the outside world goes to the web even here, so a slow gateway
  // does not quietly answer "search documents" for "who won yesterday".
  const external = webSearch && looksExternal(userQuery);
  const canQuery = allowedTools.includes("query");
  const canWeb = allowedTools.includes("web_search");
  const fallbackTool: ToolName = canQuery
    ? external && canWeb
      ? "web_search"
      : "query"
    : canWeb
      ? "web_search"
      : "text_response";
  console.warn(
    `[decision] routing LLM unavailable (${failure || "unknown"}) — falling back to ${fallbackTool}`,
  );

  return {
    tool: fallbackTool,
    reasoningKey: hasCollections ? "fallbackDocuments" : "fallbackDefault",
    reasoning: "",
    fallback: true,
  };
}

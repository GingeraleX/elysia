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
 *
 * Phase 3 GAP-7 fix from plan_chat.md
 */

import type { ModelEndpoint } from "./modelRegistry";

export type ToolName = "text_response" | "query" | "aggregate" | "visualize" | "retrieve_structured";

export interface AgentDecision {
  tool: ToolName;
  /** For retrieve_structured: which display type the caller should use */
  displayHint?: "ticket" | "ecommerce" | "document" | "conversation" | "message" | "table";
  reasoning: string;
  /** true when decision LLM could not determine intent or timed out — fall back to "query" */
  fallback: boolean;
}


/** Available tool descriptions sent to the decision LLM (mirrors DecisionPrompt.available_actions) */
const TOOL_DESCRIPTIONS: Record<ToolName, string> = {
  text_response:
    "Answer the user directly using general knowledge or the current conversation. " +
    "Use this for greetings, identity questions ('Who are you?'), " +
    "questions about your capabilities, or anything that does NOT require searching documents.",
  query:
    "Search the knowledge base (vector search) to retrieve relevant records, then synthesize an answer. " +
    "Use this when the user asks about specific data, documents, people, financials, procedures, or any business content.",
  aggregate:
    "Perform statistical aggregation over a collection: count, sum, average, group-by. " +
    "Use this when the user asks 'how many', 'total', 'average', 'sum of' something across documents.",
  visualize:
    "Retrieve data and render it as a visual chart (bar, line, scatter, histogram). " +
    "Use this when the user asks to 'plot', 'chart', 'graph', 'visualize', 'show a trend', " +
    "'distribution of', 'compare X vs Y', or any request that implies a visual output.",
  retrieve_structured:
    "Retrieve records and display them as rich structured cards (tickets, products, documents, messages, threads). " +
    "Use this when the user asks to 'list', 'show', 'find', 'search for' specific entities " +
    "like issues, tickets, products, items, emails, messages, or documents.",
};

/**
 * The decision prompt — mirrors DecisionPrompt in prompt_templates.py.
 *
 * Uses JSON mode / structured output. Expected response:
 *   { "tool": "query"|"aggregate"|"text_response", "reasoning": "..." }
 *
 * Falls back to "query" on parse failure so the system is always safe.
 */
function buildDecisionPrompt(
  userQuery: string,
  hasCollections: boolean,
  conversationHistory: string
): { system: string; user: string } {
  const availableTools = hasCollections
    ? (["text_response", "query", "aggregate", "visualize", "retrieve_structured"] as ToolName[])
    : (["text_response"] as ToolName[]);

  const toolList = availableTools
    .map((t) => `- "${t}": ${TOOL_DESCRIPTIONS[t]}`)
    .join("\n");

  const unavailableNote = !hasCollections
    ? '\n\nNOTE: "query" and "aggregate" are UNAVAILABLE because no knowledge base collections are selected by the user.'
    : "";

  const historySection = conversationHistory
    ? `\n\nRecent conversation:\n${conversationHistory}`
    : "";

  return {
    system: `You are a routing agent for an AI assistant. Your ONLY job is to select the best tool for the user's request.

Available tools:
${toolList}${unavailableNote}

Respond with ONLY valid JSON in this exact format:
{"tool": "<tool_name>", "reasoning": "<one sentence why>"}

Do not add any other text before or after the JSON.`,
    user: `${historySection}\n\nUser message: "${userQuery}"\n\nWhich tool should handle this?`,
  };
}

/**
 * Calls the LLM for a routing decision.
 * Uses the BASE (fast/cheap) model — decision is a trivial task.
 * Times out in 8s to avoid blocking the main query flow.
 * On any failure, returns { tool: "query", fallback: true }.
 */
export async function decideIntent(
  userQuery: string,
  hasCollections: boolean,
  conversationHistory: string,
  ep: ModelEndpoint
): Promise<AgentDecision> {
  // Fast-path heuristics — skip LLM call for obvious cases to save latency
  const q = userQuery.trim().toLowerCase();

  // Identity / capability questions → always text_response, no LLM needed
  const identityPatterns = [
    /^who are you/i, /^what (is|are) your name/i, /^(hi|hello|hey|ciao|salve|buongiorno)\b/i,
    /^what can you do/i, /^help me$/i, /^what do you know/i,
  ];
  if (identityPatterns.some((p) => p.test(q))) {
    return { tool: "text_response", reasoning: "Identity or greeting — no retrieval needed.", fallback: false };
  }

  // Conversational / meta requests (language change, style, clarification) → text_response
  const conversationalPatterns = [
    /\b(parlami|rispondimi|scrivi|dimmi)\s+(in|solo\s+in)\s+\w+/i, // "parlami in inglese"
    /\bspeak\s+(to me\s+)?in\s+\w+/i,                              // "speak to me in English"
    /\b(answer|respond|reply|write)\s+(to me\s+)?in\s+\w+/i,       // "respond in Italian"
    /^(riprova|retry|ripeti|again|try again)$/i,                    // bare retry commands
    /^(ok|okay|va bene|capito|grazie|thanks|thank you|prego)\.?$/i, // acknowledgements
    /^(si|sì|no|yes|nope|yep|sure|of course|certo|esatto)\.?$/i,   // affirmations
  ];
  if (conversationalPatterns.some((p) => p.test(q))) {
    return { tool: "text_response", reasoning: "Conversational or meta request — no retrieval needed.", fallback: false };
  }

  // Aggregation keywords → aggregate (only if collections available)
  const aggregatePatterns = [
    /\bhow many\b/i, /\btotal\b.*\b(of|per)\b/i, /\b(sum|average|avg|count|conteggio|totale|media)\b/i,
    /\bquanti\b/i, /\bquante\b/i,
  ];
  if (hasCollections && aggregatePatterns.some((p) => p.test(q))) {
    return { tool: "aggregate", reasoning: "Aggregation keyword detected.", fallback: false };
  }

  // Visualization keywords → visualize (only if collections available)
  const visualizePatterns = [
    /\b(plot|chart|graph|visuali[sz]e?|visualizza|grafico)\b/i,
    /\b(bar chart|line chart|scatter|histogram|istogramma)\b/i,
    /\bshow (a |me a |the )?(trend|distribution|comparison|graph|chart|plot)\b/i,
    /\bcompare\b.+\bvs\b/i,
    /\bdistribution of\b/i,
    /\bover time\b/i,
  ];
  if (hasCollections && visualizePatterns.some((p) => p.test(q))) {
    return { tool: "visualize", reasoning: "Visualization keyword detected.", fallback: false };
  }

  // Structured card retrieval — detect entity type and provide displayHint
  if (hasCollections) {
    // Table / list requests — EN + IT ("tabella", "elenca", "lista", "mostrami", "fai una tabella")
    const tablePatterns = [
      /\b(table|tabella|elenco|lista)\b/i,                                // explicit table/list nouns (IT+EN)
      /\bfai (una |la )?tabella\b/i,                                       // "fai una tabella"
      /\b(show|display|render|give|create).*(table|tabella|grid)\b/i,     // "show a table of..."
      /\b(list (all|the|me)|show me a list|dammi (una |la )?lista)\b/i,   // "list all X" / "dammi una lista"
      /\b(elenca|mostrami|dammi).*(servi[cz]|prodott|record|item|voci|voice)\b/i, // "elenca i servizi"
    ];
    if (tablePatterns.some((p) => p.test(q))) {
      return { tool: "retrieve_structured", displayHint: "table", reasoning: "Table/list request detected.", fallback: false };
    }

    if (/\b(issue|ticket|bug|task|pr|pull request|github)\b/i.test(q)) {
      return { tool: "retrieve_structured", displayHint: "ticket", reasoning: "Ticket/issue retrieval detected.", fallback: false };
    }
    if (/\b(product|item|dress|clothing|shoe|ecommerce|catalog|shop|buy|price)\b/i.test(q)) {
      return { tool: "retrieve_structured", displayHint: "ecommerce", reasoning: "Product/ecommerce retrieval detected.", fallback: false };
    }
    if (/\b(document|doc|article|wiki|page|pdf|chapter|section)\b/i.test(q)) {
      return { tool: "retrieve_structured", displayHint: "document", reasoning: "Document retrieval detected.", fallback: false };
    }
    if (/\b(conversation|thread|chat|email chain|slack|channel)\b/i.test(q)) {
      return { tool: "retrieve_structured", displayHint: "conversation", reasoning: "Thread/conversation retrieval detected.", fallback: false };
    }
    if (/\b(message|messages|dm|direct message|inbox|sent by|from:)\b/i.test(q)) {
      return { tool: "retrieve_structured", displayHint: "message", reasoning: "Individual message retrieval detected.", fallback: false };
    }
  }

  // No collections available → always text_response
  if (!hasCollections) {
    return { tool: "text_response", reasoning: "No collections selected — answering directly.", fallback: false };
  }

  // For everything else, ask the LLM (using base/fast model)
  try {
    const { system, user } = buildDecisionPrompt(userQuery, hasCollections, conversationHistory);

    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (ep.apiKey) headers["Authorization"] = `Bearer ${ep.apiKey}`;

    // response_format:json_object is only supported by OpenAI-compatible cloud APIs.
    // Local inference servers (Ollama, llama-server, LM Studio) typically return 400/422
    // for this field — the prompt already enforces JSON-only output so it's not needed.
    const isCloud = ep.provider === "openai" || ep.provider === "openrouter" || ep.provider === "anthropic";
    const isLocal = !isCloud;

    const res = await fetch(ep.url, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: ep.model,
        messages: [
          { role: "system", content: system },
          { role: "user", content: user },
        ],
        max_tokens: 120,
        temperature: 0.0, // deterministic routing
        ...(isCloud ? { response_format: { type: "json_object" } } : {}),
        ...(isLocal ? { repetition_penalty: 1.1 } : {}),
      }),
      signal: AbortSignal.timeout(8_000),
    });

    if (!res.ok) throw new Error(`Decision LLM ${res.status}`);

    const data = await res.json() as { choices?: { message?: { content?: string; reasoning_content?: string } }[] };
    const msg = data?.choices?.[0]?.message;
    // Some thinking models put the actual answer in reasoning_content when content is empty
    const raw = (msg?.content?.trim() || msg?.reasoning_content?.trim()) ?? "";

    // Parse JSON — strip markdown code fences AND leading <think>...</think> blocks
    // that some models emit despite being asked for pure JSON.
    const withoutThink = raw.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
    const jsonStr = withoutThink.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
    const parsed = JSON.parse(jsonStr) as { tool?: string; reasoning?: string };

    const tool = (["text_response", "query", "aggregate", "visualize", "retrieve_structured"] as ToolName[]).includes(parsed.tool as ToolName)
      ? (parsed.tool as ToolName)
      : "query";

    return { tool, reasoning: parsed.reasoning ?? "", fallback: false };
  } catch {
    // Any failure → safe fallback to "query" so user always gets an answer
    return { tool: "query", reasoning: "Fallback — LLM routing unavailable.", fallback: true };
  }
}


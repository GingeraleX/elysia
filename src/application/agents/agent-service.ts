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
 * This module is the ORCHESTRATOR only. The three concerns that had accreted
 * around it live in their own modules and are called, not re-implemented
 * (proven by `agents-wiring.test.ts`):
 *   `routing-prompt.ts`  — assembles the prompt from the catalog
 *   `decision-parser.ts` — reads a tool name back out of an untidy answer
 *   `vocabulary.ts`      — the degraded-routing word heuristics
 *
 * Phase 3 GAP-7 fix from plan_chat.md
 */

import type { ModelEndpoint } from "../../domain/inference/model-registry";
import { toolRegistry, type ToolName, type ToolRegistry } from "../../domain/graph/tool-registry";
import { decideByKeyword } from "./keyword-rules";
import type { AgentDecision } from "./agent-decision";
import { buildRoutingPrompt } from "./routing-prompt";
import { extractTool, parseDecision } from "./decision-parser";
import { looksExternal, looksInternal } from "./vocabulary";

// Re-exports kept so existing import sites (`route-stage.ts`,
// `system-message.ts`, and the agent tests) do not need a coordinated
// rename — the rename is its own checkpoint per the project's split
// discipline.
export type { AgentDecision };
export { decideByKeyword, keywordRuleIds, registerKeywordRule } from "./keyword-rules";
export type { KeywordRule } from "./keyword-rules";
export { buildRoutingPrompt } from "./routing-prompt";
export type { ToolName };

/**
 * Regex fast paths for the knowledge-base tools live in `keyword-rules.ts`.
 * They run only while web_search is NOT registered: with the internet tool
 * available these lists claim the branch before the decision agent sees the
 * request, which is how "find/summarise/price…" questions landed in Search
 * Documents even when the answer lived on the web.
 */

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

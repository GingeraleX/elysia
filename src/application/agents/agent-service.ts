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
import {
  availableToolNames,
  toolRegistry,
  type ToolName,
  type ToolRegistry,
} from "../../domain/graph/tool-registry";
import { decideByKeyword, displayHintFor } from "./keyword-rules";
import { classifyFollowUp } from "../../domain/conversation/follow-up";
import { vocabularyFor } from "../../domain/conversation/vocabulary";
import { explicitWebRequest, webIntent } from "../../domain/web/web-intent";
import type { Locale } from "../../domain/locales/types";
import type { AgentDecision } from "./agent-decision";
import { buildRoutingPrompt } from "./routing-prompt";
import { extractTool, parseDecision } from "./decision-parser";
import { looksExternal, looksInternal } from "./vocabulary";
import { erpRouteIntent } from "../../domain/erp/erp-intent";
import { callModel, ModelCallError } from "../llm/call-model";
import { answerField, answerMessage } from "../llm/model-answer";
import type { ThinkingState, TraceRecorder } from "../../domain/trace";
import { chainFromMessage } from "../trace/thinking-chain";
import { summarizeThinking } from "../trace/cot-summary";
import { logWarn } from "../../shared/pipeline-logger";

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
  erp?: boolean;
  /**
   * The tool whose failure this decision is recovering from, if any.
   *
   * A rule that forces a tool must not force it again right after it failed:
   * the retry would repeat the same fault until the budget is spent.
   */
  recoveringFrom?: string;
  /**
   * Whether this deployment has SearXNG. Nothing in the UI toggles it.
   *
   * It is a capability, not a decision: the tool is only *offered* when the
   * request also has collections to answer from (see `decideIntent`).
   */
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
  /**
   * Where the routing call is recorded.
   *
   * Absent: the call is not recorded. The recorder is a port, so the router
   * does not know whether the turn is being traced.
   */
  recorder?: TraceRecorder;
  /**
   * The language the question was asked in.
   *
   * A follow-up is recognised by its own language's markers: "impaginali" points
   * back at the previous answer in Italian and means nothing in English. Absent
   * means English, the same default the locale resolver uses.
   */
  locale?: Locale;
  /**
   * Whether the conversation holds an earlier turn.
   *
   * Not read off the routing context: that context also carries what the walk
   * found and what went wrong, so a first turn recovering from a failed tool
   * would look like a conversation with something to recall.
   */
  hasPriorTurns?: boolean;
  /**
   * Capture the router's own thinking.
   *
   * Present means "on": the router's chain is read out of its answer,
   * summarised by the cheap model named here, and carried on the decision so
   * the route step can show it. Absent means the chain is not captured and no
   * extra call is made.
   *
   * Off by default: it costs a model call per turn, and the chain can hold the
   * tenant's own documents.
   */
  thinking?: {
    /** The cheap model that writes the summary. */
    summaryEndpoint: ModelEndpoint;
  };
  /**
   * The turn's cancellation signal.
   *
   * The routing call is the longest wait before any answer exists, so a stop
   * that only landed at the next hop boundary waited out its whole deadline.
   * Handing the signal to the call ends it when the reader presses stop.
   */
  signal?: AbortSignal;
}

/**
 * How a failed routing call reads in the log line.
 *
 * A refusal is named by its status — that is what the reader needs to know
 * whether the model was down or the request was wrong.
 */
function describeRoutingFailure(err: unknown): string {
  if (err instanceof ModelCallError) {
    if (err.failure === "refused") return `HTTP ${err.status}`;
    return err.message || "request failed";
  }
  return (err instanceof Error ? err.message : "") || "request failed";
}

/**
 * True when the request was aborted rather than refused.
 *
 * A timeout is not worth a second attempt: the same slow model would be slow
 * again, and the turn would be delayed twice over.
 */
function isAbortedCall(err: unknown): boolean {
  return err instanceof ModelCallError && err.aborted;
}

/**
 * The web route stands only when the question earns it.
 *
 * The router may propose the internet — it is good at reading a question — but
 * a proposal is not a decision. "Cos'è Arcanode?" reads like a question about
 * a public company, and the internet answered it with a stranger's answer
 * while the corpus held the right one.
 *
 * A refused web falls back to the corpus: the tenant's own documents are the
 * tenant's own answer. When the graph offers nothing else, the turn goes
 * where the tenant's graph points — a preset that allows only the web has
 * already said what it wants.
 */
function gateWebRoute(
  tool: ToolName,
  query: string,
  can: (tool: ToolName) => boolean,
): { tool: ToolName; refused: boolean } {
  if (tool !== "web_search") return { tool, refused: false };
  if (webIntent(query) !== "none") return { tool, refused: false };
  if (can("query")) return { tool: "query", refused: true };
  if (can("text_response")) return { tool: "text_response", refused: true };
  return { tool, refused: false };
}

/**
 * Calls the LLM for a routing decision.
 * Uses the BASE (fast/cheap) model — decision is a trivial task.
 * Times out in 12s to avoid blocking the main query flow.
 * On failure it falls back to a tool that can still answer: "query" when the
 * user has collections, otherwise text_response.
 */
export async function decideIntent(
  userQuery: string,
  hasCollections: boolean,
  conversationHistory: string,
  ep: ModelEndpoint,
  opts: DecisionOptions = {},
): Promise<AgentDecision> {
  // The web tool completes a knowledge base: it answers what the tenant's own
  // documents do not. A tenant with no collections has no documents to be
  // outside of, so offering it there sent the turn to the internet — which
  // answered questions about data the tenant does not have and left the
  // follow-up suggestions nothing to work with.
  //
  // With the tool withheld, the empty tenant lands on the rule that already
  // says what to do without data: answer in prose ("noCollections").
  const webSearch = opts.webSearch === true && hasCollections;
  const registry = opts.registry ?? toolRegistry;
  // Candidate list for this deployment: whatever the registry says is
  // registered here (web_search only with SearXNG credentials, knowledge tools
  // only with collections), minus this user's opt-outs. Every fast path below
  // and the prompt itself read from this list, so a disabled tool can never
  // come back through a regex.
  const presetTools = opts.presetTools;
  const allowedTools = availableToolNames(
    { hasCollections, webSearch, erp: opts.erp, userId: opts.userId },
    registry,
  ).filter((name) => !presetTools || presetTools.includes(name));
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
  if (webSearch && can("web_search") && explicitWebRequest(q)) {
    return { tool: "web_search", reasoningKey: "explicitWeb", reasoning: "", fallback: false };
  }

  // ── A question that leans on the conversation ───────────────────────────
  // "impaginali come 3 prodotti" asked for the packages the turn before had
  // listed, and the router — seeing only a question about products — sent it to
  // the dataset. Nothing below this line knows the conversation is the source,
  // so the branch is claimed here, ahead of the keyword lists and the model.
  //
  // Only recall and transform: a question asking for more on the same subject
  // ("and for the Large plan?") genuinely needs new data.
  if (can("recall") && opts.hasPriorTurns === true) {
    const followUp = classifyFollowUp(userQuery, vocabularyFor(opts.locale ?? "en"));
    if (followUp === "recall" || followUp === "transform") {
      const displayHint = followUp === "transform" ? displayHintFor(userQuery) : undefined;
      return {
        tool: "recall",
        ...(displayHint ? { displayHint } : {}),
        reasoningKey: "conversationRecall",
        reasoning: "",
        fallback: false,
      };
    }
  }

  // ── Live business records ───────────────────────────────────────────────
  // A question that names the ERP, or lists the records it holds, is about
  // live business data: the sampled router used to send "elenca tutti i
  // clienti" to a document search. The rule decides the hop without a model
  // call, and claims only unambiguous shapes — document/chart wording and
  // write verbs stay with the router. A turn recovering from a failed silkode
  // hop is left to the model, which can take another road.
  if (can("silkode") && opts.recoveringFrom !== "silkode" && erpRouteIntent(userQuery) !== null) {
    return { tool: "silkode", reasoningKey: "ruleFired", reasoning: "", fallback: false };
  }

  // ── Internal vocabulary beats the internet ──────────────────────────────
  // Unless the user explicitly asked for the web (handled above), a question
  // about offers, prices, contracts, clients, tickets or documents is about
  // their own data. Letting the model decide sent "Business plan vs On-Premise"
  // pricing to SearXNG, which answered with a competitor's public pricing.
  if (webSearch && hasCollections && can("query") && !can("silkode") && looksInternal(q)) {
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
  if (!webSearch && !can("silkode")) {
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
  // The router's chain, read out of its answer. Empty unless the tenant asked
  // for it — the capture itself costs nothing, the summary does.
  let chain = "";
  for (let attempt = 0; attempt < 2 && !parsed && !recovered; attempt++) {
    try {
      const res = await callModel({
        kind: "route",
        endpoint: ep,
        body: {
          model: ep.model,
          messages: [
            { role: "system", content: system },
            { role: "user", content: user },
          ],
          max_tokens: 300,
          temperature: 0.0, // deterministic routing
          ...(isCloud ? { response_format: { type: "json_object" } } : {}),
          ...(isLocal ? { repetition_penalty: 1.1 } : {}),
        },
        timeoutMs: DECISION_TIMEOUT_MS,
        recorder: opts.recorder,
        ...(opts.signal ? { signal: opts.signal } : {}),
      });

      const message = answerMessage(res.json);
      const content = answerField(message, "content");
      const reasoning = answerField(message, "reasoning_content");
      // Some thinking models put the actual answer in reasoning_content when content is empty
      const raw = content.trim() || reasoning.trim();
      if (opts.thinking) {
        chain = chainFromMessage(content, reasoning);
      }
      parsed = parseDecision(raw);
      // Unparsable JSON is often still a usable answer — the tool name is in the
      // text. Accept it instead of spending the second call.
      if (!parsed) {
        recovered = extractTool(raw, allowedTools);
        if (!recovered) failure = "unparsable decision";
      }
    } catch (err) {
      failure = failure || describeRoutingFailure(err);
      // A timeout is not retried: waiting twice for the same slow model only
      // delays the answer.
      if (isAbortedCall(err)) break;
    }
  }

  // ── The router's own thinking ─────────────────────────────────────────
  // Captured only when the tenant asked for it. The chain stays on the
  // server: what travels is the summary, written by the cheap model.
  let thinking: ThinkingState | undefined;
  let thinkingSummary: string | undefined;
  if (opts.thinking) {
    const summarized = await summarizeThinking({
      endpoint: opts.thinking.summaryEndpoint,
      chain,
      query: userQuery,
      recorder: opts.recorder,
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    thinking = summarized.thinking;
    thinkingSummary = summarized.summary;
  }

  if (parsed) {
    // A tool the registry did not offer is not runnable: answer directly rather
    // than pushing an unsupported hop (e.g. "query" with no collections) into
    // the pipeline.
    const offered = allowedTools.includes(parsed.tool as ToolName)
      ? (parsed.tool as ToolName)
      : "text_response";
    const gated = gateWebRoute(offered, userQuery, can);

    if (gated.refused) {
      // The model proposed the internet for a question that did not earn it.
      // Its own sentence explains a branch that was not taken, so the branch
      // carries the system's reason instead.
      return {
        tool: gated.tool,
        reasoningKey: "webNotRequested",
        reasoning: "",
        fallback: false,
        ...(thinking ? { thinking } : {}),
        ...(thinkingSummary ? { thinkingSummary } : {}),
      };
    }

    return {
      tool: gated.tool,
      reasoning: parsed.reasoning ?? "",
      fallback: false,
      ...(thinking ? { thinking } : {}),
      ...(thinkingSummary ? { thinkingSummary } : {}),
    };
  }

  if (recovered) {
    const gated = gateWebRoute(recovered, userQuery, can);
    if (gated.refused) {
      return {
        tool: gated.tool,
        reasoningKey: "webNotRequested",
        reasoning: "",
        fallback: false,
        ...(thinking ? { thinking } : {}),
        ...(thinkingSummary ? { thinkingSummary } : {}),
      };
    }
    return {
      tool: gated.tool,
      reasoningKey: "recoveredNonJson",
      reasoning: "",
      fallback: false,
      ...(thinking ? { thinking } : {}),
      ...(thinkingSummary ? { thinkingSummary } : {}),
    };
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
  logWarn(
    `[decision] routing LLM unavailable (${failure || "unknown"}) — falling back to ${fallbackTool}`,
  );

  return {
    tool: fallbackTool,
    reasoningKey: hasCollections ? "fallbackDocuments" : "fallbackDefault",
    reasoning: "",
    fallback: true,
  };
}

/**
 * node-decision.ts — the router's choice at one decision point.
 *
 * The traversal stage asks "which tool does this node offer next?"; this
 * module answers it by calling the router with that node's options and
 * nothing else. Two things make it more than a call to `decideIntent`:
 *
 *   - the router is narrowed to the options the node offers, so a tool the
 *     graph does not lead to can never be chosen — not even by a fast-path
 *     regex, and not even as the fallback when the model is down;
 *   - the reasoning the router gives is resolved for the reader and recorded
 *     as the turn's routing step, exactly as the single decision of the old
 *     pipeline was.
 *
 * The router's own history — the conversation so far — is separate from the
 * traversal's context (what the tools produced). Both reach the prompt: the
 * first as the conversation, the second as what the walk has found so far.
 */

import { decideIntent } from "../../agents/agent-service";
import type { AgentDecision } from "../../agents/agent-service";
import { reasoningText } from "../../../domain/graph/graph-model";
import type { ModelEndpoint } from "../../../domain/inference/model-registry";
import type { Locale } from "../../../domain/locales/types";
import type { StackMode } from "../../../infrastructure/inference/runtime/runtime-state";
import type { TraceRecorder } from "../../../domain/trace";
import type { TraversalDecision, TraversalDecider } from "./traversal-stage";
import type { ToolFailure } from "@enviria/contracts";

/**
 * The endpoint a routing decision goes to.
 *
 * In `big_brain` the flash slot is not running, so the decision has to use the
 * brain's endpoint rather than wait for a dead port.
 */
export function routingEndpoint(
  stackMode: StackMode,
  base: ModelEndpoint,
  complex: ModelEndpoint,
): ModelEndpoint {
  return stackMode === "big_brain" ? complex : base;
}

export interface NodeDeciderDeps {
  /** The user's question. */
  query: string;
  /** The conversation so far, as the router reads it. */
  history: string;
  /** The endpoint the decision goes to. */
  endpoint: ModelEndpoint;
  /** Whether the turn has collections to answer from. */
  hasCollections: boolean;
  /** Whether this deployment can search the internet. */
  webSearch: boolean;
  /** The user whose opt-outs apply. */
  userId: string;
  /** The reader's locale — a system-authored reason is resolved through it. */
  locale: Locale;
  /** Where the decision is recorded. */
  recorder?: TraceRecorder;
  /**
   * Capture the router's own thinking.
   *
   * Off by default: it costs a model call per hop, and the chain can hold the
   * tenant's own documents.
   */
  thinking?: { summaryEndpoint: ModelEndpoint };
  /** The turn's cancellation signal, handed to the routing call. */
  signal?: AbortSignal;
}

/**
 * The line the router reads when the walk is recovering from a failure.
 *
 * The router's own language, because it is a prompt rather than a sentence for
 * the reader. It says what failed: a router that does not know what went wrong
 * picks the same tool again for the same reason, and the turn learns nothing
 * from the second failure that the first one did not already say.
 */
function failureContext(failure: ToolFailure): string {
  return `The "${failure.tool}" tool failed: ${failure.error}. Choose a different tool to answer the question.`;
}

/**
 * The router, as the traversal stage sees it.
 *
 * One decider per turn: it carries the turn's question, history and endpoint,
 * and is asked once per hop with the options that hop offers.
 */
export function nodeDecider(deps: NodeDeciderDeps): TraversalDecider {
  const {
    query,
    history,
    endpoint,
    hasCollections,
    webSearch,
    userId,
    locale,
    recorder,
    thinking,
    signal,
  } = deps;

  return async (request): Promise<TraversalDecision> => {
    const startedAt = Date.now();
    // The context the router reads: the conversation, what the walk found, and
    // — when the walk is recovering from a failure — what went wrong.
    const context = [
      history,
      request.context,
      ...(request.failure ? [failureContext(request.failure)] : []),
    ]
      .filter((part) => part.trim())
      .join("\n\n");
    const decision: AgentDecision = await decideIntent(query, hasCollections, context, endpoint, {
      webSearch,
      erp: request.options.some((option) => option.tool === "silkode"),
      userId,
      locale,
      hasPriorTurns: history.trim().length > 0,
      ...(request.failure ? { recoveringFrom: request.failure.tool } : {}),
      // The node's options are the whole candidate list: a tool the graph
      // does not lead to from here is not on offer.
      presetTools: request.options.map((option) => option.tool),
      recorder,
      ...(thinking ? { thinking } : {}),
      ...(signal ? { signal } : {}),
    });

    const reasoning = decision.reasoningKey
      ? reasoningText(decision.reasoningKey, locale)
      : decision.reasoning;

    recorder?.recordStep({
      kind: "route",
      tool: decision.tool,
      reason: reasoning,
      model: endpoint.model,
      provider: endpoint.provider,
      preset: request.presetId,
      duration_ms: Date.now() - startedAt,
      ...(decision.thinking ? { thinking: decision.thinking } : {}),
      ...(decision.thinkingSummary ? { thinking_summary: decision.thinkingSummary } : {}),
      // A flag, not a sentence: the reader renders it in their own language.
      ...(decision.fallback ? { fallback: true } : {}),
    });

    return { decision, reasoning };
  };
}

/**
 * The routing decision shape every part of the agent agrees on.
 *
 * Extracted from `agent-service.ts` so the keyword registry and the prompt
 * builder can reference the same type without importing the orchestrator
 * (which would be a cycle — `decideIntent` needs both).
 */
import type { ToolName } from "../../domain/graph/tool-registry";
import type { GraphReasoningKey } from "../../domain/graph/graph-model";
import type { DisplayHint } from "../../domain/brain/display-hint";
import type { ThinkingState } from "../../domain/trace";

export interface AgentDecision {
  tool: ToolName;
  /** Which display the answer should be rendered as. */
  displayHint?: DisplayHint;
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
  /**
   * What the router's own thinking was, when the tenant asked for it.
   *
   * Absent when the decision came from a fast path (no model was asked) or
   * when thinking capture is off. The chain itself never travels here — only
   * its summary.
   */
  thinking?: ThinkingState;
  /** The router's thinking, in the reader's words. Short by construction. */
  thinkingSummary?: string;
}

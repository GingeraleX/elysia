/**
 * The routing decision shape every part of the agent agrees on.
 *
 * Extracted from `agent-service.ts` so the keyword registry and the prompt
 * builder can reference the same type without importing the orchestrator
 * (which would be a cycle — `decideIntent` needs both).
 */
import type { ToolName } from "../../domain/graph/tool-registry";
import type { GraphReasoningKey } from "../../domain/graph/graph-model";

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

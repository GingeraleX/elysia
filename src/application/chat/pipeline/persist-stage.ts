import type { EdgePayload } from "@enviria/contracts";
import type { TurnTrace } from "../../../domain/trace";
import type { PresetGraph } from "../../../domain/graph/preset-validation";
import type { ToolName } from "../../../domain/graph/tool-registry";
import type { ChatTurnService } from "../chat-turn-port";
import { logWarn } from "../../../shared/pipeline-logger";

/**
 * The persist stage of a turn: append the exchange to the conversation and save
 * it. Everything it needs is passed in, so the caller keeps ownership of the
 * socket and of the turn's streaming state.
 */
export interface PersistTurnInput {
  service: ChatTurnService;
  userId: string;
  conversationId: string;
  queryId: string;
  query: string;
  answer: string;
  previousTurns: unknown[];
  startedAt: number;
  answeredAt: number;
  tool: ToolName;
  /** The leaf node the answer was attributed to (see docs/protocol.md). */
  leafId: string;
  toolMessage: string;
  reasoning: string;
  /** Immutable snapshot of what could run this turn. */
  graph: PresetGraph;
  /** The hops this turn actually took, with their reasoning and reset flags. */
  edges: EdgePayload[];
  presetId: string;
  baseModel: string;
  complexModel: string;
  collections: string[];
  title: string;
  /**
   * The turn's structured trace. Persisted next to the transcript, so the
   * reasoning view can explain a turn that happened yesterday.
   */
  trace?: TurnTrace;
}

/**
 * Persistence is best-effort: a failed write must never lose the answer the
 * client already received, so this never throws.
 *
 * Best-effort is not silent, though: a turn that is not written is a
 * conversation that vanishes, and the client sees an answer it cannot reopen.
 * Every way the write can be skipped is reported, so the loss is visible in
 * the log rather than only in the missing conversation.
 */
export async function persistTurn(input: PersistTurnInput): Promise<void> {
  try {
    // Guests resolve to the showcase tenant so their transcript is persisted
    // like anyone else's — scoped by user_id (their device fingerprint), so it
    // stays private to the device that asked.
    const tenantId = await input.service.resolveTenantForUser(input.userId);
    if (!tenantId) {
      logWarn("[persist] no tenant for the caller; the turn was not saved:", input.conversationId);
      return;
    }

    // The assistant turn carries the flow view as structured data, not as
    // transcript messages: `graph` is the immutable snapshot of what could run
    // this turn, `edges` are the hops it actually took, and `preset_id` records
    // which preset produced it. Readers treat all of it as optional, and none of
    // it is appended to the message transcript.
    const updatedTree = [
      ...input.previousTurns,
      {
        role: "user",
        content: input.query,
        query_id: input.queryId,
        timestamp: new Date(input.startedAt).toISOString(),
      },
      {
        role: "assistant",
        content: input.answer,
        query_id: input.queryId,
        timestamp: new Date(input.answeredAt).toISOString(),
        tool: input.tool,
        tool_node: input.leafId,
        // Tools that never send a tool-node update (text_response) keep the
        // decision reasoning as their node text, so every turn has one.
        tool_message: input.toolMessage || input.reasoning || "",
        reasoning: input.reasoning,
        graph: input.graph,
        graph_version: 1,
        edges: input.edges,
        preset_id: input.presetId,
        base_model: input.baseModel,
        complex_model: input.complexModel,
        collections: input.collections,
        duration_ms: input.answeredAt - input.startedAt,
        // The trace rides along with the turn: what was chosen, what was
        // retrieved and how long the model took. It is bounded, so it cannot
        // outgrow the transcript it lives in.
        ...(input.trace ? { trace: input.trace } : {}),
      },
    ];

    await input.service.saveTree(
      input.conversationId,
      input.userId,
      tenantId,
      input.title,
      updatedTree,
    );
  } catch (error) {
    // Non-fatal: the answer already reached the client.
    logWarn("[persist] saving the turn failed:", input.conversationId, (error as Error).message);
  }
}

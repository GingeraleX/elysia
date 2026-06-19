import type { AgentDecision } from "../../agents/agent-service";
import type { EnvRecord } from "../../../domain/brain/environment-context";
import { buildSystemMessage, type AgentPersona } from "../../../domain/brain/system-message";
import {
  buildWebSearchContext,
  type WebSearchResult,
} from "../../../infrastructure/web-search/searxng-service";
import type { ModelEndpoint } from "../../../domain/inference/model-registry";
import { buildViewEnvironment } from "../view-environment";
import { plog } from "../../../shared/pipeline-logger";
import type { Locale, Messages } from "../../../domain/locales/types";
import type { ChatTurnService } from "../chat-turn-port";
import type { FrameSender } from "./frame-sender";
import { aggregateTool } from "./tools/aggregate";
import { queryTool } from "./tools/query";
import { retrieveStructuredTool } from "./tools/retrieve-structured";
import { textResponseTool } from "./tools/text-response";
import { visualizeTool } from "./tools/visualize";
import { webSearchTool } from "./tools/web-search";
import type { QueryEmbedder, ToolDispatch } from "./tools/tool-contract";

/**
 * The six tool handlers, their shared contract and the routing stage.
 *
 * A handler is a value in a table keyed by `ToolName`, not a branch: the set is
 * exhaustive by type, each handler can be replaced for one turn through
 * `toolDispatch`, and what a tool contributes is a returned value rather than
 * state left behind for the next branch to read.
 *
 * The contract lives in `tools/tool-contract.ts` and the handlers in
 * `tools/<tool>.ts`; this module owns the input, the dispatch table and the
 * stage, and re-exports the contract so callers still have one import.
 */

export type {
  QueryEmbedder,
  ToolContext,
  ToolDispatch,
  ToolHandler,
  ToolOutcome,
} from "./tools/tool-contract";

export interface ToolStageInput {
  service: ChatTurnService;
  decision: AgentDecision;
  emit: FrameSender;
  sendEdge: (from: string, to: string, reasoning: string, resetTree: boolean) => void;
  sendThinking: (text: string, tool: string) => void;
  userId: string;
  conversationId: string;
  queryId: string;
  query: string;
  /** Query with the previous question folded in, for follow-ups. */
  searchQuery: string;
  collectionNames: string[];
  locale: Locale;
  messages: Messages;
  agentPersona: AgentPersona;
  answeredLeafId: string;
  decisionReasoning: string;
  complexEndpoint: ModelEndpoint;
  /** Raw tenant settings, read by the embedder resolution. */
  rawSettings: Record<string, unknown> | undefined;
  /**
   * Query embedder for the hybrid search. Defaults to the local
   * sentence-transformer; a turn driven by tests (or a deployment with no
   * local model) injects a stub so retrieving never downloads a model.
   */
  embedQuery?: QueryEmbedder;
  /**
   * The dispatch table for this turn. The handlers above run when the caller
   * has no substitute; injecting one is how a single tool is replaced without
   * a module mock standing in for the whole stage.
   */
  toolDispatch?: ToolDispatch;
}

export type ToolStageResult =
  | { completed: false }
  | {
      completed: true;
      envRecords: EnvRecord[];
      webResults: WebSearchResult[];
      webSearchError: string;
      /** Outcome text shown on the tool node and used as edge reasoning. */
      toolMessage: string;
      systemMessage: string;
    };

/**
 * The tool table.
 *
 * Exhaustive by construction: `Record<ToolName, ToolHandler>` means a tool that
 * exists in the registry but has no handler does not compile, which is what the
 * trailing `else` could not say. `runToolStage` reads the table it is handed and
 * falls back to this one, so the built-ins are the default and not the only
 * option.
 */
export const builtinToolDispatch: ToolDispatch = {
  text_response: textResponseTool,
  query: queryTool,
  aggregate: aggregateTool,
  visualize: visualizeTool,
  retrieve_structured: retrieveStructuredTool,
  web_search: webSearchTool,
};

/**
 * One tool call: route the decision, emit what the tool produced.
 *
 * Emits the tool -> leaf hop (never with reset), the view-environment trace and
 * the retrieval status frames, then returns the records and system message.
 * A deployment without an API key stops here, as a value rather than a throw.
 */
export async function runToolStage(input: ToolStageInput): Promise<ToolStageResult> {
  const {
    service: weaviateService,
    decision,
    emit: send,
    sendEdge,
    sendThinking,
    userId: user_id,
    conversationId: conversation_id,
    queryId: query_id,
    query,
    searchQuery,
    collectionNames: collection_names,
    locale: uiLocale,
    messages: wsMsg,
    agentPersona,
    answeredLeafId,
    decisionReasoning,
    complexEndpoint: complexEp,
    rawSettings,
    embedQuery,
    toolDispatch,
  } = input;

  // ── Step 1: Tool execution — one handler per tool ──────────────────────
  // Mirrors: Tool.status sent before each tool runs; the tool → answer hop
  // is emitted once the outcome text is known, before the answer streams.
  const { envRecords, webResults, webSearchError, toolMessage } = await (toolDispatch ??
    builtinToolDispatch)[decision.tool]({
    service: weaviateService,
    decision,
    emit: send,
    userId: user_id,
    conversationId: conversation_id,
    queryId: query_id,
    query,
    searchQuery,
    collectionNames: collection_names,
    locale: uiLocale,
    messages: wsMsg,
    rawSettings,
    embedQuery,
  });

  // Hop 2 — tool → answer leaf, carrying the outcome as reasoning. Emitted
  // before the answer streams so the reasoning precedes what it explains,
  // and never with reset (only the turn's first edge resets). text_response
  // already closed on its single root → leaf hop above.
  if (decision.tool !== "text_response") {
    sendThinking(toolMessage, decision.tool);
    sendEdge(decision.tool, answeredLeafId, toolMessage || decisionReasoning, false);
  }

  // ── View-environment trace: what the tool actually returned ───────────
  // Upstream exposes a `view_environment` tool the decision agent calls to
  // inspect the records before answering. The records are already in hand
  // here, so the same evidence is emitted from the real outcome instead of
  // costing an extra tool hop — and it goes out before the answer, so the
  // reasoning view reads in the order it happened.
  //
  // Authorization is structural: these records came from this turn's
  // tenant-filtered retrieval, and the payload takes nothing from the
  // client. `buildViewEnvironment` drops credential-shaped columns and
  // redacts every string; the result is live trace only and is never
  // written with the transcript.
  if (decision.tool !== "text_response") {
    const viewPayload = buildViewEnvironment({
      tools: [decision.tool],
      metadata: [
        ["collections", collection_names],
        ["records", envRecords.length],
      ],
      records: envRecords,
    });
    if (viewPayload) {
      send({
        type: "view_environment",
        id: query_id,
        user_id,
        conversation_id,
        query_id,
        payload: viewPayload,
      });
      // Counts only — the preview itself stays out of the logs.
      plog("VIEW_ENVIRONMENT_EMITTED", {
        query_id,
        tool: decision.tool,
        rows: viewPayload.environment_preview.length,
        columns: viewPayload.environment_preview[0]
          ? Object.keys(viewPayload.environment_preview[0]).length
          : 0,
      });
    }
  }

  // ── Build LLM system message from retrieved records ───────────────────
  // For retrieve_structured, the data has already been sent to the frontend
  // as a typed result message — tell the LLM NOT to emit a display_payload
  // block to avoid rendering the table twice.
  //
  // A web_search turn has no knowledge-base records at all, so the "no
  // documents found" notice is suppressed and the pages are passed as the
  // only context section.
  const systemMessage =
    decision.tool === "web_search"
      ? buildSystemMessage([], uiLocale, agentPersona, {
          emptyNotice: "",
          extraContext: buildWebSearchContext(webResults, { query, error: webSearchError }),
        })
      : buildSystemMessage(envRecords, uiLocale, agentPersona) +
        (decision.tool === "retrieve_structured"
          ? "\n\n**IMPORTANT: The records above have already been rendered as a structured display component in the UI. Do NOT include a display_payload or chart_payload code block in your response. Write a concise text-only summary.**"
          : "");

  // ── Pre-flight: fail fast if no API key is configured ────────────────
  if (!complexEp.apiKey && complexEp.provider !== "local" && complexEp.provider !== "ollama") {
    send({
      type: "error",
      id: query_id,
      user_id,
      conversation_id,
      query_id,
      payload: {
        text: wsMsg.chat.missingApiKey.replace("{provider}", complexEp.provider),
        error: "missing_api_key",
      },
    });
    return { completed: false };
  }

  return {
    completed: true,
    envRecords,
    webResults,
    webSearchError,
    toolMessage,
    systemMessage,
  };
}

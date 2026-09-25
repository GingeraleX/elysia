import type { AgentDecision } from "../../agents/agent-service";
import type { EnvRecord } from "../../../domain/brain/environment-context";
import { recordTitle } from "../../../domain/brain/environment-context";
import {
  buildSystemMessageParts,
  type AgentPersona,
  type SystemMessageOptions,
} from "../../../domain/brain/system-message";
import {
  buildWebSearchContext,
  type WebSearchResult,
} from "../../../infrastructure/web-search/searxng-service";
import type { ModelEndpoint } from "../../../domain/inference/model-registry";
import type { ToolName } from "../../../domain/graph/tool-registry";
import { reportsCorpusEmptiness } from "../../../domain/web/web-escalation";
import type { AppliedAggregation, AppliedStrategy } from "@enviria/contracts";
import { buildViewEnvironment } from "../view-environment";
import { plog } from "../../../shared/pipeline-logger";
import type { Locale, Messages } from "../../../domain/locales/types";
import type { ChatTurnService } from "../chat-turn-port";
import type { FrameSender } from "./frame-sender";
import { aggregateTool } from "./tools/aggregate";
import { queryTool } from "./tools/query";
import { recallTool } from "./tools/recall";
import { retrieveStructuredTool } from "./tools/retrieve-structured";
import { textResponseTool } from "./tools/text-response";
import { visualizeTool } from "./tools/visualize";
import { webSearchTool } from "./tools/web-search";
import { silkodeTool } from "./tools/silkode";
import type { ErpAccess } from "../../erp/erp-access";
import type { QueryEmbedder, ToolContext, ToolDispatch, ToolOutcome } from "./tools/tool-contract";
import type { ToolRunResult } from "./tool-run";
import type { TraceRecorder, TraceRetrieval, TraceStepKind } from "../../../domain/trace";

/**
 * What a retrieval brought back, as the trace records it.
 *
 * A web turn's sources are the pages it read; a knowledge-base turn's are the
 * records it retrieved. The titles are the ones the document cards show, so
 * the trace and the chat name a document the same way.
 */
export function traceRetrieval(
  envRecords: EnvRecord[],
  webResults: WebSearchResult[],
): TraceRetrieval {
  if (webResults.length > 0) {
    return {
      count: webResults.length,
      sources: webResults.map((result) => ({ title: result.title, id: result.url })),
    };
  }
  return {
    count: envRecords.length,
    sources: envRecords.map((record) => ({
      title: recordTitle(record),
      id: typeof record._uuid === "string" ? record._uuid : undefined,
    })),
  };
}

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
  erp?: ErpAccess;
  proposeErpWrite?: ToolContext["proposeErpWrite"];
  service: ChatTurnService;
  decision: AgentDecision;
  emit: FrameSender;
  sendThinking: (text: string, tool: string) => void;
  userId: string;
  conversationId: string;
  queryId: string;
  query: string;
  /** Query with the previous question folded in, for follow-ups. */
  searchQuery: string;
  /**
   * The inputs the rule that decided this hop gave the tool.
   *
   * Absent when the router decided the hop: a turn with no rule has no rule
   * inputs, and a tool must not be told otherwise.
   */
  ruleInputs?: Record<string, unknown>;
  /** True when this hop is one branch of a parallel fan-out merged with another source. */
  fanout?: boolean;
  collectionNames: string[];
  locale: Locale;
  messages: Messages;
  /**
   * Whether this turn can search the web.
   *
   * It decides what the corpus's emptiness is worth: a question about the
   * outside world that finds nothing in the documents is answered from the
   * web instead, and the "no documents found" notice would contradict the
   * answer the turn is about to give.
   */
  webSearch?: boolean;
  agentPersona: AgentPersona;
  complexEndpoint: ModelEndpoint;
  /**
   * The cheap model — the one that routes, titles and summarises.
   *
   * The query tool asks it for the shape of the search, so a turn's search is
   * decided by the same model that decided which tool to run.
   */
  baseEndpoint: ModelEndpoint;
  /**
   * The turn's settings: the tenant's saved ones, with this turn's effective
   * processing mode applied.
   *
   * The tool stage reads the mode from here, so a tool honours the mode the
   * turn runs in — the tenant's saved preference may name the other stack.
   */
  settings: Record<string, unknown>;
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
  /** Where the retrieval step is recorded. */
  recorder?: TraceRecorder;
  /** The turn's cancellation signal, handed to the tool and through it to its calls. */
  signal?: AbortSignal;
}

export type ToolStageResult = ToolRunResult;

/**
 * How long a tool's own words about its failure may be.
 *
 * The message travels to the router, to the answer and into the trace, and a
 * stack trace or a driver's whole report is noise in all three. It is clipped
 * where the failure is made, so every reader of it gets the same short truth.
 */
export const TOOL_ERROR_MAX_CHARS = 500;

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
  recall: recallTool,
  query: queryTool,
  aggregate: aggregateTool,
  visualize: visualizeTool,
  retrieve_structured: retrieveStructuredTool,
  web_search: webSearchTool,
  silkode: silkodeTool,
};

/**
 * One tool call: run the tool, say what it produced.
 *
 * Emits the tool's own line in the reasoning panel and the view-environment
 * trace, then returns the records, the pages and the prompt the tool
 * contributed. The hop out of the tool is the traversal's to emit — it knows
 * where the walk goes next — so this stage never draws an edge.
 * A deployment without an API key stops here, as a value rather than a throw.
 */
export async function runToolStage(input: ToolStageInput): Promise<ToolStageResult> {
  const {
    service: weaviateService,
    decision,
    emit: send,
    sendThinking,
    userId: user_id,
    conversationId: conversation_id,
    queryId: query_id,
    query,
    searchQuery,
    ruleInputs,
    fanout,
    collectionNames: collection_names,
    locale: uiLocale,
    messages: wsMsg,
    webSearch,
    agentPersona,
    complexEndpoint: complexEp,
    baseEndpoint: baseEp,
    settings,
    embedQuery,
    toolDispatch,
    recorder,
    signal,
  } = input;

  // ── Step 1: Tool execution — one handler per tool ──────────────────────
  // Mirrors: Tool.status sent before each tool runs; the tool → answer hop
  // is emitted once the outcome text is known, before the answer streams.
  const toolStartedAt = Date.now();
  const tool = decision.tool;
  const handler = (toolDispatch ?? builtinToolDispatch)[tool];
  let outcome: ToolOutcome;
  try {
    outcome = await handler({
      erp: input.erp,
      proposeErpWrite: input.proposeErpWrite,
      service: weaviateService,
      decision,
      emit: send,
      userId: user_id,
      conversationId: conversation_id,
      queryId: query_id,
      query,
      searchQuery: ruleSearchQuery(ruleInputs, searchQuery),
      collectionNames: collection_names,
      locale: uiLocale,
      messages: wsMsg,
      settings,
      baseEndpoint: baseEp,
      embedQuery,
      recorder,
      ...(signal ? { signal } : {}),
      ...(ruleInputs ? { ruleInputs } : {}),
      ...(fanout ? { fanout } : {}),
    });
  } catch (error) {
    // A tool that throws has failed — it has not ended the turn. The error
    // travels back as a value the walk can put in front of the router, so the
    // turn may take another road instead of dying where it stood.
    const message = describeToolError(error);
    plog("TOOL_FAILED", { tool, error: message }, "warn");
    return { completed: false, failure: { tool, error: message, recovered: false } };
  }
  const {
    envRecords,
    webResults,
    webSearchError,
    webQuery,
    toolMessage,
    filter,
    shape,
    aggregation,
    strategy,
    extraContext,
    deterministicAnswer,
  } = outcome;

  // ── The turn's retrieval step ─────────────────────────────────────────
  // What the tool found and where it came from. Recorded before the answer
  // streams, so the trace reads in the order the turn happened.
  //
  // The filter the tool applied rides along: a reader who sees what came back
  // asks what was asked for, and the two belong to the same step. So does the
  // shape of the search — the collections, the mode and the order — because
  // that is the rest of the same question. So does the aggregation: a turn that
  // aggregated did not retrieve, and its step says so. So does the strategy:
  // a turn that chose what kind of thing to read says so, so a reader can tell
  // "the answer came from a conversation" from "the answer came from a
  // document".
  const stepKind = traceStepKind(decision.tool, { aggregation, strategy });
  recorder?.recordStep({
    kind: stepKind,
    tool: decision.tool,
    // A turn that aggregated retrieved no documents, so there is nothing to
    // record as retrieved: the numbers it computed are on the step instead.
    ...(stepKind === "retrieve" ? { retrieved: traceRetrieval(envRecords, webResults) } : {}),
    duration_ms: Date.now() - toolStartedAt,
    ...(webSearchError ? { note: webSearchError } : {}),
    ...(filter ? { filter } : {}),
    ...(shape ? { shape } : {}),
    ...(aggregation ? { aggregation } : {}),
    ...(strategy ? { strategy } : {}),
  });

  // The tool's own line in the reasoning panel. The hop out of the tool is
  // the traversal's to emit — it knows where the walk goes next — so the tool
  // only says what it found.
  if (decision.tool !== "text_response") {
    sendThinking(toolMessage, decision.tool);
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
  // retrieve_structured already sent its records as a typed result frame, so
  // it gets a directive (see displayDirective) that keeps the answer to a
  // single rendering. A tool that wrote its own answer (deterministicAnswer)
  // never reaches the model at all, so it needs no directive.
  //
  // A web_search turn has no knowledge-base records at all, so the "no
  // documents found" notice is suppressed and the pages are passed as the
  // only context section. An aggregate turn is the same: it computed
  // statistics, not documents, and the numbers are its context.
  const systemParts = buildSystemMessageParts(envRecords, uiLocale, agentPersona, {
    ...contextOptions(decision.tool, {
      query,
      webResults,
      webSearchError,
      webQuery,
      extraContext,
      locale: uiLocale,
      messages: wsMsg,
      webAvailable: webSearch === true,
    }),
    extra: displayDirective(decision.tool),
  });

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
    systemParts,
    ...(deterministicAnswer !== undefined ? { deterministicAnswer } : {}),
  };
}

/**
 * What a tool said when it failed.
 *
 * The message and nothing else: a stack trace is noise to a reader and a risk
 * in a persisted turn. A failure that says nothing says so, rather than
 * pretending it said something.
 */
function describeToolError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const trimmed = message.trim();
  return trimmed ? trimmed.slice(0, TOOL_ERROR_MAX_CHARS) : "unknown error";
}

/**
 * The question this hop searches for.
 *
 * A rule may say what its hop is looking for: `searchQuery` in the rule's
 * inputs replaces the turn's question for that hop and no other. It is the
 * one input the runtime knows the meaning of; the rest of the bag is handed
 * to the tool as it stands, for a tool that knows what to do with it.
 */
function ruleSearchQuery(inputs: Record<string, unknown> | undefined, fallback: string): string {
  const override = inputs?.searchQuery;
  return typeof override === "string" && override.trim() ? override : fallback;
}

/**
 * The kind of step a tool's work is recorded as.
 *
 * A turn that aggregated did not retrieve: the numbers came from the database,
 * computed over every record that matched. So the step says "aggregate", and a
 * reader can tell the two apart without reading the tool's name.
 *
 * A tool that chose a strategy chose it for the turn: a structured retrieval
 * that ran the aggregate strategy aggregated, whatever the tool is called. And
 * an outcome that carries an aggregation aggregated, however it was produced.
 *
 * Every other tool retrieved, so every other tool's step is a retrieval.
 */
function traceStepKind(
  tool: ToolName,
  outcome: { aggregation?: AppliedAggregation; strategy?: AppliedStrategy },
): TraceStepKind {
  if (tool === "aggregate") return "aggregate";
  if (outcome.strategy?.strategy === "aggregate") return "aggregate";
  if (outcome.aggregation !== undefined) return "aggregate";
  return "retrieve";
}

/**
 * The context sections a turn's prompt is built from.
 *
 * Three tools have no records to show: the web-search tool read pages, the
 * aggregate tool computed statistics, and the recall tool read the conversation.
 * For them the "no documents found" notice is suppressed — it would be a lie,
 * and the advice to import documents would be advice nobody asked for — and what
 * the tool found is passed as the extra context instead.
 *
 * Every other tool answers from the records it retrieved, so it gets neither.
 */
function contextOptions(
  tool: ToolName,
  input: {
    query: string;
    webResults: WebSearchResult[];
    webSearchError: string;
    /** The query the engine was handed, when the tool ran a web search. */
    webQuery?: string | undefined;
    extraContext?: string | undefined;
    locale: Locale;
    messages: Messages;
    /** Whether this turn can search the web. */
    webAvailable: boolean;
  },
): SystemMessageOptions {
  if (tool === "web_search") {
    return {
      emptyNotice: "",
      extraContext: buildWebSearchContext(input.webResults, {
        // The pages came back for the query the engine was handed, which is
        // the rewritten one rather than the question.
        query: input.webQuery ?? input.query,
        error: input.webSearchError,
        locale: input.locale,
        messages: input.messages,
      }),
    };
  }
  if (tool === "aggregate" || tool === "recall" || tool === "silkode") {
    return {
      emptyNotice: "",
      ...(input.extraContext === undefined ? {} : { extraContext: input.extraContext }),
    };
  }
  if (
    !reportsCorpusEmptiness({
      question: input.query,
      tool,
      webAvailable: input.webAvailable,
    })
  ) {
    // The corpus found nothing about a question the documents were never
    // going to answer, and the turn is looking on the web instead. The
    // "no documents found" notice would contradict the answer the pages are
    // about to produce, so it is not said.
    return { emptyNotice: "" };
  }
  return {};
}

/**
 * The directive that keeps a tool's records rendered once, not twice.
 *
 * retrieve_structured sends its records as a typed result frame, so the table
 * the reader sees is already made. The product instruction still tells the
 * model to emit a display_payload for flat rows, which would render the same
 * rows a second time — and a model asked to make the table also tends to
 * enumerate it in prose. It therefore gets a directive: the records are already
 * rendered, emit no payload, write a concise text-only summary.
 *
 * silkode needs none: it writes its own answer (a deterministic table fence)
 * and the model is never asked to answer a read — alone or merged with another
 * source, whose own rendering is joined beside it. Every other tool answers
 * from its records as usual and gets none.
 */
export function displayDirective(tool: ToolName): string {
  if (tool === "retrieve_structured") {
    return "\n\n**IMPORTANT: The records above have already been rendered as a structured display component in the UI. Do NOT include a display_payload or chart_payload code block in your response. Write a concise text-only summary.**";
  }
  return "";
}

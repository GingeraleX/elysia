/**
 * What a tool is, and what it is given.
 *
 * These are the types the six handlers share, plus the default embedder they all
 * fall back to. They live in their own module so a handler can be compiled and
 * read without the dispatch table and the stage in scope, and so the table can be
 * typed over `ToolName` without importing a handler that imports the table back.
 */

import type { AgentDecision } from "../../../agents/agent-service";
import type { ErpAccess } from "../../../erp/erp-access";
import type { ErpWriteBatch } from "../../../../domain/erp/erp-writer";
import type { PendingWriteRecord } from "../../../../infrastructure/weaviate/erp-pending-write";
import type { ToolName } from "../../../../domain/graph/tool-registry";
import type {
  AppliedAggregation,
  AppliedFilter,
  AppliedShape,
  AppliedStrategy,
} from "@enviria/contracts";
import type { ModelEndpoint } from "../../../../domain/inference/model-registry";
import { resolveEmbedModel } from "../../../../domain/inference/model-registry";
import { EmbeddingService } from "../../../embeddings/embedding-service";
import type { EnvRecord } from "../../../../domain/brain/environment-context";
import type { PropertyTypes } from "../../../../domain/retrieval/filter-model";
import type { StrategyAvailability } from "../../../../domain/retrieval/retrieval-strategy";
import type { WebSearchResult } from "../../../../infrastructure/web-search/searxng-service";
import type { Locale, Messages } from "../../../../domain/locales/types";
import type { ChatTurnService } from "../../chat-turn-port";
import type { FrameSender } from "../frame-sender";
import type { TraceRecorder } from "../../../../domain/trace";

/** Turns a search query into a vector, or `undefined` to fall back to BM25. */
export type QueryEmbedder = (
  text: string,
  settings: Record<string, unknown>,
) => Promise<number[] | undefined>;

/**
 * What one tool contributes to a turn, before the answer is written.
 *
 * A value rather than four mutable locals shared with the dispatcher: every
 * handler is a function from context to outcome, so a branch can be exercised
 * without the other five being in scope and without reading which variables
 * some earlier branch left behind.
 */

/**
 * Default embedder: the tenant-configured local model, loaded lazily by
 * EmbeddingService and cached per model name for the process lifetime.
 */
export const embedWithLocalModel: QueryEmbedder = async (text, settings) => {
  const embedModelId = resolveEmbedModel("local", settings);
  const vectors = await EmbeddingService.forModel(embedModelId).embed([text]);
  return vectors[0];
};

export interface ToolOutcome {
  envRecords: EnvRecord[];
  webResults: WebSearchResult[];
  webSearchError: string;
  /**
   * The query the web search ran with.
   *
   * The engine is given keywords rather than the question, so the query it
   * was handed is not the question the reader asked — and the answer says
   * which pages came back for it.
   */
  webQuery?: string;
  /** Outcome text shown on the tool node and used as edge reasoning. */
  toolMessage: string;
  /**
   * The filter the tool applied, when it applied one.
   *
   * Absent for a tool that searched without a filter: a reader learns that from
   * the retrieval step's own kind, not from a missing field.
   */
  filter?: AppliedFilter;
  /**
   * The shape of the search the tool ran.
   *
   * Absent for a tool that ran no search of its own: a reader learns that from
   * the retrieval step's own kind, not from a missing field.
   */
  shape?: AppliedShape;
  /**
   * The aggregation the tool computed.
   *
   * Absent for a tool that computed nothing: a reader learns that from the
   * step's own kind, not from a missing field.
   */
  aggregation?: AppliedAggregation;
  /**
   * The strategy the tool retrieved with.
   *
   * Absent for a tool that does not choose one: a reader learns that from the
   * step's own kind, not from a missing field.
   */
  strategy?: AppliedStrategy;
  /**
   * What the tool found, as the model reads it.
   *
   * A tool that has no records to show but has something else — the pages a web
   * search read, the numbers the database computed — passes it here, and it
   * becomes the turn's context. Absent for a tool whose context is its records.
   */
  extraContext?: string;
  /**
   * An answer the tool wrote itself, streamed verbatim instead of asking the
   * model.
   *
   * Present when the tool renders its result deterministically — a table fence
   * the reader sees exactly once, live and on reload — and a model asked to
   * answer would only enumerate the same rows again. Absent for a tool whose
   * answer the model writes from the records.
   */
  deterministicAnswer?: string;
}

/** Everything a handler is given: the routed decision and the turn's context. */
export interface ToolContext {
  erp?: ErpAccess;
  /**
   * Stage an ERP write for human approval, returning the pending proposal.
   *
   * Present only for an approved caller whose connection opted into writes. The
   * tool proposes through it and never executes; a human confirms the proposal
   * through the REST approval endpoint, which the model cannot reach.
   */
  proposeErpWrite?: (input: {
    connectionId: string;
    queries: ErpWriteBatch;
    summary: string;
  }) => Promise<PendingWriteRecord>;
  service: ChatTurnService;
  decision: AgentDecision;
  emit: FrameSender;
  userId: string;
  conversationId: string;
  queryId: string;
  query: string;
  /** Query with the previous question folded in, for follow-ups. */
  searchQuery: string;
  /**
   * The inputs the rule that decided this hop gave the tool.
   *
   * The bag as the rule wrote it — a rule is data, and the tool that knows
   * what to do with an input reads it here. Absent when no rule decided the
   * hop, so a tool can tell "the rule said nothing" from "the rule said
   * nothing was there".
   */
  ruleInputs?: Record<string, unknown>;
  /**
   * True when this hop is one branch of a parallel fan-out merged with another
   * source. A tool that renders its own answer still contributes it verbatim:
   * the walk joins the branches' answers in order, so each source's records
   * are shown once, labeled by their origin, with no model prose over them.
   */
  fanout?: boolean;
  collectionNames: string[];
  locale: Locale;
  messages: Messages;
  /**
   * The turn's settings: the tenant's saved ones, with this turn's effective
   * processing mode applied.
   *
   * One object, so a tool cannot read the mode from one place and the rest of
   * the settings from another. The mode a tool honours is the mode the turn
   * runs in — the tenant's saved preference may name the other stack.
   */
  settings: Record<string, unknown>;
  /**
   * The cheap model — the one that routes, titles and summarises.
   *
   * The query tool asks it for the shape of the search: a shape is a decision
   * about how to ask the database, and it does not need the expensive model.
   */
  baseEndpoint: ModelEndpoint;
  embedQuery?: QueryEmbedder;
  /**
   * Where the turn's model calls are recorded.
   *
   * A tool that calls a model — the re-ranker does — passes it on, so that call
   * lands in the raw audit like every other call the turn made.
   */
  recorder?: TraceRecorder;
  /**
   * The turn's cancellation signal.
   *
   * A tool that calls out — for the shape of a search, for a re-rank, for the
   * web — hands it on, so a stop ends that call rather than the hop after it.
   * The retrieval itself cannot be aborted: a Weaviate read and an in-process
   * embedding run to completion, and the walk stops at the next boundary.
   */
  signal?: AbortSignal;
}

/**
 * A tool as a value.
 *
 * The dispatch used to be one `if / else if` chain over six names ending in an
 * `else` that silently meant "query": a tool added to `ToolName` would have
 * compiled and then fallen into the last branch. Keying handlers by name on a
 * `Record<ToolName, ToolHandler>` makes the set exhaustive — a new tool is a
 * missing-property error until it has a handler — and keeps each branch's
 * sixty lines out of the reader's way.
 */
export type ToolHandler = (ctx: ToolContext) => Promise<ToolOutcome>;

/**
 * What a retrieval strategy is given to run.
 *
 * The strategies are the four ways a turn can retrieve, and each of them needs
 * the turn's context and the tenant's live schema: the document retrieval
 * filters and sorts with the schema, and the thread retrieval fetches a
 * conversation by a property whose type the schema says.
 */
export interface StrategyRun {
  /** The turn the strategy runs in. */
  readonly ctx: ToolContext;
  /** The tenant's current schema, by collection name. */
  readonly schema: Readonly<Record<string, PropertyTypes>>;
  /** The strategies the data supports, and the fields that say so. */
  readonly availability: StrategyAvailability;
}

/**
 * A retrieval strategy as a value.
 *
 * Each strategy retrieves in its own way, so each is a handler of its own and
 * the table that holds them is exhaustive by type: a strategy that exists but
 * has no handler does not compile.
 */
export type StrategyRunner = (run: StrategyRun) => Promise<ToolOutcome>;

/**
 * The dispatch table as a value.
 *
 * Typed as a `Record` over `ToolName` rather than a function that takes the
 * name, so the exhaustiveness is still a missing-property error: a table with
 * five of six tools does not compile, whether it is the built-in one or an
 * injected substitute. Being a value is what makes it injectable.
 */
export type ToolDispatch = Readonly<Record<ToolName, ToolHandler>>;

/** Empty outcome — every handler overrides only what it actually produces. */
export function nothing(): ToolOutcome {
  return { envRecords: [], webResults: [], webSearchError: "", toolMessage: "" };
}

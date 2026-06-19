/**
 * What a tool is, and what it is given.
 *
 * These are the types the six handlers share, plus the default embedder they all
 * fall back to. They live in their own module so a handler can be compiled and
 * read without the dispatch table and the stage in scope, and so the table can be
 * typed over `ToolName` without importing a handler that imports the table back.
 */

import type { AgentDecision } from "../../../agents/agent-service";
import type { ToolName } from "../../../../domain/graph/tool-registry";
import { resolveEmbedModel } from "../../../../domain/inference/model-registry";
import { EmbeddingService } from "../../../embeddings/embedding-service";
import type { EnvRecord } from "../../../../domain/brain/environment-context";
import type { WebSearchResult } from "../../../../infrastructure/web-search/searxng-service";
import type { Locale, Messages } from "../../../../domain/locales/types";
import type { ChatTurnService } from "../../chat-turn-port";
import type { FrameSender } from "../frame-sender";

/** Turns a search query into a vector, or `undefined` to fall back to BM25. */
export type QueryEmbedder = (
  text: string,
  settings: Record<string, unknown> | undefined,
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
  const embedModelId = resolveEmbedModel("local", settings ?? {});
  const vectors = await EmbeddingService.forModel(embedModelId).embed([text]);
  return vectors[0];
};

export interface ToolOutcome {
  envRecords: EnvRecord[];
  webResults: WebSearchResult[];
  webSearchError: string;
  /** Outcome text shown on the tool node and used as edge reasoning. */
  toolMessage: string;
}

/** Everything a handler is given: the routed decision and the turn's context. */
export interface ToolContext {
  service: ChatTurnService;
  decision: AgentDecision;
  emit: FrameSender;
  userId: string;
  conversationId: string;
  queryId: string;
  query: string;
  /** Query with the previous question folded in, for follow-ups. */
  searchQuery: string;
  collectionNames: string[];
  locale: Locale;
  messages: Messages;
  rawSettings: Record<string, unknown> | undefined;
  embedQuery?: QueryEmbedder;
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

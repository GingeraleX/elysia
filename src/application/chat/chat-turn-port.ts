import type { WeaviateService } from "../../infrastructure/weaviate/service";
import type { FeedbackReplay } from "../../domain/feedback/replay";

/**
 * What a chat turn needs from the data layer — a handful of methods, not the
 * whole service. Declaring it as a Pick keeps the signatures in one place (the
 * service) while letting a test hand in a double without impersonating a
 * forty-method class.
 */
export type ChatTurnService = Pick<
  WeaviateService,
  | "resolveTenantForUser"
  | "getTenantCollections"
  | "getTenantConfigs"
  | "getTenantConfig"
  | "getPaginatedCollectionData"
  | "searchCollection"
  | "aggregateCollection"
  | "collectionPropertyTypes"
  | "isChunkedCollection"
  | "loadTree"
  | "loadConversationMeta"
  | "feedbackForConversation"
  | "saveTree"
  | "listPendingWrites"
  | "listDecidedWrites"
>;

/**
 * A turn to run.
 *
 * The request a caller hands the turn: who is asking, what they asked, and —
 * when the turn is a re-run — the rating the re-run carries.
 */
export interface TurnRequest {
  userId: string;
  conversationId: string;
  /** The turn's own id. A re-run gets a fresh one: it is a second turn. */
  queryId: string;
  query: string;
  /** The collections the turn may look at. */
  collections: string[];
  /** The interface language, as the caller resolved it. */
  locale: string;
  /** The rating this turn re-runs another turn with. */
  replay: FeedbackReplay;
}

/**
 * What a turn produced.
 *
 * A turn that did not reach an answer is not a failed turn but an unfinished
 * one: the quota gate refused it, the walk ran out of branches, the model
 * stalled. The caller reads `completed` rather than a thrown error, because
 * those are ordinary outcomes of a turn.
 */
export interface TurnOutcome {
  /** Whether the turn reached an answer. */
  completed: boolean;
  /** The answer, when the turn produced one. */
  answer?: string;
}

/**
 * Runs a turn.
 *
 * The port the re-run drives. The socket runs a turn through the same pipeline
 * and reads the answer from the frames it streams; a caller that is not a
 * socket — the re-run route — reads it from the outcome instead.
 */
export type TurnRunner = (request: TurnRequest) => Promise<TurnOutcome>;

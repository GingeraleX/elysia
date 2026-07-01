import { runChatTurn, type ChatTurnDeps } from "../chat/chat-turn";
import type { TurnOutcome, TurnRequest, TurnRunner } from "../chat/chat-turn-port";

/**
 * The turn a re-run drives.
 *
 * The re-run is a real turn: it goes through the same pipeline the socket
 * drives, so it decides, searches, answers and is filed like any other turn.
 * There is no second pipeline to keep in step with the first — a re-run that
 * answered differently from a turn would be a replay of something else.
 */

/**
 * Everything a turn needs, minus the three things the socket owns.
 *
 * The socket layer supplies the live connection, the frame sender and the
 * parsed message; a re-run has none of them, so this runner supplies them
 * itself and hands the turn the request in their place.
 */
export type ChatTurnRunnerDeps = Omit<ChatTurnDeps, "ws" | "send" | "data">;

/**
 * A runner that runs a turn without a socket.
 *
 * The answer comes back through the outcome rather than through frames: the
 * caller of a re-run is not watching a stream, it is waiting for a result.
 */
export function chatTurnRunner(deps: ChatTurnRunnerDeps): TurnRunner {
  return async (request: TurnRequest): Promise<TurnOutcome> =>
    runChatTurn({
      ...deps,
      // No socket: there is no connection to read an address from and no
      // client to stream to. The frames the turn would have sent are dropped —
      // a re-run is answered by its return value.
      ws: null,
      send: () => {},
      data: {
        user_id: request.userId,
        conversation_id: request.conversationId,
        query_id: request.queryId,
        query: request.query,
        collection_names: request.collections,
        locale: request.locale,
      },
      // The rating the re-run carries: it reaches the prompt and the trace.
      replay: request.replay,
    });
}

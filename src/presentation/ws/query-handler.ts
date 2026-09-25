/**
 * `/ws/query` — the conversational socket.
 *
 * This module owns the transport and nothing else: JSON framing, the
 * disconnect-safe `send`, the keep-alive heartbeat, the registry of turns this
 * socket can still cancel, and cleanup on close. The turn itself (routing,
 * graph/edge protocol, tools, streaming answer, title, persistence) is delegated
 * to `services/chat-turn.ts`, so a protocol change is a service change and never
 * a socket change.
 */
import type { DecoratedApp, CreateAppDeps } from "../../app/base";
import type { ChatTurnService } from "../../application/chat/chat-turn-port";
import type { RuntimeState } from "../../infrastructure/inference/runtime/runtime-state";
import type { ClientPort } from "../routes/route-deps";
import { runChatTurn } from "../../application/chat/chat-turn";
import { TurnStopped } from "../../application/chat/turn-stop";
import { presetLookupFor } from "../../application/presets/preset-resolver";
import { resolveQueryCaller } from "../../application/chat/query-caller";
import { scopeDepsFor, type ScopeTenantPort } from "../../application/tenancy/caller-scope";

/** Inbound WebSocket message payload — parsed JSON of unknown shape. */
export type WsInbound = Record<string, unknown>;

/**
 * What the handler keeps on one connection between events.
 *
 * The turns still running live here, beside the heartbeat, and not in a
 * module-level map: a stop names a query id, and only the socket that started
 * the turn may cancel it. One client cannot reach another's work.
 */
interface SocketState {
  _hb?: ReturnType<typeof setInterval>;
  _turns?: Map<string, AbortController>;
}

/**
 * The one object that is the same across `open`, `message` and `close`.
 *
 * Elysia hands each of them a fresh wrapper, so anything stored on the wrapper
 * is gone by the next event — the heartbeat timer included, which is why it was
 * never in fact cleared. The underlying Bun socket is stable, and is where
 * per-connection state belongs.
 */
function socketState(ws: unknown): SocketState {
  return (ws as { raw: SocketState }).raw;
}

/** The turns this socket has running, created on first use. */
function turnsOf(ws: unknown): Map<string, AbortController> {
  const state = socketState(ws);
  state._turns ??= new Map();
  return state._turns;
}

// No return annotation: Elysia's `Routes`/`Metadata` generics are invariant, so a
// chained `.ws()` value is not assignable back to the un-chained `DecoratedApp`.
export function createQuerySocketRoutes(
  app: DecoratedApp,
  weaviateService: ChatTurnService & ClientPort & ScopeTenantPort,
  runtime: RuntimeState,
  deps: Pick<CreateAppDeps, "chatTurn"> = {},
) {
  // WS /ws/query — full brain-enhanced query pipeline
  // Mirrors: remote/elysia/elysia/api/routes/query.py process()
  // Message contract: { type:"query", user_id, conversation_id, query_id, query, collection_names, route?, tree_index? }
  // A second message, { type:"stop", query_id }, cancels a turn this socket
  // started. Elysia delivers messages concurrently, so it arrives while the
  // turn is still running.
  // `web_search` may still arrive from a cached client; it is ignored — the
  // tool is registered from server config, not from a UI toggle.
  return app.ws("/ws/query", {
    open(ws) {
      ws.send(JSON.stringify({ type: "connected", status: "ready" }));
      // Heartbeat every 55s — mirrors help_websocket() in remote/elysia/api/utils/websocket.py
      // Prevents browser WS timeout on long LLM calls (browser default is ~60s idle)
      const hb = setInterval(() => {
        try {
          ws.send(JSON.stringify({ type: "heartbeat" }));
        } catch {
          clearInterval(hb);
        }
      }, 55_000);
      socketState(ws)._hb = hb;
    },
    async message(ws, message) {
      const send = (msg: object) => {
        try {
          ws.send(JSON.stringify(msg));
        } catch {
          /* client disconnected */
        }
      };

      let data: WsInbound;
      try {
        data = (typeof message === "string" ? JSON.parse(message) : message) as WsInbound;
      } catch {
        send({
          type: "error",
          id: "",
          user_id: "",
          conversation_id: "",
          query_id: "",
          payload: { text: "Invalid JSON" },
        });
        return;
      }

      // A stop is not a turn: it names one already running. It is handled here
      // because the registry that can reach it lives on this socket, and
      // because runChatTurn ignores any message without a query. Aborting an
      // already-aborted controller does nothing, so a second press is a no-op.
      if (data.type === "stop") {
        const stopped = typeof data.query_id === "string" ? data.query_id : "";
        turnsOf(ws).get(stopped)?.abort(new TurnStopped());
        return;
      }

      // Delegate the whole turn to the chatTurn service. This handler keeps only
      // the socket wiring — JSON framing, the disconnect-safe `send`, heartbeat
      // and close — while the domain pipeline (routing, graph/edge protocol,
      // tools, streaming answer, title, persistence) lives in services/chatTurn.
      const scoped = await resolveQueryCaller(data, scopeDepsFor(weaviateService));
      if (!scoped.ok) {
        send({
          type: "error",
          id: data.query_id,
          user_id: data.user_id,
          conversation_id: data.conversation_id,
          query_id: data.query_id,
          payload: {
            text: "Sign in with the account that owns this conversation.",
            error: scoped.denial,
          },
        });
        return;
      }
      const queryData = { ...data };
      delete queryData.authorization;
      const turns = turnsOf(ws);
      const queryId = typeof data.query_id === "string" ? data.query_id : "";
      const turn = new AbortController();
      // A turn with no id cannot be named by a stop frame, so it is not
      // registered; deleting the empty key below is then a no-op.
      if (queryId) turns.set(queryId, turn);
      try {
        await runChatTurn({
          ws,
          send,
          data: queryData,
          caller: scoped.scope,
          weaviateService,
          presetLookup: presetLookupFor(weaviateService),
          processingMode: runtime.processingMode,
          stackMode: runtime.stackMode,
          signal: turn.signal,
          ...deps.chatTurn,
        });
      } finally {
        turns.delete(queryId);
      }
    },
    close(ws) {
      // Clear heartbeat timer to prevent memory leak
      const state = socketState(ws);
      if (state._hb) clearInterval(state._hb);
      // A disconnected client's turn used to run to completion: `send` swallows
      // writes to a dead socket, so nothing told the pipeline to stop.
      const turns = state._turns;
      if (turns) {
        for (const turn of turns.values()) turn.abort(new TurnStopped());
        turns.clear();
      }
    },
  });
}

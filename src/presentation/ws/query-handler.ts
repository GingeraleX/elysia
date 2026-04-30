/**
 * `/ws/query` — the conversational socket.
 *
 * This module owns the transport and nothing else: JSON framing, the
 * disconnect-safe `send`, the keep-alive heartbeat and cleanup on close. The
 * turn itself (routing, graph/edge protocol, tools, streaming answer, title,
 * persistence) is delegated to `services/chat-turn.ts`, so a protocol change is
 * a service change and never a socket change.
 */
import type { DecoratedApp, CreateAppDeps } from "../../app/base";
import type { ChatTurnService } from "../../application/chat/chat-turn-port";
import type { RuntimeState } from "../../infrastructure/inference/runtime/runtime-state";
import type { ClientPort } from "../routes/route-deps";
import { runChatTurn } from "../../application/chat/chat-turn";
import { presetLookupFor } from "../../application/presets/preset-resolver";

/** Inbound WebSocket message payload — parsed JSON of unknown shape. */
export type WsInbound = Record<string, unknown>;

// No return annotation: Elysia's `Routes`/`Metadata` generics are invariant, so a
// chained `.ws()` value is not assignable back to the un-chained `DecoratedApp`.
export function createQuerySocketRoutes(
  app: DecoratedApp,
  weaviateService: ChatTurnService & ClientPort,
  runtime: RuntimeState,
  deps: Pick<CreateAppDeps, "chatTurn"> = {},
) {
  // WS /ws/query — full brain-enhanced query pipeline
  // Mirrors: remote/elysia/elysia/api/routes/query.py process()
  // Message contract: { type:"query", user_id, conversation_id, query_id, query, collection_names, route?, tree_index? }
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
      (ws as { _hb?: ReturnType<typeof setInterval> })._hb = hb;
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

      // Delegate the whole turn to the chatTurn service. This handler keeps only
      // the socket wiring — JSON framing, the disconnect-safe `send`, heartbeat
      // and close — while the domain pipeline (routing, graph/edge protocol,
      // tools, streaming answer, title, persistence) lives in services/chatTurn.
      await runChatTurn({
        ws,
        send,
        data,
        weaviateService,
        presetLookup: presetLookupFor(weaviateService),
        processingMode: runtime.processingMode,
        stackMode: runtime.stackMode,
        ...deps.chatTurn,
      });
    },
    close(ws) {
      // Clear heartbeat timer to prevent memory leak
      const wsHb = (ws as { _hb?: ReturnType<typeof setInterval> })._hb;
      if (wsHb) clearInterval(wsHb);
    },
  });
}

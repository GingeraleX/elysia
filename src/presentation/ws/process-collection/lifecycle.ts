/**
 * `/ws/process_collection` — the socket, and only the socket.
 *
 * Two entry points share one message type: `type:"start"` with `files` runs the
 * whole extract → embed → store pipeline; `type:"start"` with only
 * `collection_name` re-runs the LLM analysis of an existing collection. The
 * heavy lifting lives in the ingestion engine, the collection-analysis service
 * and this package's pipeline modules, so this file owns the transport:
 * greeting on open, one dispatch call per message, nothing on close.
 */
import type { DecoratedApp } from "../../../app/base";
import type { RuntimeState } from "../../../infrastructure/inference/runtime/runtime-state";
import { handleProcessCollectionMessage, type ProcessCollectionService } from "./dispatch";

// No return annotation: Elysia's `Routes`/`Metadata` generics are invariant, so a
// chained `.ws()` value is not assignable back to the un-chained `DecoratedApp`.
export function createProcessCollectionSocketRoutes(
  app: DecoratedApp,
  weaviateService: ProcessCollectionService,
  runtime: RuntimeState,
) {
  return app.ws("/ws/process_collection", {
    open(ws) {
      ws.send(JSON.stringify({ type: "connected", status: "ready" }));
    },
    async message(ws, message) {
      await handleProcessCollectionMessage({ weaviateService, runtime }, ws, message);
    },
    close() {
      // intentionally empty
    },
  });
}

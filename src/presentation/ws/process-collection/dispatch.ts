/**
 * One inbound frame, from bytes to work.
 *
 * The order here is the contract: decode (invalid JSON answers and stops),
 * localise, gate the account, then hand the payload to the ingestion or the
 * analysis path. The gate is deliberately before either path — one document is
 * hundreds of model calls, and an unapproved account must not reach it.
 */
import type {
  ClientPort,
  CollectionAnalysisPort,
  CollectionMetadataPort,
  CollectionReadPort,
  ConfigPort,
  TenantPort,
} from "../../routes/route-deps";
import { detectLocale, getMessages } from "../../../domain/locales";
import { accounts } from "../../../infrastructure/persistence/repositories/account-repository";
import { plog, logError } from "../../../shared/pipeline-logger";
import type { RuntimeState } from "../../../infrastructure/inference/runtime/runtime-state";
import { runCollectionAnalysis } from "./analysis";
import { frameProcessingMode, ingestionFailureFrame, parseInboundMessage } from "./frames";
import { runFileIngestion } from "./ingestion";

/** What a failure says, in one line. */
function errorReason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Everything the socket needs, in the same shape the registry hands over. */
export type ProcessCollectionService = CollectionMetadataPort &
  CollectionAnalysisPort &
  CollectionReadPort &
  ConfigPort &
  TenantPort &
  ClientPort;

/** The two members of a live socket this layer uses. */
export type WsSender = { send(data: string): void };

export interface DispatchDeps {
  weaviateService: ProcessCollectionService;
  runtime: RuntimeState;
}

export async function handleProcessCollectionMessage(
  deps: DispatchDeps,
  ws: WsSender,
  message: unknown,
): Promise<void> {
  const { weaviateService, runtime } = deps;
  const send = (msg: object) => {
    try {
      ws.send(JSON.stringify(msg));
    } catch {
      /* client disconnected */
    }
  };

  const decoded = parseInboundMessage(message);
  if (!decoded.ok) {
    // For websockets, use English by default (locale can be sent in message payload)
    send({ type: "error", message: "Invalid JSON" });
    return;
  }
  const data = decoded.data;

  // Extract locale from message if provided, default to 'en'
  const wsLocale = detectLocale(data?.locale as string | undefined);
  const wsMsg = getMessages(wsLocale);

  // ── Approval gate for ingestion ────────────────────────────────────
  // Guests (unknown `user_id`) and unapproved accounts must not reach the
  // extraction pipeline: one document is hundreds of model calls.
  const ingestActor = String(data?.user_id ?? "");
  if (ingestActor) {
    const actor = await accounts.findStatusById(ingestActor);
    const actorStatus = actor ? String(actor.status || "").toUpperCase() : "";
    if (!actor || actorStatus !== "APPROVED") {
      plog("INGEST_BLOCKED", { user_id: ingestActor, status: actorStatus || "guest" }, "warn");
      send({ type: "error", message: wsMsg.chat.guestIngestionBlocked });
      return;
    }
  }

  // ── Legacy file OCR path: type === "start" with files array ──────────
  // Keep backward compatibility with the old file ingestion caller.
  if (data?.type === "start" && Array.isArray(data?.files) && data.files.length > 0) {
    const {
      collection_name: raw_collection_name,
      context = "General",
      files = [],
      user_id: ingest_user_id,
    } = data as {
      collection_name?: string;
      context?: string;
      user_id?: string;
      files?: Array<{ filename: string; content_b64: string; mime_type: string }>;
    };

    // The frame carries `mode` as unknown. Narrowing it is what makes the
    // value downstream true: the previous cast let any string through, and an
    // unknown mode fell out of every provider branch.
    const mode = frameProcessingMode(data);

    try {
      await runFileIngestion({
        send,
        runtime,
        weaviateService,
        messages: wsMsg,
        mode,
        rawCollectionName: raw_collection_name,
        context,
        files,
        userId: ingest_user_id,
      });
    } catch (error) {
      // The client waits for a "done" frame and says nothing on its own, so a
      // pipeline that fails without a frame leaves the socket quiet until the
      // client's own timeout — and the failure itself goes unsaid.
      logError("[WS process_collection] Ingestion failed:", errorReason(error));
      send(ingestionFailureFrame(errorReason(error), wsMsg));
    }
    return;
  }

  // ── Collection analysis path: type === "start" with collection_name ──
  if (data?.type !== "start") return;

  const { collection_name, user_id: analysis_user_id } = data as {
    collection_name?: string;
    user_id?: string;
  };
  if (!collection_name) {
    send({ type: "error", message: wsMsg.collections.collectionNameRequired });
    return;
  }

  await runCollectionAnalysis({
    weaviateService,
    collectionName: collection_name,
    userId: analysis_user_id,
    mode: frameProcessingMode(data),
    send,
  });
}

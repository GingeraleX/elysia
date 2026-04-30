import { mock, spyOn } from "bun:test";
import type { ChatTurnService } from "../../../src/application/chat/chat-turn-port";
import type { QuotaStore } from "../../../src/infrastructure/persistence/repositories/quota-repository";
import type { PresetLookup } from "../../../src/application/presets/preset-resolver";

/**
 * Doubles for a chat turn: the nine-method data port, the guest counter, the
 * account lookup and the model endpoint. Every branch of runChatTurn can be
 * driven through them without a database, Weaviate or a model server.
 */

export interface ServiceCalls {
  paginated: { collection_name: string }[];
  semantic: { collection_name: string }[];
  saved: unknown[][];
}

export function makeService(overrides: Partial<ChatTurnService> = {}): {
  service: ChatTurnService;
  calls: ServiceCalls;
} {
  const calls: ServiceCalls = { paginated: [], semantic: [], saved: [] };
  const service: ChatTurnService = {
    resolveTenantForUser: async () => "tenant-1",
    getTenantCollections: async () => [],
    getTenantConfigs: async () => [],
    getTenantConfig: async () => null,
    getPaginatedCollectionData: async (opts) => {
      calls.paginated.push(opts as { collection_name: string });
      return { properties: {}, items: [] };
    },
    semanticSearch: async (opts) => {
      calls.semantic.push(opts as { collection_name: string });
      return { items: [] };
    },
    loadTree: async () => [],
    loadConversationMeta: async () => ({ title: "", rebuild: [] }),
    saveTree: async (...args) => {
      calls.saved.push(args);
    },
    ...overrides,
  };
  return { service, calls };
}

/** A counter store that always reports the given usage. */
export function makeQuotaStore(used: number): QuotaStore {
  return {
    bump: async () => used,
    deleteOtherDays: async () => {},
  };
}

/** No authored presets: the canonical graph runs. */
export const noPresets: PresetLookup = { getPreset: async () => null };

/** The account lookup used by the quota gate: null means "guest". */
export const noAccount = async () => null;

/** SSE payload in the OpenAI shape chat-turn consumes. */
export function sseBody(pieces: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const piece of pieces) {
        controller.enqueue(
          encoder.encode(
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: piece }, finish_reason: null }] })}\n\n`,
          ),
        );
      }
      controller.enqueue(
        encoder.encode(
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`,
        ),
      );
      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      controller.close();
    },
  });
}

/** SSE that delivers the pieces and then stalls, never closing the stream. */
export function stallingBody(pieces: string[], signal?: AbortSignal): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const piece of pieces) {
        controller.enqueue(
          encoder.encode(
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: piece }, finish_reason: null }] })}\n\n`,
          ),
        );
      }
      // A real fetch stream rejects when its request is aborted; a fake that
      // ignores the signal would leave the reader pending forever.
      signal?.addEventListener("abort", () => {
        controller.error(new DOMException("The operation timed out.", "TimeoutError"));
      });
    },
    // pull() returns a promise that never settles: the reader waits, the idle
    // timer fires, and the stage aborts its own request.
  });
}

/**
 * Replace global fetch for the duration of a test. Returns the restore function
 * and the list of urls that were called.
 */
export function stubModel(
  pieces: string[],
  decision: { tool: string; reasoning?: string } = { tool: "query", reasoning: "" },
): { urls: string[]; bodies: string[]; restore: () => void } {
  const urls: string[] = [];
  const bodies: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    urls.push(String(input));
    const body = typeof init?.body === "string" ? init.body : "";
    bodies.push(body);
    // The router asks for a JSON answer; only the answer call streams.
    if (!body.includes('"stream":true')) {
      return Response.json({
        choices: [{ message: { content: JSON.stringify(decision) } }],
      });
    }
    return new Response(sseBody(pieces), {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  }) as typeof fetch;
  return {
    urls,
    bodies,
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

/** Collect frames and expose the order they arrived in. */
export function frameRecorder(): {
  frames: Record<string, unknown>[];
  send: (msg: object) => void;
  types: () => string[];
} {
  const frames: Record<string, unknown>[] = [];
  return {
    frames,
    send: (msg: object) => {
      frames.push(msg as Record<string, unknown>);
    },
    types: () =>
      frames.map((f) => {
        const t = String(f.type);
        return f.stream_end === true ? `${t}/end` : t;
      }),
  };
}

/** Silence the pipeline logger so branch tests stay readable. */
export function muteLogs(): () => void {
  const out = spyOn(console, "log").mockImplementation(() => {});
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  const err = spyOn(console, "error").mockImplementation(() => {});
  return () => {
    out.mockRestore();
    warn.mockRestore();
    err.mockRestore();
  };
}

export const noop = mock(() => {});

/** The payload of a frame as an object, or an empty one. */
export function payloadOf(frame: Record<string, unknown>): Record<string, unknown> {
  const p = frame.payload;
  return typeof p === "object" && p !== null ? (p as Record<string, unknown>) : {};
}

/** The answer text carried by a streamed chunk. */
export function chunkText(frame: Record<string, unknown>): string {
  const objects = payloadOf(frame).objects;
  if (!Array.isArray(objects)) return "";
  return objects
    .map((o) =>
      typeof o === "object" && o !== null ? String((o as { text?: string }).text ?? "") : "",
    )
    .join("");
}

import { mock, spyOn } from "bun:test";
import type { ChatTurnService } from "../../../src/application/chat/chat-turn-port";
import type { CollectionSearchRequest } from "../../../src/infrastructure/weaviate/collection-search";
import type { CollectionAggregateRequest } from "../../../src/infrastructure/weaviate/collection-aggregate";
import type { QuotaStore } from "../../../src/infrastructure/persistence/repositories/quota-repository";
import type { PresetLookup } from "../../../src/application/presets/preset-resolver";

/**
 * Doubles for a chat turn: the data port, the guest counter, the account lookup
 * and the model endpoint. Every branch of runChatTurn can be driven through
 * them without a database, Weaviate or a model server.
 */

export interface ServiceCalls {
  paginated: { collection_name: string }[];
  /** Every search the turn asked for, in order. */
  searched: CollectionSearchRequest[];
  /** Every aggregation the turn asked for, in order. */
  aggregated: CollectionAggregateRequest[];
  saved: unknown[][];
}

export function makeService(overrides: Partial<ChatTurnService> = {}): {
  service: ChatTurnService;
  calls: ServiceCalls;
} {
  const calls: ServiceCalls = { paginated: [], searched: [], aggregated: [], saved: [] };
  const service: ChatTurnService = {
    resolveTenantForUser: async () => "tenant-1",
    getTenantCollections: async () => [],
    getTenantConfigs: async () => [],
    getTenantConfig: async () => null,
    getPaginatedCollectionData: async (opts) => {
      calls.paginated.push(opts as { collection_name: string });
      return { properties: {}, items: [] };
    },
    searchCollection: async (request) => {
      calls.searched.push(request);
      return { items: [] };
    },
    aggregateCollection: async (request) => {
      calls.aggregated.push(request);
      return { groups: [] };
    },
    collectionPropertyTypes: async () => ({}),
    isChunkedCollection: async () => false,
    loadTree: async () => savedTree(calls),
    // The conversation as it stands: the store answers with what was filed, so
    // a second turn sees the first one and the transcript grows.
    loadConversationMeta: async () => ({ title: "", rebuild: savedTree(calls) }),
    feedbackForConversation: async () => ({}),
    saveTree: async (...args) => {
      calls.saved.push(args);
    },
    listPendingWrites: async () => [],
    listDecidedWrites: async () => [],
    ...overrides,
  };
  return { service, calls };
}

/**
 * The transcript the conversation was filed with.
 *
 * The last save is the whole transcript — the store keeps one record per
 * conversation — so a turn that runs after another one sees the turns that
 * came before it. The element type is the caller's: the harness stores what it
 * was given and does not know what a turn is.
 */
export function savedTree<T = unknown>(calls: ServiceCalls): T[] {
  const saved = calls.saved[calls.saved.length - 1];
  const tree = saved?.[4];
  return Array.isArray(tree) ? (tree as T[]) : [];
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

/**
 * The sentence the routing prompt opens with.
 *
 * Only the router's prompt carries it, so a stub can tell "the router is
 * asking" from "a tool is asking" without counting calls — and the router is
 * asked once per hop, so the difference matters.
 */
export const ROUTING_MARKER = "You are a routing agent for an AI assistant.";

/**
 * The sentence the fan-out prose writer's prompt opens with.
 *
 * Like the routing marker, it tells one call apart from another without
 * counting calls: the writer is the only one asked for a lead-in over what a
 * fan-out gathered.
 */
const FANOUT_PROSE_MARKER = "You are reading what a search gathered";

/** The prompt of a request body: the messages it carries, as one text. */
export function promptOf(body: string): string {
  try {
    const parsed = JSON.parse(body) as { messages?: { content?: string }[] };
    return (parsed.messages ?? []).map((message) => message.content ?? "").join("\n");
  } catch {
    return body;
  }
}

/** The tools a routing prompt offers, in the order the prompt lists them. */
export function routingOfferedTools(prompt: string): string[] {
  return [...prompt.matchAll(/- "([a-z_]+)":/g)].map((match) => match[1] ?? "");
}

/**
 * A model that answers the router, once per hop.
 *
 * The router is asked again after every tool, and each ask offers the tools of
 * the node the walk is at — so the caller answers with the tool to take for the
 * options it is given, and a multi-hop turn can be driven without a live model.
 *
 * Every other call — the shape of a search, the strategy, the aggregation — is
 * answered with an empty object, which those readers do not understand and
 * which they each degrade from.
 */
export function stubRouter(
  pieces: string[],
  choose: (offered: string[], hop: number) => { tool: string; reasoning?: string },
  options: { prose?: string } = {},
): {
  urls: string[];
  bodies: string[];
  /** The prompt of each routing call, in the order the calls were made. */
  routingPrompts: string[];
  /** The tools each routing call offered. */
  hops: string[][];
  restore: () => void;
} {
  const urls: string[] = [];
  const bodies: string[] = [];
  const routingPrompts: string[] = [];
  const hops: string[][] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    urls.push(String(input));
    const body = typeof init?.body === "string" ? init.body : "";
    bodies.push(body);
    if (body.includes('"stream":true')) {
      return new Response(sseBody(pieces), {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }
    const prompt = promptOf(body);
    if (!prompt.includes(ROUTING_MARKER)) {
      // The fan-out writer asks for one JSON field, like the router.
      if (options.prose !== undefined && prompt.includes(FANOUT_PROSE_MARKER)) {
        return Response.json({
          choices: [{ message: { content: JSON.stringify({ prose: options.prose }) } }],
        });
      }
      return Response.json({ choices: [{ message: { content: "{}" } }] });
    }
    const offered = routingOfferedTools(prompt);
    routingPrompts.push(prompt);
    hops.push(offered);
    const answer = choose(offered, hops.length - 1);
    return Response.json({ choices: [{ message: { content: JSON.stringify(answer) } }] });
  }) as typeof fetch;
  return {
    urls,
    bodies,
    routingPrompts,
    hops,
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

/**
 * A model that answers each turn with a different text.
 *
 * The router is answered with a tool it was offered — the answer node where it
 * is offered, so a turn ends without searching — and only the streamed answer
 * differs between the turns. That is what lets a test see two answers where a
 * re-run produced a second one.
 */
export function stubAnswers(answers: string[]): { restore: () => void; answered: () => number } {
  const original = globalThis.fetch;
  let streamed = 0;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const body = typeof init?.body === "string" ? init.body : "";
    if (body.includes('"stream":true')) {
      const piece = answers[Math.min(streamed, answers.length - 1)] ?? "";
      streamed += 1;
      return new Response(sseBody([piece]), {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }
    const prompt = promptOf(body);
    if (prompt.includes(ROUTING_MARKER)) {
      const offered = routingOfferedTools(prompt);
      const tool = offered.includes("text_response") ? "text_response" : (offered[0] ?? "");
      return Response.json({ choices: [{ message: { content: JSON.stringify({ tool }) } }] });
    }
    return Response.json({ choices: [{ message: { content: "{}" } }] });
  }) as typeof fetch;
  return {
    restore: () => {
      globalThis.fetch = original;
    },
    answered: () => streamed,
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

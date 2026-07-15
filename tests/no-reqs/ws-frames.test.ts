import { afterEach, describe, expect, it, mock } from "bun:test";
import type { CreateAppDeps } from "../../src/app/app";
import type { ChatTurnService } from "../../src/application/chat/chat-turn-port";
import { weaviateDouble } from "./support/weaviate-double";
import {
  makeQuotaStore,
  makeService,
  noAccount,
  sseBody,
  stallingBody,
  stubModel,
} from "./support/chat-turn-harness";
import { defined } from "../support/narrow";

/**
 * The socket contract, over a real socket.
 *
 * `chat-turn-protocol.test.ts` proves the pipeline emits the right frames given
 * a fake `send`. That is necessary and not sufficient: it cannot see JSON
 * framing, the `connected` greeting, the `stream_end` marker surviving
 * serialisation, or a handler that never wires `runChatTurn` at all. This file
 * boots `createApp()` on an ephemeral port, connects a real WebSocket and reads
 * the frames the client would read.
 *
 * The turn deps are injected so no PostgreSQL, Weaviate or model server is
 * involved: the quota counter, the account lookup and `fetch` are doubles.
 */

/**
 * A real account, without PostgreSQL.
 *
 * The tenancy checks below must run through the mounted routes, and those read
 * the caller's row from Prisma. Mocking the singleton (the same seam
 * routeIsolation.test.ts uses) keeps this file offline while still exercising
 * the guard, the denial table and the HTTP status the client sees.
 */
const KNOWN_ACCOUNT = {
  id: "acct-known-0001",
  role: "MEMBER",
  status: "APPROVED",
  tenantId: "tenant-known",
};

void mock.module("../../src/infrastructure/persistence/prisma", () => ({
  default: {
    user: {
      findUnique: async ({ where }: { where: { id?: string; email?: string } }) =>
        where.id === KNOWN_ACCOUNT.id ? KNOWN_ACCOUNT : null,
      findMany: async () => [KNOWN_ACCOUNT],
    },
    collectionAccess: {
      findMany: async () => [],
    },
  },
}));

const QUERY = {
  user_id: "guest-fingerprint",
  conversation_id: "conv-ws",
  query_id: "q-ws",
  query: "who are you",
  collection_names: [],
  processing_mode: "local",
  locale: "en",
};

type Frame = Record<string, unknown>;

/**
 * The real `fetch`, captured before any test replaces the global with a model
 * stub. Using the global here would send the request to the stub instead of the
 * server — which is exactly what happened the first time this was written.
 */
const httpFetch = globalThis.fetch;

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

/**
 * The turn port, plus the two lookups the tenant guard asks for.
 *
 * The turn port is nine methods; the guard wants the showcase tenant and the
 * saved trees too, so the double carries them and the widening stays here.
 */
function turnService(overrides: Partial<ChatTurnService> = {}) {
  const { service } = makeService(overrides);
  return weaviateDouble({
    ...service,
    getShowcaseTenantId: async () => "showcase-tenant",
    getSavedTrees: async () => [],
  });
}

async function boot(overrides: Partial<CreateAppDeps> = {}) {
  // Imported here, not at the top: the Prisma mock below must be registered
  // before the app module (and the repository it binds) is evaluated.
  const { createApp } = await import("../../src/app/app");
  const app = createApp({
    weaviateService: turnService(),
    chatTurn: { quotaStore: makeQuotaStore(0), accountStatus: noAccount, streamIdleTimeoutMs: 400 },
    ...overrides,
  });
  const running = app.listen(0);
  // Elysia returns itself from `listen`; the Bun server (and its port) hangs off it.
  const port = running.server?.port;
  if (!port) throw new Error("the app did not bind a port");
  cleanups.push(() => {
    void running.stop(true);
  });
  return port;
}

/** Connect, send one query, resolve with the frames the client received. */
function runTurn(port: number, payload: object = QUERY, timeoutMs = 4000): Promise<Frame[]> {
  return new Promise((resolve, reject) => {
    const frames: Frame[] = [];
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws/query`);
    const timer = setTimeout(() => {
      socket.close();
      reject(
        new Error(
          `timed out after ${frames.length} frame(s): ${frames.map((f) => String(f.type)).join(",")}`,
        ),
      );
    }, timeoutMs);

    const finish = () => {
      clearTimeout(timer);
      socket.close();
      resolve(frames);
    };

    socket.addEventListener("message", (event) => {
      const frame = JSON.parse(String(event.data)) as Frame;
      // Greeting and heartbeat are transport noise, not turn frames.
      if (frame.type === "connected" || frame.type === "heartbeat") return;
      frames.push(frame);
      // `stream_end` is the terminal marker; an `error` frame ends a refused turn.
      if (frame.stream_end === true || frame.type === "error") finish();
    });
    socket.addEventListener("open", () => {
      socket.send(JSON.stringify(payload));
    });
    socket.addEventListener("error", () => {
      clearTimeout(timer);
      reject(new Error("socket error"));
    });
  });
}

const typesOf = (frames: Frame[]) => frames.map((f) => String(f.type));
/**
 * Answer chunks carry their text in `payload.objects[].text` — the shape the
 * frontend renders — not in `payload.text`, which only status frames use.
 */
const isAnswerChunk = (frame: Frame) =>
  frame.type === "text" && (frame.payload as { type?: string })?.type === "response";
const answerFrames = (frames: Frame[]) => frames.filter(isAnswerChunk);
const objectsOf = (frame: Frame) =>
  ((frame.payload as { objects?: Array<{ text?: string }> }).objects ?? []).map((o) =>
    String(o.text ?? ""),
  );
const textOf = (frames: Frame[]) => answerFrames(frames).flatMap(objectsOf).join("");

function stallingFetch(pieces: string[]): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const body = typeof init?.body === "string" ? init.body : "";
    if (!body.includes('"stream":true')) {
      return Response.json({
        choices: [{ message: { content: JSON.stringify({ tool: "query", reasoning: "" }) } }],
      });
    }
    return new Response(stallingBody(pieces, init?.signal ?? undefined), {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  }) as typeof fetch;
}

/** A model whose decisions take `delayMs`, so a stop can land during the walk. */
function slowDecisions(pieces: string[], delayMs: number): typeof fetch {
  return (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = typeof init?.body === "string" ? init.body : "";
    if (body.includes('"stream":true')) {
      return new Response(sseBody(pieces), {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    return Response.json({
      choices: [{ message: { content: JSON.stringify({ tool: "query", reasoning: "" }) } }],
    });
  }) as typeof fetch;
}

/**
 * Run a turn and stop it from the client side, on the same socket.
 *
 * The stop goes out as soon as `trigger` matches a frame — which is the whole
 * point: Elysia delivers messages concurrently, so it reaches a turn that is
 * still running. Resolves on `completed`, the only frame that frees the
 * composer; a stop that never produces one leaves the button busy forever.
 */
function runStoppedTurn(
  port: number,
  trigger: (frame: Frame) => boolean,
  opts: { stops?: number; first?: object; timeoutMs?: number; payload?: typeof QUERY } = {},
): Promise<Frame[]> {
  const { stops = 1, first, timeoutMs = 6000, payload = QUERY } = opts;
  return new Promise((resolve, reject) => {
    const frames: Frame[] = [];
    let sent = 0;
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws/query`);
    const timer = setTimeout(() => {
      socket.close();
      reject(
        new Error(`no completed after ${frames.length} frame(s): ${typesOf(frames).join(",")}`),
      );
    }, timeoutMs);
    socket.addEventListener("message", (event) => {
      const frame = JSON.parse(String(event.data)) as Frame;
      if (frame.type === "connected" || frame.type === "heartbeat") return;
      frames.push(frame);
      if (frame.type === "completed") {
        clearTimeout(timer);
        socket.close();
        resolve(frames);
        return;
      }
      if (sent < stops && trigger(frame)) {
        sent += 1;
        socket.send(JSON.stringify({ type: "stop", query_id: payload.query_id }));
      }
    });
    socket.addEventListener("open", () => {
      if (first) socket.send(JSON.stringify(first));
      socket.send(JSON.stringify(payload));
    });
    socket.addEventListener("error", () => {
      clearTimeout(timer);
      reject(new Error("socket error"));
    });
  });
}

/**
 * A model that hangs on one kind of call, and reports when that call was aborted.
 *
 * The call is named by its prompt rather than by its order: the router is asked
 * once per hop, so "the second call" is a different call on a different turn.
 * The hang ends only on abort — a double that ignored the signal would leave the
 * turn pending, and the test would prove nothing about cancellation.
 *
 * Every other call answers with a tool, so the turn reaches the hanging one.
 */
function hangingCall(marker: string): {
  fetch: typeof fetch;
  started: Promise<void>;
  aborted: Promise<string>;
} {
  let begin: () => void = () => {};
  let cancelled: (reason: string) => void = () => {};
  const started = new Promise<void>((resolve) => {
    begin = resolve;
  });
  const aborted = new Promise<string>((resolve) => {
    cancelled = resolve;
  });
  const fetchDouble = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = typeof init?.body === "string" ? init.body : "";
    if (body.includes('"stream":true')) {
      return new Response(sseBody(["never streamed"]), {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }
    if (!body.includes(marker)) {
      return Response.json({
        choices: [{ message: { content: JSON.stringify({ tool: "query", reasoning: "" }) } }],
      });
    }
    begin();
    const signal = init?.signal;
    // A call that arrives under an already-fired signal is refused at once, as
    // fetch does. Waiting for an abort event that has already been dispatched
    // would hang the turn rather than end it — which is how a router that
    // retried a stopped question used to look like a missing cancellation.
    if (signal?.aborted) {
      cancelled(String(signal.reason));
      return Promise.reject(signal.reason);
    }
    return new Promise<Response>((_resolve, reject) => {
      signal?.addEventListener("abort", () => {
        cancelled(String(signal.reason));
        reject(signal.reason);
      });
    });
  }) as typeof fetch;
  return { fetch: fetchDouble, started, aborted };
}

/** Fail rather than hang: a cancellation that never arrives is the defect. */
async function within<T>(work: Promise<T>, what: string, ms = 3000): Promise<T> {
  let guard: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    work,
    new Promise<T>((_, reject) => {
      guard = setTimeout(() => reject(new Error(`${what} within ${ms}ms`)), ms);
    }),
  ]).finally(() => clearTimeout(guard));
}

/**
 * Run a turn whose `marker` call hangs, stop it once that call is out, and
 * return the reason the call was aborted with plus the frames the client read.
 */
async function stopDuringCall(
  marker: string,
  question: string,
): Promise<{ reason: string; frames: Frame[] }> {
  const call = hangingCall(marker);
  const original = globalThis.fetch;
  globalThis.fetch = call.fetch;
  cleanups.push(() => {
    globalThis.fetch = original;
  });
  const port = await boot({
    // A tenant with collections is a tenant whose walk asks the router and
    // whose query tool asks for the shape of a search.
    weaviateService: turnService({
      getTenantCollections: async () => [{ weaviate_collection_name: "Corpus", name: "Corpus" }],
    }),
  });

  const frames: Frame[] = [];
  let completed: () => void = () => {};
  const finished = new Promise<void>((resolve) => {
    completed = resolve;
  });
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws/query`);
  cleanups.push(() => socket.close());
  socket.addEventListener("message", (event) => {
    const frame = JSON.parse(String(event.data)) as Frame;
    if (frame.type === "connected" || frame.type === "heartbeat") return;
    frames.push(frame);
    if (frame.type === "completed") completed();
  });
  socket.addEventListener("open", () =>
    socket.send(JSON.stringify({ ...QUERY, query: question })),
  );

  await within(call.started, `the ${marker} call never went out`);
  socket.send(JSON.stringify({ type: "stop", query_id: QUERY.query_id }));
  const reason = await within(call.aborted, `the ${marker} call was never aborted`);
  await within(finished, "the turn never completed");
  return { reason, frames };
}

describe("WS transport — frame order reaches the client", () => {
  it("rejects an unauthenticated socket claiming a real account before routing", async () => {
    const model = stubModel(["must not run"]);
    cleanups.push(model.restore);
    const port = await boot();

    const frames = await runTurn(port, { ...QUERY, user_id: KNOWN_ACCOUNT.id });

    expect(typesOf(frames)).toEqual(["error"]);
    expect(frames[0]?.payload).toMatchObject({ error: "unauthenticated" });
  });

  it("does not downgrade an invalid bearer credential to guest access", async () => {
    const model = stubModel(["must not run"]);
    cleanups.push(model.restore);
    const port = await boot();

    const frames = await runTurn(port, { ...QUERY, authorization: "Bearer invalid-token" });

    expect(typesOf(frames)).toEqual(["error"]);
    expect(frames[0]?.payload).toMatchObject({ error: "unauthenticated" });
  });
  it("sends graph once, then edges, then answer chunks, then stream_end", async () => {
    const model = stubModel(["The answer"]);
    cleanups.push(model.restore);
    const port = await boot();

    const frames = await runTurn(port);
    const types = typesOf(frames);

    // Exactly one graph, before the first edge.
    expect(types.filter((t) => t === "graph")).toHaveLength(1);
    const graphAt = types.indexOf("graph");
    const edgeAt = types.indexOf("edge");
    expect(graphAt).toBeGreaterThanOrEqual(0);
    expect(edgeAt).toBeGreaterThan(graphAt);

    // Answer chunks after the last edge and before the terminal marker.
    const answers = frames
      .map((f, index) => ({ f, index }))
      .filter(
        ({ f }) => f.type === "text" && (f.payload as { type?: string })?.type === "response",
      );
    expect(answers.length).toBeGreaterThan(0);
    const lastEdge = types.lastIndexOf("edge");
    for (const { index } of answers) {
      expect(index).toBeGreaterThan(lastEdge);
      expect(index).toBeLessThan(frames.length - 1);
    }
    expect(textOf(frames)).toContain("The answer");

    // The end marker survives serialisation and is the last frame.
    expect(defined(frames[frames.length - 1]).stream_end).toBe(true);
    expect(types[types.length - 1]).toBe("text");
    expect(types).not.toContain("tree_update");
  });

  it("keeps the order when the model stalls and the turn is cut short", async () => {
    const original = globalThis.fetch;
    globalThis.fetch = stallingFetch(["partial"]);
    cleanups.push(() => {
      globalThis.fetch = original;
    });
    const port = await boot({
      chatTurn: {
        quotaStore: makeQuotaStore(0),
        accountStatus: noAccount,
        streamIdleTimeoutMs: 120,
      },
    });

    const frames = await runTurn(port);
    const types = typesOf(frames);

    expect(types.filter((t) => t === "graph")).toHaveLength(1);
    expect(types.indexOf("graph")).toBeLessThan(types.indexOf("edge"));
    // The cut-short note reaches the client, and the marker still terminates.
    expect(textOf(frames)).toMatch(/stopped responding in time|incomplete/i);
    expect(defined(frames[frames.length - 1]).stream_end).toBe(true);
    for (const frame of answerFrames(frames)) {
      expect(frame.stream_id).toBeDefined();
    }
  });

  it("answers 403 for a guest naming a real account, over the wire", async () => {
    const model = stubModel(["never reached"]);
    cleanups.push(model.restore);
    const port = await boot();

    // Same route the UI calls; the refusal must arrive as HTTP, not as a throw.
    const refused = await httpFetch(
      `http://127.0.0.1:${port}/collections/${KNOWN_ACCOUNT.id}/list`,
    );
    expect(refused.status).toBe(403);
    expect(await refused.text()).toContain("tenant_mismatch");

    const refusedTree = await httpFetch(
      `http://127.0.0.1:${port}/db/${KNOWN_ACCOUNT.id}/saved_trees`,
    );
    expect(refusedTree.status).toBe(403);

    // A guest fingerprint is not an account, so it stays inside guest scope.
    const guest = await httpFetch(`http://127.0.0.1:${port}/collections/guest-fingerprint/list`);
    expect(guest.status).toBe(200);
    const guestTree = await httpFetch(`http://127.0.0.1:${port}/db/guest-fingerprint/saved_trees`);
    expect(guestTree.status).toBe(200);
  });

  it("refuses a guest over quota with a single error frame and no graph", async () => {
    const model = stubModel(["never reached"]);
    cleanups.push(model.restore);
    const port = await boot({
      chatTurn: {
        quotaStore: makeQuotaStore(99),
        accountStatus: noAccount,
        streamIdleTimeoutMs: 400,
      },
    });

    const frames = await runTurn(port);
    const types = typesOf(frames);

    expect(types).toEqual(["error"]);
    expect((defined(frames[0]).payload as { error?: string }).error).toBe("guest_limit_reached");
    // A refused turn must not emit protocol frames.
    expect(types).not.toContain("graph");
    expect(types).not.toContain("edge");
    expect(model.urls).toEqual([]);
  });
});

/**
 * The stop button, over the same socket.
 *
 * `current` is the only flag the composer reads and `completed` is the only
 * frame that clears it, so every one of these ends by asserting that frame
 * arrived. A stop that aborts the work but never completes the turn leaves the
 * send button busy for the rest of the session.
 */
describe("WS transport — a stop reaches the running turn", () => {
  it("keeps the partial answer, notes the stop, and completes the turn", async () => {
    const original = globalThis.fetch;
    globalThis.fetch = stallingFetch(["partial"]);
    cleanups.push(() => {
      globalThis.fetch = original;
    });
    const port = await boot();

    const frames = await runStoppedTurn(port, isAnswerChunk);
    const types = typesOf(frames);
    const text = textOf(frames);

    expect(text).toContain("partial");
    expect(text).toContain("stopped before it finished");
    expect(types).not.toContain("error");
    expect(types.filter((t) => t === "completed")).toHaveLength(1);
    expect(types[types.length - 1]).toBe("completed");
    // The answer stream is closed before the turn is, as on any other turn.
    expect(types.indexOf("text")).toBeLessThan(types.lastIndexOf("completed"));
    expect(frames.some((f) => f.stream_end === true)).toBe(true);
  });

  it("ends a stop during the walk with a stopped card and no answer", async () => {
    const original = globalThis.fetch;
    globalThis.fetch = slowDecisions(["never streamed"], 250);
    cleanups.push(() => {
      globalThis.fetch = original;
    });
    const port = await boot({
      // A tenant with collections is a tenant whose walk asks the router: with
      // none, a rule answers the turn outright and there is no walk to stop.
      weaviateService: turnService({
        getTenantCollections: async () => [{ weaviate_collection_name: "Corpus", name: "Corpus" }],
      }),
    });

    // The graph goes out before the first decision, so the stop lands mid-walk.
    // The question has to be one the router is actually asked: "who are you"
    // and the keyword lists answer outright, and a walk that never waits cannot
    // be stopped in the middle.
    const frames = await runStoppedTurn(port, (f) => f.type === "graph", {
      payload: { ...QUERY, query: "Explain how the renewal grace period works" },
    });
    const types = typesOf(frames);
    const card = frames.find((f) => f.type === "stopped");

    expect(card).toBeDefined();
    expect(String((card?.payload as { text?: string }).text)).toContain(
      "stopped before it finished",
    );
    expect(textOf(frames)).toBe("");
    expect(types).not.toContain("error");
    expect(types[types.length - 1]).toBe("completed");
  });

  it("ignores a second stop while the turn is winding down", async () => {
    const original = globalThis.fetch;
    globalThis.fetch = stallingFetch(["partial"]);
    cleanups.push(() => {
      globalThis.fetch = original;
    });
    const port = await boot();

    // The first stop lands on the first chunk; the second on the note that
    // follows it, while the turn is still finishing.
    const frames = await runStoppedTurn(port, isAnswerChunk, { stops: 2 });
    const types = typesOf(frames);

    expect(types.filter((t) => t === "completed")).toHaveLength(1);
    expect(textOf(frames).match(/stopped before it finished/g)).toHaveLength(1);
  });

  it("cannot stop a turn it did not start", async () => {
    const model = stubModel(["The answer"]);
    cleanups.push(model.restore);
    const port = await boot();

    const frames = await runStoppedTurn(port, () => false, {
      first: { type: "stop", query_id: "somebody-elses-turn" },
    });

    expect(textOf(frames)).toContain("The answer");
    expect(typesOf(frames)).not.toContain("stopped");
    expect(typesOf(frames)).toContain("completed");
  });

  it("aborts the model call when the client disconnects", async () => {
    let cancelled: (reason: string) => void = () => {};
    const aborted = new Promise<string>((resolve) => {
      cancelled = resolve;
    });
    const original = globalThis.fetch;
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = typeof init?.body === "string" ? init.body : "";
      if (!body.includes('"stream":true')) {
        return Response.json({
          choices: [{ message: { content: JSON.stringify({ tool: "query", reasoning: "" }) } }],
        });
      }
      init?.signal?.addEventListener("abort", () => cancelled(String(init.signal?.reason)));
      return new Response(stallingBody(["partial"], init?.signal ?? undefined), {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }) as typeof fetch;
    cleanups.push(() => {
      globalThis.fetch = original;
    });
    const port = await boot();

    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws/query`);
    cleanups.push(() => socket.close());
    const streamed = new Promise<void>((resolve) => {
      socket.addEventListener("message", (event) => {
        if (isAnswerChunk(JSON.parse(String(event.data)) as Frame)) resolve();
      });
    });
    socket.addEventListener("open", () => socket.send(JSON.stringify(QUERY)));
    await streamed;
    socket.close();

    // A disconnected client's turn used to keep burning tokens: `send` swallows
    // writes to a dead socket, so nothing told the pipeline to stop.
    const reason = await within(aborted, "the turn was never aborted");
    expect(reason).toContain("stopped");
  });

  /**
   * The two calls a stop used to wait for.
   *
   * A boundary check ends the turn at the *next* boundary, so a stop pressed
   * during a twelve-second routing call waited twelve seconds. These pin the
   * signal reaching the call itself: the request is aborted, and the reason is
   * the stop rather than the call's own deadline.
   */
  it("aborts the router's decision call instead of waiting for it", async () => {
    const { reason, frames } = await stopDuringCall(
      "You are a routing agent for an AI assistant.",
      "Explain how the renewal grace period works",
    );

    expect(reason).toContain("stopped");
    expect(typesOf(frames)).toContain("stopped");
    expect(typesOf(frames)).not.toContain("error");
  });

  it("aborts the query tool's own model call instead of waiting for it", async () => {
    const { reason, frames } = await stopDuringCall(
      "You are a database query builder.",
      "Explain how the renewal grace period works",
    );

    expect(reason).toContain("stopped");
    expect(typesOf(frames)).toContain("stopped");
    expect(typesOf(frames)).not.toContain("error");
  });
});

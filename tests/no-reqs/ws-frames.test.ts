import { afterEach, describe, expect, it, mock } from "bun:test";
import type { CreateAppDeps } from "../../src/app/app";
import { weaviateDouble } from "./support/weaviate-double";
import {
  makeQuotaStore,
  makeService,
  noAccount,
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

async function boot(overrides: Partial<CreateAppDeps> = {}) {
  // Imported here, not at the top: the Prisma mock below must be registered
  // before the app module (and the repository it binds) is evaluated.
  const { createApp } = await import("../../src/app/app");
  const { service } = makeService();
  // The turn port is nine methods; the tenant guard also asks for the showcase
  // tenant, so the double carries it too and the cast stays at this one seam.
  const serviceDouble = {
    ...service,
    getShowcaseTenantId: async () => "showcase-tenant",
    getSavedTrees: async () => [],
  };
  const app = createApp({
    weaviateService: weaviateDouble(serviceDouble),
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
const answerFrames = (frames: Frame[]) =>
  frames.filter((f) => f.type === "text" && (f.payload as { type?: string })?.type === "response");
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

describe("WS transport — frame order reaches the client", () => {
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

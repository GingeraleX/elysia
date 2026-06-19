import { afterEach, describe, expect, it, mock } from "bun:test";
import type { CreateAppDeps } from "../../src/app/app";
import { weaviateDouble } from "./support/weaviate-double";
import { makeQuotaStore, makeService, noAccount } from "./support/chat-turn-harness";
import { defined } from "../support/narrow";

/**
 * `/ws/process_collection` over a real socket.
 *
 * The handler is about to be split into lifecycle / dispatch / collection
 * processing modules, so this file pins what a client can observe today: the
 * greeting on connect, the refusal frames of the dispatch layer (invalid JSON,
 * unknown type, missing collection name, blocked account), the locale that
 * chooses those messages, and the tenant guard that stops an unattributed
 * ingestion before it touches a model.
 *
 * Only the frames that terminate a request are exercised here — the ingestion
 * pipeline itself needs a model and a Weaviate, and its pieces are covered as
 * pure functions in process-collection-frames.test.ts.
 */

const KNOWN_ACCOUNT = {
  id: "acct-approved-0001",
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

type Frame = Record<string, unknown>;

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

async function boot(overrides: Partial<CreateAppDeps> = {}) {
  const { createApp } = await import("../../src/app/app");
  const { service } = makeService();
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
  const port = running.server?.port;
  if (!port) throw new Error("the app did not bind a port");
  cleanups.push(() => {
    void running.stop(true);
  });
  return port;
}

/**
 * Connect, send `payload` (when given), and resolve with the frames that
 * followed. The socket closes on the first terminal frame — an `error` — or
 * after `quietMs` with nothing new, which is how "this message is ignored"
 * is asserted.
 */
function talk(port: number, payload?: unknown, quietMs = 250): Promise<Frame[]> {
  return new Promise((resolve, reject) => {
    const frames: Frame[] = [];
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws/process_collection`);
    let quiet = setTimeout(() => {}, 0);

    const finish = () => {
      clearTimeout(quiet);
      clearTimeout(deadline);
      socket.close();
      resolve(frames);
    };
    const armQuiet = () => {
      if (payload === undefined) return;
      clearTimeout(quiet);
      quiet = setTimeout(finish, quietMs);
    };
    const deadline = setTimeout(() => {
      socket.close();
      reject(new Error(`timed out after ${frames.length} frame(s)`));
    }, 4000);

    socket.addEventListener("message", (event) => {
      const frame = JSON.parse(String(event.data)) as Frame;
      frames.push(frame);
      if (!payload) {
        // Greeting only: nothing else is expected until we speak.
        setTimeout(finish, quietMs);
        return;
      }
      if (frame.type === "connected") return;
      if (frame.type === "error") finish();
      else armQuiet();
    });
    socket.addEventListener("open", () => {
      if (payload !== undefined) {
        socket.send(typeof payload === "string" ? payload : JSON.stringify(payload));
        // A message the handler ignores produces no frame at all; the quiet
        // timer is what turns that silence into an assertion.
        armQuiet();
      }
    });
    socket.addEventListener("error", () => {
      clearTimeout(deadline);
      reject(new Error("socket error"));
    });
  });
}

const withoutGreeting = (frames: Frame[]) => frames.filter((f) => f.type !== "connected");

describe("WS /ws/process_collection — lifecycle", () => {
  it("greets a client as soon as the socket opens", async () => {
    const frames = await talk(await boot());
    expect(frames).toEqual([{ type: "connected", status: "ready" }]);
  });
});

describe("WS /ws/process_collection — dispatch", () => {
  it("answers invalid JSON with an error frame, in English", async () => {
    const frames = withoutGreeting(await talk(await boot(), "{not json"));
    expect(frames).toEqual([{ type: "error", message: "Invalid JSON" }]);
  });

  it("ignores a message that is not type:start", async () => {
    const frames = withoutGreeting(await talk(await boot(), { type: "ping" }));
    expect(frames).toEqual([]);
  });

  it("requires a collection name on the analysis path", async () => {
    const frames = withoutGreeting(await talk(await boot(), { type: "start" }));
    expect(frames).toHaveLength(1);
    expect(defined(frames[0]).type).toBe("error");
    expect(String(defined(frames[0]).message)).toBe("collection_name is required");
  });

  it("localises that refusal from the message payload", async () => {
    const frames = withoutGreeting(await talk(await boot(), { type: "start", locale: "it" }));
    expect(frames).toHaveLength(1);
    expect(String(defined(frames[0]).message)).toBe("collection_name è obbligatorio");
  });

  it("refuses an account that is not approved before any pipeline work", async () => {
    const frames = withoutGreeting(
      await talk(await boot(), {
        type: "start",
        user_id: "acct-unknown-0002",
        collection_name: "Whatever",
      }),
    );
    expect(frames).toHaveLength(1);
    expect(defined(frames[0]).type).toBe("error");
    // chat.guestIngestionBlocked, not a pipeline frame.
    expect(String(defined(frames[0]).message)).not.toBe("collection_name is required");
    expect(String(defined(frames[0]).message)).toMatch(/approved|approv/i);
  });

  it("lets an approved account through the gate to the analysis contract", async () => {
    const frames = withoutGreeting(
      await talk(await boot(), { type: "start", user_id: KNOWN_ACCOUNT.id }),
    );
    expect(frames).toHaveLength(1);
    expect(defined(frames[0]).type).toBe("error");
    expect(String(defined(frames[0]).message)).toBe("collection_name is required");
  });

  it("stops an unattributed ingestion when no tenant can be resolved", async () => {
    const frames = withoutGreeting(
      await talk(await boot(), {
        type: "start",
        files: [{ filename: "a.png", content_b64: "AAAA", mime_type: "image/png" }],
      }),
    );
    expect(frames).toHaveLength(1);
    expect(defined(frames[0]).type).toBe("error");
    expect(String(defined(frames[0]).message)).toMatch(/tenant/i);
  });
});

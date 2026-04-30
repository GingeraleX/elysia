import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { createBase } from "../../src/app/base";
import { createStarterCache } from "../../src/presentation/routes/util/starter-cache";
import createUtilStarterRoutes from "../../src/presentation/routes/util/starters";
import createUtilFollowUpRoutes from "../../src/presentation/routes/util/follow-ups";
import createUtilNerRoutes from "../../src/presentation/routes/util/ner";
import createUtilTitleRoutes from "../../src/presentation/routes/util/title";
import createUtilDebugRoutes from "../../src/presentation/routes/util/debug";
import { fetchStub } from "./support/fetch-stub";

/**
 * The five utility bodies.
 *
 * Four were `body as { … }` under a TypeBox schema the handler then ignored, and
 * `/util/debug` had no schema at all. These cases send the shapes a bug produces
 * and require the boundary to answer before the handler runs. No service double
 * is needed: every rejection happens before the first tenant read, and the two
 * accepted payloads that would call a model stop at the "nothing to sample"
 * guard instead.
 */

const SECRET = "util-boundary-secret-at-least-32-chars";
const BEARER = { authorization: "Bearer test-token" };

// If validation ever regresses, a handler would reach the model. Fail the call
// immediately instead of waiting on an endpoint that may not be local.
const realFetch = globalThis.fetch;
beforeAll(() => {
  globalThis.fetch = fetchStub(() =>
    Promise.reject(new Error("util-boundaries: no network in this suite")),
  );
});
afterAll(() => {
  globalThis.fetch = realFetch;
});

function app() {
  const base = createBase(SECRET);
  // A cold, zero-TTL cache per app: the production instance must not leak
  // suggestions between cases.
  createUtilStarterRoutes(base, undefined, createStarterCache(0));
  createUtilFollowUpRoutes(base);
  createUtilNerRoutes(base);
  createUtilTitleRoutes(base);
  return createUtilDebugRoutes(base);
}

const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  app().handle(
    new Request(`http://test.local${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );

describe("POST /util/starters", () => {
  it("rejects a body without a user id", async () => {
    const res = await post("/util/starters", { collection_names: "" });
    expect(res.status).toBe(422);
  });

  it("rejects a refresh flag that is not a boolean", async () => {
    const res = await post("/util/starters", { user_id: "u", refresh: "yes" });
    expect(res.status).toBe(422);
  });

  it("accepts the documented payload and declines when there is nothing to sample", async () => {
    const res = await post("/util/starters", { user_id: "u", collection_names: "" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ starters: [], error: "no_collections" });
  });
});

describe("POST /util/follow_up_suggestions", () => {
  it("rejects a body without a conversation id", async () => {
    const res = await post("/util/follow_up_suggestions", { user_id: "u" });
    expect(res.status).toBe(422);
  });

  it("rejects a locale that is not a string", async () => {
    const res = await post("/util/follow_up_suggestions", {
      user_id: "u",
      conversation_id: "c",
      locale: 7,
    });
    expect(res.status).toBe(422);
  });
});

describe("POST /util/ner", () => {
  it("rejects a body without text", async () => {
    const res = await post("/util/ner", {});
    expect(res.status).toBe(422);
  });

  it("rejects text that is not a string", async () => {
    const res = await post("/util/ner", { text: 42 });
    expect(res.status).toBe(422);
  });

  it("returns spans for the documented payload", async () => {
    const res = await post("/util/ner", { text: "Acme Corp shipped an invoice" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { entity_spans: number[][]; text: string };
    expect(body.text).toBe("Acme Corp shipped an invoice");
    expect(body.entity_spans.length).toBeGreaterThan(0);
  });
});

describe("POST /util/title", () => {
  it("rejects messages that are not a list", async () => {
    const res = await post("/util/title", { messages: "hi" });
    expect(res.status).toBe(422);
  });

  it("rejects a message without content", async () => {
    const res = await post("/util/title", { messages: [{ role: "user" }] });
    expect(res.status).toBe(422);
  });

  it("keeps the endpoint's own 400 for an empty list", async () => {
    // Presence is the handler's contract, not the schema's: the frontend sends
    // an empty list for a conversation that never got a turn.
    const res = await post("/util/title", { messages: [] });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe("messages array required");
  });
});

describe("POST /util/debug", () => {
  it("refuses a non-object body instead of reshaping it", async () => {
    const res = await post("/util/debug", ["x"], BEARER);
    expect(res.status).toBe(422);
    expect(((await res.json()) as { error: string }).error).toBe(
      "Request body must be a JSON object",
    );
  });

  it("answers without a body and reports no context", async () => {
    const res = await post("/util/debug", undefined, BEARER);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { received_context: unknown }).received_context).toBeNull();
  });

  it("echoes the context it was given", async () => {
    const res = await post("/util/debug", { context: { a: 1 } }, BEARER);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { received_context: unknown }).received_context).toEqual({
      a: 1,
    });
  });

  it("still requires a bearer token", async () => {
    const res = await post("/util/debug", {});
    expect(res.status).toBe(401);
  });
});

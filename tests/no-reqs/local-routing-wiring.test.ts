/**
 * The local extractor's routing is a module now, and this is the test that says
 * so.
 *
 * It replaces `./routing` with a distinctive route and then makes a real
 * extraction call: the request must go to the route's URL, carrying the route's
 * model. An inline copy of the branch table would ignore the mock and fetch
 * somewhere else, so this fails the moment the delegation disappears.
 *
 * `./connection` is mocked as well, because every text path probes a slot
 * before calling the model and that probe is a real HTTP request.
 */
import { describe, expect, it, mock, spyOn } from "bun:test";
import { fetchStub } from "./support/fetch-stub";

const ROUTER = "http://route.test:9999/v1/chat/completions";

const routeCalls: Array<Record<string, unknown> | undefined> = [];

void mock.module("../../src/services/ingestion/extract/routing", () => ({
  resolveStackRoute: (settings?: Record<string, unknown>) => {
    routeCalls.push(settings);
    return {
      stackMode: "from-route",
      isBigBrain: false,
      textModel: "route-text-model",
      visionModel: "route-vision-model",
      routerUrl: ROUTER,
      visionUrl: "http://route.test:9998/v1/chat/completions",
    };
  },
}));

void mock.module("../../src/services/ingestion/extract/connection", () => ({
  checkSlotHealth: async () => true,
  csvToText: (text: string) => text,
  getRouterUrl: () => "http://unused.test/v1/chat/completions",
  isRouterDown: () => false,
  localAuthHeaders: () => ({ authorization: "Bearer test" }),
  RouterConnectionError: class extends Error {},
}));

const { extractLocal } = await import("../../src/services/ingestion/extract/local");

const settings = { STACK_MODE: "conversation", LOCAL_BASE_MODEL: "tenant-model" };

describe("extractLocal routing", () => {
  it("fetches the route's model at the route's URL", async () => {
    const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
    spyOn(globalThis, "fetch").mockImplementation(
      fetchStub(async (input, init) => {
        requests.push({
          url: String(input),
          body: JSON.parse(String(init?.body)),
        });
        return new Response(JSON.stringify({ choices: [{ message: { content: "[]" } }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }),
    );

    const payload = Buffer.from("A short customer note about delivery.").toString("base64");
    await extractLocal(payload, "text/plain", "note.txt", "context", settings);

    expect(requests).toHaveLength(1);
    expect(requests[0].url).toBe(ROUTER);
    expect(requests[0].body.model).toBe("route-text-model");
    // The tenant settings reached the routing module unchanged.
    expect(routeCalls).toEqual([settings]);
  });
});

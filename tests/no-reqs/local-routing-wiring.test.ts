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
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { fetchStub } from "./support/fetch-stub";
import * as connection from "../../src/application/ingestion/extract/connection";
import * as routing from "../../src/application/ingestion/extract/routing";
import { defined } from "../support/narrow";
import { routerHealth } from "../support/local-endpoint-health";

const ROUTER = "http://route.test:9999/v1/chat/completions";

let healthSpy: ReturnType<typeof spyOn> | null = null;
let fetchSpy: ReturnType<typeof spyOn> | null = null;

const { extractLocal } = await import("../../src/application/ingestion/extract/local");

const settings = { STACK_MODE: "conversation", LOCAL_BASE_MODEL: "tenant-model" };

afterEach(() => {
  healthSpy?.mockRestore();
  fetchSpy?.mockRestore();
  healthSpy = null;
  fetchSpy = null;
});

describe("extractLocal routing", () => {
  it("fetches the route's model at the route's URL", async () => {
    healthSpy = spyOn(connection, "probeLocalEndpoint").mockResolvedValue(routerHealth());
    const routeSpy = spyOn(routing, "resolveStackRoute").mockReturnValue({
      stackMode: "from-route",
      isBigBrain: false,
      textModel: "route-text-model",
      visionModel: "route-vision-model",
      routerUrl: ROUTER,
      visionUrl: "http://route.test:9998/v1/chat/completions",
      endpoint: "http://route.test:9999/v1",
    });
    const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
    fetchSpy = spyOn(globalThis, "fetch");
    fetchSpy.mockImplementation(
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
    expect(defined(requests[0]).url).toBe(ROUTER);
    expect(defined(requests[0]).body.model).toBe("route-text-model");
    // The extractor asked the routing module, with the caller's settings.
    expect(routeSpy).toHaveBeenCalledWith(settings);
    routeSpy.mockRestore();
  });
});

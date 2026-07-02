import { afterEach, beforeEach, expect, it } from "bun:test";
import { runChatTurn } from "../../src/application/chat/chat-turn";
import {
  frameRecorder,
  makeQuotaStore,
  makeService,
  muteLogs,
  noAccount,
  noPresets,
  stubRouter,
} from "./support/chat-turn-harness";

/**
 * The two turns that were reported, run through the whole pipeline.
 *
 * "elenca i pacchetti di enviria" answered with three plans. "impaginali come 3
 * prodotti" was meant to re-present those plans as product cards; instead the
 * answer model was shown no history at all, because the gate that decides
 * whether to show it only knew English. The turn was answered as a new search
 * for "products".
 *
 * These assertions are about what reached the model, not about what the
 * classifier returns: the unit tests cover the classifier, this covers the wiring.
 */

const WS = { data: { request: { headers: new Headers() } } };
const FIRST_ANSWER = "Enviria offre tre pacchetti: Solo, Team e Large.";

let unmute: () => void = () => {};
let restore: () => void = () => {};

beforeEach(() => {
  unmute = muteLogs();
});
afterEach(() => {
  unmute();
  restore();
});

/** The messages of a request body, as the model received them. */
function messagesOf(body: string): Array<{ role: string; content: string }> {
  const parsed = JSON.parse(body) as { messages?: Array<{ role?: string; content?: string }> };
  return (parsed.messages ?? []).map((m) => ({ role: m.role ?? "", content: m.content ?? "" }));
}

/**
 * Run two turns against one conversation and return the answer prompt of each.
 *
 * The store keeps the whole transcript, so the second turn reads the first one
 * back — the same path a real second question takes.
 */
async function twoTurns(
  secondQuery: string,
): Promise<Array<Array<{ role: string; content: string }>>> {
  const { service } = makeService({
    getTenantCollections: async () => [{ weaviate_collection_name: "Docs", name: "Docs" }],
  });
  const model = stubRouter([FIRST_ANSWER], (offered) => ({
    tool: offered.includes("text_response") ? "text_response" : (offered[0] ?? "text_response"),
    reasoning: "",
  }));
  restore = model.restore;

  for (const [index, query] of ["elenca i pacchetti di enviria", secondQuery].entries()) {
    await runChatTurn({
      ws: WS,
      send: frameRecorder().send,
      data: {
        user_id: "guest-fp",
        conversation_id: "c",
        query_id: `q${index + 1}`,
        query,
        collection_names: ["Docs"],
        tree_index: 0,
        locale: "it",
      },
      weaviateService: service,
      quotaStore: makeQuotaStore(1),
      accountStatus: noAccount,
      presetLookup: noPresets,
    });
  }

  return model.bodies.filter((body) => body.includes('"stream":true')).map(messagesOf);
}

it("shows the answer model the previous turn when asked to re-present it", async () => {
  const prompts = await twoTurns("impaginali come 3 prodotti");
  expect(prompts).toHaveLength(2);

  const second = prompts[1] ?? [];
  expect(second).toContainEqual({ role: "user", content: "elenca i pacchetti di enviria" });
  expect(second.some((m) => m.role === "assistant" && m.content.includes(FIRST_ANSWER))).toBe(true);
});

it("shows the answer model the previous turn when asked what it said", async () => {
  const prompts = await twoTurns("qual era il prezzo del piano Large?");
  const second = prompts[1] ?? [];
  expect(second).toContainEqual({ role: "user", content: "elenca i pacchetti di enviria" });
});

it("withholds the previous turn from a self-contained Italian question", async () => {
  const prompts = await twoTurns("elenca i contratti del 2024");
  expect(prompts).toHaveLength(2);

  const second = prompts[1] ?? [];
  expect(second).not.toContainEqual({ role: "user", content: "elenca i pacchetti di enviria" });
  expect(second.some((m) => m.role === "assistant")).toBe(false);
});

/**
 * The same exchange against a router that wants to search.
 *
 * The defect was not only that the answer model saw no history: the turn was
 * routed to a structured retrieval, so the dataset was searched and three
 * unrelated rows came back. A router stub that always picks the retrieval tool
 * reproduces that choice — so if the second turn still searches nothing, the
 * branch was claimed before the router could hand it to the dataset.
 */
async function reportedExchange(): Promise<{
  searchesAfterFirst: number;
  searchesAfterSecond: number;
  routingCalls: number;
  secondPrompt: Array<{ role: string; content: string }>;
}> {
  const { service, calls } = makeService({
    getTenantCollections: async () => [{ weaviate_collection_name: "Docs", name: "Docs" }],
  });
  const model = stubRouter([FIRST_ANSWER], (offered) => ({
    tool: offered.includes("retrieve_structured")
      ? "retrieve_structured"
      : (offered[0] ?? "text_response"),
    reasoning: "",
  }));
  restore = model.restore;

  const searches: number[] = [];
  for (const [index, query] of [
    "elenca i pacchetti di enviria",
    "impaginali come 3 prodotti",
  ].entries()) {
    await runChatTurn({
      ws: WS,
      send: frameRecorder().send,
      data: {
        user_id: "guest-fp",
        conversation_id: "c",
        query_id: `q${index + 1}`,
        query,
        collection_names: ["Docs"],
        tree_index: 0,
        locale: "it",
      },
      weaviateService: service,
      quotaStore: makeQuotaStore(1),
      accountStatus: noAccount,
      presetLookup: noPresets,
    });
    searches.push(calls.searched.length);
  }

  const prompts = model.bodies.filter((body) => body.includes('"stream":true')).map(messagesOf);
  return {
    searchesAfterFirst: searches[0] ?? 0,
    searchesAfterSecond: searches[1] ?? 0,
    routingCalls: model.routingPrompts.length,
    secondPrompt: prompts[1] ?? [],
  };
}

it("answers the re-presentation from the conversation instead of the dataset", async () => {
  const exchange = await reportedExchange();

  // The first turn searched, as a list request should. The second added nothing.
  expect(exchange.searchesAfterFirst).toBeGreaterThan(0);
  expect(exchange.searchesAfterSecond).toBe(exchange.searchesAfterFirst);
  // And the router was never asked to choose for it.
  expect(exchange.routingCalls).toBe(1);
});

it("tells the answer model to answer only from what was said", async () => {
  const { secondPrompt } = await reportedExchange();
  const system = secondPrompt.find((m) => m.role === "system")?.content ?? "";

  expect(system).toContain("PREVIOUS TURNS");
  expect(system).toContain(FIRST_ANSWER);
  expect(system).toContain("ONLY");
  expect(system).toContain("ecommerce");
});

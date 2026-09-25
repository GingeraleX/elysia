/**
 * The reported turn, at the decision that got it wrong.
 *
 * Nothing in the routing path knows that the conversation is the source. The
 * keyword rules and the routing model both see only a question about "products",
 * so "impaginali come 3 prodotti" is routed as a new retrieval request, searches
 * the dataset, and renders three unrelated rows. The history injection fixed what
 * the answer model reads; this is the other half — which tool runs at all.
 *
 * A follow-up that leans on what was already said goes to `recall`, in every
 * shipped language, without a model call. A self-contained question does not,
 * and neither does a question asking for more on the same subject: that one
 * genuinely needs new data.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { decideIntent } from "../../src/application/agents/agent-service";
import { displayHintFor } from "../../src/application/agents/keyword-rules";
import type { Locale } from "../../src/domain/locales/types";
import { fetchStub } from "./support/fetch-stub";

const ENDPOINT = {
  url: "http://model.test/v1/chat/completions",
  apiKey: "test-key",
  model: "test-model",
  provider: "local",
};

const HISTORY = "user: elenca i pacchetti di enviria\nassistant: Solo, Team e Large.";

let asked = 0;
let restore: () => void = () => {};

/** A router that must not be called: the fast path is the whole point. */
function stubRouter(): void {
  const original = globalThis.fetch;
  asked = 0;
  globalThis.fetch = fetchStub(async () => {
    asked += 1;
    return Response.json({ choices: [{ message: { content: '{"tool":"query"}' } }] });
  });
  restore = () => {
    globalThis.fetch = original;
  };
}

afterEach(() => {
  restore();
  restore = () => {};
});

async function route(query: string, locale: Locale, hasPriorTurns = true) {
  stubRouter();
  return decideIntent(query, true, hasPriorTurns ? HISTORY : "", ENDPOINT, {
    locale,
    hasPriorTurns,
  });
}

describe("the reported turn", () => {
  it("goes to recall, not to a dataset search", async () => {
    const decision = await route("impaginali come 3 prodotti", "it");

    expect(decision.tool).toBe("recall");
    expect(asked).toBe(0);
  });

  it("keeps the display the reader asked for", async () => {
    const decision = await route("impaginali come 3 prodotti", "it");

    expect(decision.displayHint).toBe("ecommerce");
  });

  it("says why in a key the flow view can localize", async () => {
    const decision = await route("impaginali come 3 prodotti", "it");

    expect(decision.reasoningKey).toBe("conversationRecall");
    expect(decision.fallback).toBe(false);
  });

  it("does the same in English", async () => {
    const decision = await route("lay them out as 3 products", "en");

    expect(decision.tool).toBe("recall");
    expect(decision.displayHint).toBe("ecommerce");
  });
});

describe("a re-interrogation of what was said", () => {
  it("goes to recall with no display of its own", async () => {
    const decision = await route("qual era il prezzo del Team?", "it");

    expect(decision.tool).toBe("recall");
    expect(decision.displayHint).toBeUndefined();
  });

  it("goes to recall in English too", async () => {
    const decision = await route("what did you say the prices were?", "en");

    expect(decision.tool).toBe("recall");
  });
});

describe("what must not be recalled", () => {
  it("leaves a self-contained question to the usual path", async () => {
    const decision = await route("elenca i pacchetti di enviria", "it");

    expect(decision.tool).not.toBe("recall");
  });

  it("leaves a question asking for more to the usual path", async () => {
    const decision = await route("e per il Large?", "it");

    expect(decision.tool).not.toBe("recall");
  });

  it("does not recall in a conversation that has not said anything", async () => {
    const decision = await route("impaginali come 3 prodotti", "it", false);

    expect(decision.tool).not.toBe("recall");
  });

  /**
   * The router's context is not the conversation: it also carries what the walk
   * found and what went wrong. Reading "has something to recall" off it made a
   * first turn recovering from a failed tool skip the router entirely.
   */
  it("does not recall from the walk's own context on a first turn", async () => {
    stubRouter();
    const decision = await decideIntent(
      "look through the archive and tell me what it holds",
      true,
      'The "query" tool failed: the database refused the connection.',
      ENDPOINT,
      { locale: "en", hasPriorTurns: false },
    );

    expect(decision.tool).not.toBe("recall");
  });

  it("does not read Italian markers in an English conversation", async () => {
    const decision = await route("impaginali come 3 prodotti", "en");

    expect(decision.tool).not.toBe("recall");
  });
});

/**
 * The display a re-presentation asks for is read from the same nouns the
 * retrieval rules use — one vocabulary, two readers. A recall has no collections
 * of its own, so the reading must not depend on the tenant having data.
 */
describe("the display a request names", () => {
  it("reads the product display from the Italian plural", () => {
    expect(displayHintFor("impaginali come 3 prodotti")).toBe("ecommerce");
  });

  it("reads the product display from the English plural", () => {
    expect(displayHintFor("lay them out as 3 products")).toBe("ecommerce");
  });

  it("reads the table display", () => {
    expect(displayHintFor("mettili in tabella")).toBe("table");
  });

  it("names no display when the request names none", () => {
    expect(displayHintFor("riassumili")).toBeUndefined();
  });
});

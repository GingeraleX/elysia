/**
 * agentServiceReasoning.test.ts — the router returns locale keys, not English.
 *
 * Offline: every fast path in `decideIntent` returns before it ever reaches the
 * model, so identity/greeting, conversational, explicit-web, internal-business,
 * no-collections and the keyword routes are all assertable without a stack. The
 * one path that would call the LLM (unreachable-routing fallback) mocks `fetch`
 * so it stays offline and deterministic.
 *
 * This locks finding B2: the ~16 hardcoded English system-reasoning strings are
 * gone; each decision now carries a `reasoningKey` the caller localizes, and the
 * free-form `reasoning` field stays empty for system-authored decisions.
 */

import { describe, it, expect, spyOn } from "bun:test";
import { decideIntent } from "../../src/application/agents/agent-service";
import { reasoningText, type GraphReasoningKey } from "../../src/domain/graph/graph-model";
import { getMessages, type Locale } from "../../src/domain/locales";
import { fetchStub } from "./support/fetch-stub";

// Never reached on the fast paths; the fallback test mocks fetch anyway.
const EP = { url: "", apiKey: "", model: "test-model", provider: "local" };

const LOCALES: Locale[] = ["en", "it", "de", "fr", "es", "pt", "nl", "sv", "ja", "zh"];

// Every key the router can emit — mirrors the GraphReasoningKey union.
const ALL_KEYS: GraphReasoningKey[] = [
  "aggregateKeyword",
  "visualizeKeyword",
  "tableRequest",
  "ticketRetrieval",
  "productRetrieval",
  "documentRetrieval",
  "threadRetrieval",
  "messageRetrieval",
  "noCollections",
  "identityGreeting",
  "conversationalMeta",
  "explicitWeb",
  "webNotRequested",
  "internalBusinessData",
  "recoveredNonJson",
  "fallbackDocuments",
  "fallbackDefault",
];

/** A system decision must carry a key and leave the free-form field empty. */
function expectSystemReasoning(
  d: { reasoningKey?: GraphReasoningKey; reasoning: string },
  key: GraphReasoningKey,
) {
  expect(d.reasoningKey).toBe(key);
  expect(d.reasoning).toBe("");
}

describe("decideIntent — fast paths return a locale key, never hardcoded English", () => {
  it("identity/greeting → identityGreeting", async () => {
    const d = await decideIntent("who are you", true, "", EP, {});
    expect(d.tool).toBe("text_response");
    expectSystemReasoning(d, "identityGreeting");
  });

  it("conversational/meta → conversationalMeta", async () => {
    const d = await decideIntent("thanks", true, "", EP, {});
    expect(d.tool).toBe("text_response");
    expectSystemReasoning(d, "conversationalMeta");
  });

  it("explicit internet phrasing → explicitWeb", async () => {
    const d = await decideIntent("search the web for the latest news", true, "", EP, {
      webSearch: true,
    });
    expect(d.tool).toBe("web_search");
    expectSystemReasoning(d, "explicitWeb");
  });

  it("a question the corpus answers never reaches the web on the router's say-so", async () => {
    // The reported turn. The router proposed the internet for a question about
    // the tenant's own company; the gate refused the branch and the corpus took
    // the turn, so the reason the reader sees is the system's, not the model's.
    const spy = spyOn(globalThis, "fetch").mockImplementation(
      fetchStub(() =>
        Promise.resolve(
          new Response(
            JSON.stringify({ choices: [{ message: { content: '{"tool":"web_search"}' } }] }),
            { status: 200 },
          ),
        ),
      ),
    );
    try {
      const d = await decideIntent("cos'e' arcanode e di cosa si occupa?", true, "", EP, {
        webSearch: true,
      });
      expect(d.tool).toBe("query");
      expectSystemReasoning(d, "webNotRequested");
    } finally {
      spy.mockRestore();
    }
  });

  it("internal business data beats the internet → internalBusinessData", async () => {
    const d = await decideIntent("what is the pricing of our plans", true, "", EP, {
      webSearch: true,
    });
    expect(d.tool).toBe("query");
    expectSystemReasoning(d, "internalBusinessData");
  });

  it("aggregation keyword (no web) → aggregateKeyword", async () => {
    const d = await decideIntent("how many orders do we have", true, "", EP, { webSearch: false });
    expect(d.tool).toBe("aggregate");
    expectSystemReasoning(d, "aggregateKeyword");
  });

  it("visualization keyword (no web) → visualizeKeyword", async () => {
    const d = await decideIntent("plot the sales over time", true, "", EP, { webSearch: false });
    expect(d.tool).toBe("visualize");
    expectSystemReasoning(d, "visualizeKeyword");
  });

  it("table/list request (no web) → tableRequest with a table display hint", async () => {
    const d = await decideIntent("show me a table of the records", true, "", EP, {
      webSearch: false,
    });
    expect(d.tool).toBe("retrieve_structured");
    expect(d.displayHint).toBe("table");
    expectSystemReasoning(d, "tableRequest");
  });

  it("no collections selected → noCollections", async () => {
    const d = await decideIntent("tell me about the product roadmap", false, "", EP, {
      webSearch: false,
    });
    expect(d.tool).toBe("text_response");
    expectSystemReasoning(d, "noCollections");
  });

  it("a tenant with no collections never reaches the web, even when the deployment has it", async () => {
    // The web tool completes a knowledge base: it answers what the tenant's own
    // documents do not. A tenant with no collections has no documents to be
    // outside of, so offering it there sent the turn to the internet — which
    // answered questions about data the tenant does not have and left the
    // follow-up suggestions nothing to work with.
    const d = await decideIntent("tell me about the product roadmap", false, "", EP, {
      webSearch: true,
    });
    expect(d.tool).toBe("text_response");
    expectSystemReasoning(d, "noCollections");
  });

  it("explicit internet phrasing does not open the web to a tenant with no collections", async () => {
    // The phrasing is unambiguous, but an empty tenant still has nothing to
    // complete: the turn answers in prose instead of going out to the internet.
    const d = await decideIntent("search the web for the latest news", false, "", EP, {
      webSearch: true,
    });
    expect(d.tool).not.toBe("web_search");
    expectSystemReasoning(d, "noCollections");
  });

  it("an empty tenant never asks the routing model, so it cannot be sent to the web", async () => {
    // Nothing to route between: the empty-tenant rule answers in prose before
    // the model is consulted. The spy proves it — the model is not reached, so
    // it cannot pick the web even where the deployment offers it.
    const spy = spyOn(globalThis, "fetch").mockImplementation(
      fetchStub(() => Promise.reject(new Error("offline: no network in unit tests"))),
    );
    try {
      const d = await decideIntent("who won the game last night", false, "", EP, {
        webSearch: true,
      });
      expect(d.tool).toBe("text_response");
      expectSystemReasoning(d, "noCollections");
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it("unreachable routing model → fallbackDocuments key (not an English literal)", async () => {
    const spy = spyOn(globalThis, "fetch").mockImplementation(
      fetchStub(() => Promise.reject(new Error("offline: no network in unit tests"))),
    );
    try {
      const d = await decideIntent(
        "compare the quarterly revenue figures in detail",
        true,
        "",
        EP,
        { webSearch: true },
      );
      expect(d.fallback).toBe(true);
      expect(d.tool).toBe("query");
      expectSystemReasoning(d, "fallbackDocuments");
    } finally {
      spy.mockRestore();
    }
  });

  it("a stopped turn does not ask the router twice", async () => {
    // The router retries once when the model answers badly. A stop is not a bad
    // answer: the second call spends the turn's budget on a question the reader
    // withdrew, and it goes out under a signal that has already fired.
    let calls = 0;
    let begun: () => void = () => {};
    const started = new Promise<void>((resolve) => {
      begun = resolve;
    });
    const spy = spyOn(globalThis, "fetch").mockImplementation(
      fetchStub((_input, init) => {
        calls += 1;
        begun();
        return new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        });
      }),
    );
    const controller = new AbortController();
    const stop = new Error("the reader pressed stop");
    stop.name = "TurnStopped";
    try {
      const decision = decideIntent(
        "compare the quarterly revenue figures in detail",
        true,
        "",
        { ...EP, url: "http://router.test/v1/chat/completions" },
        { webSearch: true, signal: controller.signal },
      );
      await started;
      controller.abort(stop);
      await decision;
      expect(calls).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("graph.reasoning locale parity — every key resolves in all ten locales", () => {
  it("resolves to non-empty text and never leaks the raw key", () => {
    for (const locale of LOCALES) {
      for (const key of ALL_KEYS) {
        const text = reasoningText(key, locale);
        expect(text.length).toBeGreaterThan(0);
        // getMessage returns the dotted key itself when it is missing everywhere.
        expect(text).not.toBe(`graph.reasoning.${key}`);
      }
    }
  });

  it("each locale structurally defines root, answerSuffix, every tool and every reasoning key", () => {
    for (const locale of LOCALES) {
      const g = getMessages(locale).graph;
      expect(g.root.length).toBeGreaterThan(0);
      expect(g.answerSuffix.length).toBeGreaterThan(0);
      for (const tool of [
        "text_response",
        "query",
        "aggregate",
        "visualize",
        "retrieve_structured",
        "web_search",
      ] as const) {
        expect(g.tools[tool].length).toBeGreaterThan(0);
      }
      for (const key of ALL_KEYS) {
        expect(g.reasoning[key].length).toBeGreaterThan(0);
      }
    }
  });
});

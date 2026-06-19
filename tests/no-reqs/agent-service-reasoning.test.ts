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

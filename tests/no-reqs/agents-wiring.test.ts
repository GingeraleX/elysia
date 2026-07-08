/**
 * agents-wiring.test.ts — the orchestrator delegates; it does not re-implement.
 *
 * The Phase-4 split moved three concerns out of `agent-service.ts`. Behaviour
 * alone cannot prove the move: an inlined copy of `parseDecision` would answer
 * every characterisation case identically. These cases spy on the extracted
 * module NAMESPACES (the pattern the ingestion wiring suites use, chosen over
 * `mock.module` because Bun registers module doubles process-wide) and assert
 * the call actually crosses the seam.
 *
 * Companions: `agent-salvage.test.ts` pins what the pieces do,
 * `agent-service-reasoning.test.ts` pins the fast-path decisions.
 */

import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { decideIntent } from "../../src/application/agents/agent-service";
import * as agentService from "../../src/application/agents/agent-service";
import * as decisionParser from "../../src/application/agents/decision-parser";
import * as routingPrompt from "../../src/application/agents/routing-prompt";
import * as vocabulary from "../../src/application/agents/vocabulary";
import { fetchStub } from "./support/fetch-stub";

const EP = {
  url: "http://router.test/v1/chat/completions",
  apiKey: "",
  model: "test-model",
  provider: "local" as const,
};

const restores: { mockRestore(): void }[] = [];

/** Stub the routing model with an assistant message and keep the restore handle. */
function answerWith(content: string) {
  const spy = spyOn(globalThis, "fetch").mockImplementation(
    fetchStub(() =>
      Promise.resolve(
        new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 }),
      ),
    ),
  );
  restores.push(spy);
}

/** Spy that calls through, so the delegation is proven on the real return path. */
function delegating<S extends object, K extends keyof S>(module: S, key: K) {
  const spy = spyOn(module, key);
  restores.push(spy);
  return spy;
}

afterEach(() => {
  while (restores.length > 0) restores.pop()?.mockRestore();
});

describe("agent-service delegates to the extracted modules", () => {
  it("asks routing-prompt for the prompt before calling the model", async () => {
    answerWith('{"tool": "query", "reasoning": "records"}');
    const spy = delegating(routingPrompt, "buildRoutingPrompt");

    const d = await decideIntent("elaborate on the alpine glacier survey", true, "", EP, {
      webSearch: false,
    });

    expect(spy.mock.calls.length).toBe(1);
    expect(d.tool).toBe("query");
  });

  it("does not build a prompt on a fast path", async () => {
    const spy = delegating(routingPrompt, "buildRoutingPrompt");

    await decideIntent("who are you", true, "", EP, {});

    expect(spy.mock.calls.length).toBe(0);
  });

  it("routes the raw answer through decision-parser", async () => {
    answerWith('```json\n{"tool": "query", "reasoning": "records"}\n```');
    const parsed = delegating(decisionParser, "parseDecision");
    const recovered = delegating(decisionParser, "extractTool");

    const d = await decideIntent("elaborate on the alpine glacier survey", true, "", EP, {
      webSearch: false,
    });

    expect(parsed.mock.calls.length).toBe(1);
    // A parseable answer never needs the recovery path.
    expect(recovered.mock.calls.length).toBe(0);
    expect(d.tool).toBe("query");
  });

  it("falls back to extractTool when the answer is not parseable", async () => {
    answerWith("the most fitting tool here is retrieve_structured");
    const recovered = delegating(decisionParser, "extractTool");

    const d = await decideIntent("elaborate on the alpine glacier survey", true, "", EP, {
      webSearch: false,
    });

    expect(recovered.mock.calls.length).toBeGreaterThan(0);
    expect(d.reasoningKey).toBe("recoveredNonJson");
    expect(d.tool).toBe("retrieve_structured");
  });

  it("consults vocabulary for the internal-business fast path", async () => {
    const internal = delegating(vocabulary, "looksInternal");

    const d = await decideIntent("what is the pricing of our plans", true, "", EP, {
      webSearch: true,
    });

    expect(internal.mock.calls.length).toBe(1);
    expect(d.tool).toBe("query");
    expect(d.reasoningKey).toBe("internalBusinessData");
  });

  it("consults vocabulary only on the degraded branch, not on a good answer", async () => {
    answerWith('{"tool": "query", "reasoning": "records"}');
    const external = delegating(vocabulary, "looksExternal");

    // The question carries no internal wording, so the internal-business fast
    // path short-circuits before it consults the vocabulary; and a model that
    // answers keeps the degraded branch — the only other caller — out of reach.
    await decideIntent("who won the championship yesterday", true, "", EP, { webSearch: true });

    expect(external.mock.calls.length).toBe(0);
  });

  it("routes a degraded external question through vocabulary", async () => {
    answerWith("no decision in this text at all");
    const external = delegating(vocabulary, "looksExternal");
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    restores.push(warn);

    const d = await decideIntent("who won the championship yesterday", true, "", EP, {
      webSearch: true,
    });

    expect(external.mock.calls.length).toBe(1);
    expect(d.fallback).toBe(true);
    expect(d.tool).toBe("web_search");
    expect(d.reasoningKey).toBe("fallbackDocuments");
  });
});

describe("the re-exported seam is the same function, not a copy", () => {
  it("agent-service re-exports routing-prompt's builder by identity", () => {
    expect(agentService.buildRoutingPrompt).toBe(routingPrompt.buildRoutingPrompt);
  });
});

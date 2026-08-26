/**
 * The query a web search runs with.
 *
 * A search engine wants keywords, not a question. Handed the whole utterance
 * it fuzzy-matches whatever it can — "cos'e' arcanode e di cosa si occupa?"
 * came back with arcade cabinets — so the cheap model rewrites the question
 * into a short phrase and the engine is given that.
 *
 * These cases pin three things: what the model may write, what happens when it
 * cannot be reached, and what the engine is finally handed.
 */
import { describe, expect, it } from "bun:test";
import { authorSearchQuery } from "../../src/application/chat/pipeline/tools/search-query";
import { webSearchTool } from "../../src/application/chat/pipeline/tools/web-search";
import { fixedSearchQuery, readSearchQuery } from "../../src/domain/web/search-query";
import { getMessages } from "../../src/domain/locales";
import type { RawCall, TraceRecorder } from "../../src/domain/trace";
import { makeService } from "./support/chat-turn-harness";

const ENDPOINT = {
  url: "http://model.test/v1/chat/completions",
  apiKey: "test-key",
  model: "test-model",
  provider: "local",
};

const QUESTION = "cos'e' arcanode e di cosa si occupa?";

/**
 * A fetch that answers the model with one text and the engine with one page.
 *
 * The two calls are told apart by their URL: the model is asked at
 * `/v1/chat/completions`, the engine at `/search`.
 */
function stubFetch(
  answer: string,
  status = 200,
): {
  urls: string[];
  bodies: string[];
  restore: () => void;
} {
  const urls: string[] = [];
  const bodies: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    urls.push(url);
    bodies.push(typeof init?.body === "string" ? init.body : "");
    if (url.includes("/search?")) {
      return Response.json({
        results: [{ title: "Arcanode", url: "https://arcanode.io", content: "Arcanode builds." }],
      });
    }
    if (status !== 200) return new Response("refused", { status });
    return Response.json({ choices: [{ message: { content: answer } }] });
  }) as typeof fetch;
  return {
    urls,
    bodies,
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

/** A recorder that keeps the calls it was given. */
function fakeRecorder(): { recorder: TraceRecorder; calls: RawCall[] } {
  const calls: RawCall[] = [];
  return {
    calls,
    recorder: {
      recordStep: () => {},
      recordCall: (call) => calls.push(call),
      completeCall: () => {},
    },
  };
}

/** The query the engine was asked for, out of the url it was called at. */
function engineQuery(urls: string[]): string | null {
  const call = urls.find((url) => url.includes("/search?"));
  if (call === undefined) return null;
  return new URL(call).searchParams.get("q");
}

describe("the query the model wrote", () => {
  it("is the query it named", () => {
    const outcome = readSearchQuery({ query: "arcanode attività" }, QUESTION);

    expect(outcome.authored).toBe(true);
    expect(outcome.query).toBe("arcanode attività");
  });

  it("is refused when the answer names no query: words without a name are prose", () => {
    const outcome = readSearchQuery("arcanode attività", QUESTION);

    expect(outcome.authored).toBe(false);
    expect(outcome.fallback).toBe("unreadable");
    expect(outcome.query).toBe(fixedSearchQuery(QUESTION));
  });

  it("carries no question mark: an engine that is asked a question looks for one", () => {
    const outcome = readSearchQuery({ query: "arcanode attività?" }, QUESTION);

    expect(outcome.query).toBe("arcanode attività");
  });

  it("is refused when it is a sentence rather than a phrase", () => {
    const outcome = readSearchQuery(
      { query: "arcanode e di cosa si occupa e quando e stata fondata e dove opera" },
      QUESTION,
    );

    expect(outcome.authored).toBe(false);
    expect(outcome.fallback).toBe("unreadable");
    expect(outcome.query).toBe(fixedSearchQuery(QUESTION));
  });

  it("is refused when the answer holds no query at all", () => {
    const outcome = readSearchQuery({ note: "nothing here" }, QUESTION);

    expect(outcome.authored).toBe(false);
    expect(outcome.fallback).toBe("unreadable");
  });

  it("falls back to the question itself, cleaned of its question mark", () => {
    expect(fixedSearchQuery(QUESTION)).toBe("cos'e' arcanode e di cosa si occupa");
  });
});

describe("the authored query", () => {
  it("asks the model and uses what it wrote", async () => {
    const stub = stubFetch(JSON.stringify({ query: "arcanode attività" }));
    try {
      const outcome = await authorSearchQuery({ endpoint: ENDPOINT, question: QUESTION });

      expect(outcome.authored).toBe(true);
      expect(outcome.query).toBe("arcanode attività");
    } finally {
      stub.restore();
    }
  });

  it("asks the model with the question", async () => {
    const stub = stubFetch(JSON.stringify({ query: "arcanode attività" }));
    try {
      await authorSearchQuery({ endpoint: ENDPOINT, question: QUESTION });

      expect(stub.bodies.join("\n")).toContain(QUESTION);
    } finally {
      stub.restore();
    }
  });

  it("falls back to the question when the model refuses", async () => {
    const stub = stubFetch("refused", 500);
    try {
      const outcome = await authorSearchQuery({ endpoint: ENDPOINT, question: QUESTION });

      expect(outcome.authored).toBe(false);
      expect(outcome.fallback).toBe("unavailable");
      expect(outcome.query).toBe(fixedSearchQuery(QUESTION));
    } finally {
      stub.restore();
    }
  });

  it("falls back to the question when there is no model to ask", async () => {
    const stub = stubFetch(JSON.stringify({ query: "arcanode attività" }));
    try {
      const outcome = await authorSearchQuery({
        endpoint: { ...ENDPOINT, url: "" },
        question: QUESTION,
      });

      expect(outcome.authored).toBe(false);
      expect(outcome.fallback).toBe("unavailable");
      expect(stub.bodies).toEqual([]);
    } finally {
      stub.restore();
    }
  });

  it("records the call it made under its own kind", async () => {
    const stub = stubFetch(JSON.stringify({ query: "arcanode attività" }));
    const { recorder, calls } = fakeRecorder();
    try {
      await authorSearchQuery({ endpoint: ENDPOINT, question: QUESTION, recorder });

      expect(calls).toHaveLength(1);
      expect(calls[0]?.kind).toBe("search_query");
    } finally {
      stub.restore();
    }
  });
});

describe("the query the engine is handed", () => {
  /** Run the web tool with the engine and the model stubbed. */
  async function runTool(answer: string) {
    const { service } = makeService();
    const { recorder } = fakeRecorder();
    const stub = stubFetch(answer);
    const user = process.env.SEARXNG_USER;
    const password = process.env.SEARXNG_PASSWORD;
    const url = process.env.SEARXNG_URL;
    process.env.SEARXNG_USER = "engine";
    process.env.SEARXNG_PASSWORD = "engine";
    process.env.SEARXNG_URL = "http://engine.test";
    try {
      const outcome = await webSearchTool({
        service,
        decision: { tool: "web_search", reasoning: "", fallback: false },
        emit: () => {},
        userId: "u",
        conversationId: "c",
        queryId: "q",
        query: QUESTION,
        searchQuery: QUESTION,
        collectionNames: [],
        locale: "it",
        messages: getMessages("it"),
        settings: {},
        baseEndpoint: ENDPOINT,
        recorder,
      });
      return { outcome, urls: stub.urls };
    } finally {
      stub.restore();
      restore("SEARXNG_USER", user);
      restore("SEARXNG_PASSWORD", password);
      restore("SEARXNG_URL", url);
    }
  }

  function restore(name: string, value: string | undefined): void {
    if (value === undefined) {
      delete process.env[name];
      return;
    }
    process.env[name] = value;
  }

  it("is the phrase the model wrote, not the question", async () => {
    const { urls } = await runTool(JSON.stringify({ query: "arcanode attività" }));

    expect(engineQuery(urls)).toBe("arcanode attività");
  });

  it("is the question when the model cannot be reached", async () => {
    const { urls } = await runTool("refused");

    expect(engineQuery(urls)).toBe(fixedSearchQuery(QUESTION));
  });

  it("is named in the tool's own line, so the flow shows what was searched", async () => {
    const { outcome } = await runTool(JSON.stringify({ query: "arcanode attività" }));

    expect(outcome.toolMessage).toContain("arcanode attività");
    expect(outcome.webQuery).toBe("arcanode attività");
  });
});

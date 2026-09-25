/**
 * agent-salvage.test.ts — characterisation of the unparsable-answer paths.
 *
 * Pins, against the ORIGINAL module layout, the behaviour the Phase-4 split
 * will move out of `agent-service.ts`: the answer parser (code fences, prose
 * wrappers, thinking blocks, the reasoning_content read), the tool recoverer
 * (labelled/truncated JSON, loose underscored names, the bare one-word
 * answer, and the deliberate choice NOT to scan "query" loosely in prose),
 * and the attempt loop (two tries on a bad body, one on a timeout, the
 * "HTTP <status>" failure string, the not-offered answer demoted to
 * text_response).
 *
 * The happy fast paths live in `agent-service-reasoning.test.ts`; the prompt
 * derivation lives in `tool-registry-open.test.ts`. Queries below are chosen
 * to match no fast path so every case actually reaches the routing model.
 */

import { describe, it, expect, spyOn } from "bun:test";
import { decideIntent, type DecisionOptions } from "../../src/application/agents/agent-service";
import { createToolRegistry, inMemoryToolOptOuts } from "../../src/domain/graph/tool-registry";
import { fetchStub } from "./support/fetch-stub";

const EP = {
  url: "http://router.test/v1/chat/completions",
  apiKey: "",
  model: "test-model",
  provider: "local" as const,
};

/** A `fetch` double that answers with one assistant message and counts calls. */
function modelAnswer(
  content: string | undefined,
  opts: { reasoningContent?: string; status?: number } = {},
) {
  const bodies: string[] = [];
  const status = opts.status ?? 200;
  const spy = spyOn(globalThis, "fetch").mockImplementation(
    fetchStub((_input, init) => {
      bodies.push(String(init?.body ?? ""));
      const body =
        status === 200
          ? JSON.stringify({
              choices: [{ message: { content, reasoning_content: opts.reasoningContent } }],
            })
          : JSON.stringify({ error: "gateway" });
      return Promise.resolve(new Response(body, { status }));
    }),
  );
  return { bodies, restore: () => spy.mockRestore() };
}

/** Run a body with the documented fallback warning silenced. */
async function quiet<T>(body: () => Promise<T>): Promise<T> {
  const spy = spyOn(console, "warn").mockImplementation(() => {});
  try {
    return await body();
  } finally {
    spy.mockRestore();
  }
}

const NO_WEB: DecisionOptions = { webSearch: false };

/** A `fetch` double that fails the way AbortSignal.timeout does. */
function modelTimeout() {
  const bodies: string[] = [];
  const spy = spyOn(globalThis, "fetch").mockImplementation(
    fetchStub((_input, init) => {
      bodies.push(String(init?.body ?? ""));
      const err = new Error("The operation timed out");
      err.name = "TimeoutError";
      return Promise.reject(err);
    }),
  );
  return { bodies, restore: () => spy.mockRestore() };
}

describe("answer parser — fenced, wrapped and thinking-prefixed replies", () => {
  it("accepts a json fence and keeps the model's own reasoning sentence", async () => {
    const h = modelAnswer('```json\n{"tool": "web_search", "reasoning": "live info"}\n```');
    try {
      // The question is about the outside world, so the web is earned and the
      // model's own sentence survives: the fence, not the tool, is the subject.
      const d = await decideIntent(
        "the latest news about the alpine glacier survey",
        true,
        "",
        EP,
        {
          webSearch: true,
        },
      );
      expect(d.tool).toBe("web_search");
      expect(d.reasoning).toBe("live info");
      expect(d.fallback).toBe(false);
      expect(d.reasoningKey).toBeUndefined();
      expect(h.bodies.length).toBe(1);
    } finally {
      h.restore();
    }
  });

  it("refuses a web proposal for a question that did not earn it", async () => {
    const h = modelAnswer('```json\n{"tool": "web_search", "reasoning": "a public company"}\n```');
    try {
      // The model read the question as a question about a public company. The
      // gate reads it as the tenant's own business, so the corpus takes it and
      // the model's sentence — which explains a branch that was not taken —
      // is dropped.
      const d = await decideIntent("cos'e' arcanode e di cosa si occupa?", true, "", EP, {
        webSearch: true,
      });
      expect(d.tool).toBe("query");
      expect(d.reasoningKey).toBe("webNotRequested");
      expect(d.reasoning).toBe("");
      expect(d.fallback).toBe(false);
      expect(h.bodies.length).toBe(1);
    } finally {
      h.restore();
    }
  });

  it("accepts a fence with no language tag", async () => {
    const h = modelAnswer('```\n{"tool": "aggregate", "reasoning": "counting"}\n```');
    try {
      const d = await decideIntent("compute the aggregate for each region", true, "", EP, NO_WEB);
      expect(d.tool).toBe("aggregate");
      expect(d.fallback).toBe(false);
    } finally {
      h.restore();
    }
  });

  it("salvages the object from an answer wrapped in prose", async () => {
    const h = modelAnswer(
      'Sure! I would answer: {"tool": "visualize", "reasoning": "trend over periods"} — done.',
    );
    try {
      const d = await decideIntent("render the sales spread by region", true, "", EP, NO_WEB);
      expect(d.tool).toBe("visualize");
      expect(d.reasoning).toBe("trend over periods");
      expect(d.fallback).toBe(false);
    } finally {
      h.restore();
    }
  });

  it("drops a think block before parsing", async () => {
    const h = modelAnswer('\n{"tool": "query", "reasoning": "records"}\n');
    try {
      const d = await decideIntent("elaborate on the alpine glacier survey", true, "", EP, NO_WEB);
      expect(d.tool).toBe("query");
      expect(d.fallback).toBe(false);
    } finally {
      h.restore();
    }
  });

  it("reads reasoning_content when content comes back empty", async () => {
    const h = modelAnswer("", {
      reasoningContent: '{"tool": "aggregate", "reasoning": "needs a count"}',
    });
    try {
      const d = await decideIntent("compute the aggregate for each region", true, "", EP, NO_WEB);
      expect(d.tool).toBe("aggregate");
      expect(d.reasoning).toBe("needs a count");
      expect(d.fallback).toBe(false);
    } finally {
      h.restore();
    }
  });

  it("sends no response_format to a local server but does send repetition_penalty", async () => {
    const h = modelAnswer('{"tool": "query", "reasoning": "records"}');
    try {
      await decideIntent("elaborate on the alpine glacier survey", true, "", EP, NO_WEB);
      expect(h.bodies[0]?.includes("response_format")).toBe(false);
      expect(h.bodies[0]?.includes("repetition_penalty")).toBe(true);
    } finally {
      h.restore();
    }
  });

  it("sends response_format to a cloud endpoint instead", async () => {
    const h = modelAnswer('{"tool": "query", "reasoning": "records"}');
    try {
      await decideIntent(
        "elaborate on the alpine glacier survey",
        true,
        "",
        { ...EP, provider: "openai" as const },
        NO_WEB,
      );
      expect(h.bodies[0]?.includes("json_object")).toBe(true);
      expect(h.bodies[0]?.includes("repetition_penalty")).toBe(false);
    } finally {
      h.restore();
    }
  });
});

describe("tool recovery — answers that are not parseable JSON", () => {
  it("reads the tool from a truncated object instead of spending the second call", async () => {
    const h = modelAnswer('{"tool": "retrieve_structured", "reasoning": "the tenant');
    try {
      const d = await decideIntent("elaborate on the alpine glacier survey", true, "", EP, NO_WEB);
      expect(d.tool).toBe("retrieve_structured");
      expect(d.reasoningKey).toBe("recoveredNonJson");
      expect(d.reasoning).toBe("");
      expect(d.fallback).toBe(false);
      expect(h.bodies.length).toBe(1);
    } finally {
      h.restore();
    }
  });

  it("takes the first distinctive tool name mentioned in plain prose", async () => {
    const h = modelAnswer(
      "I think the best fit is retrieve_structured since you asked for typed cards.",
    );
    try {
      const d = await decideIntent("elaborate on the alpine glacier survey", true, "", EP, NO_WEB);
      expect(d.tool).toBe("retrieve_structured");
      expect(d.reasoningKey).toBe("recoveredNonJson");
    } finally {
      h.restore();
    }
  });

  it("does NOT read the ordinary English word query as a decision", async () => {
    const h = modelAnswer("I will query the documents for you right away.");
    try {
      const d = await quiet(() =>
        decideIntent("elaborate on the alpine glacier survey", true, "", EP, NO_WEB),
      );
      // Unrecoverable answer: the degraded branch is taken, not the recovered one.
      expect(d.fallback).toBe(true);
      expect(d.reasoningKey).toBe("fallbackDocuments");
      expect(d.tool).toBe("query"); // the documented default when collections exist
      expect(h.bodies.length).toBe(2); // and the second attempt is spent
    } finally {
      h.restore();
    }
  });

  it("accepts a bare one-word answer", async () => {
    const h = modelAnswer("aggregate");
    try {
      const d = await decideIntent("compute the aggregate for each region", true, "", EP, NO_WEB);
      expect(d.tool).toBe("aggregate");
      expect(d.reasoningKey).toBe("recoveredNonJson");
      expect(h.bodies.length).toBe(1);
    } finally {
      h.restore();
    }
  });
});

describe("attempt loop and degradation", () => {
  it("retries once on an HTTP error and reports the status in the failure", async () => {
    const h = modelAnswer("{}", { status: 500 });
    try {
      const warn = spyOn(console, "warn").mockImplementation(() => {});
      const d = await decideIntent("elaborate on the alpine glacier survey", true, "", EP, NO_WEB);
      warn.mockRestore();
      expect(h.bodies.length).toBe(2);
      expect(d.fallback).toBe(true);
      expect(d.tool).toBe("query");
      expect(d.reasoningKey).toBe("fallbackDocuments");
    } finally {
      h.restore();
    }
  });

  it("does NOT retry a timeout — one slow model should not delay twice", async () => {
    const h = modelTimeout();
    try {
      const d = await quiet(() =>
        decideIntent("elaborate on the alpine glacier survey", true, "", EP, NO_WEB),
      );
      expect(h.bodies.length).toBe(1);
      expect(d.fallback).toBe(true);
      expect(d.tool).toBe("query");
    } finally {
      h.restore();
    }
  });

  it("demotes a tool the registry did not offer to text_response", async () => {
    const h = modelAnswer('{"tool": "web_search", "reasoning": "thinks it is live"}');
    try {
      // webSearch:false => web_search is never registered, so the answer is unusable.
      const d = await decideIntent("elaborate on the alpine glacier survey", true, "", EP, NO_WEB);
      expect(d.tool).toBe("text_response");
      expect(d.reasoning).toBe("thinks it is live");
      expect(d.fallback).toBe(false);
    } finally {
      h.restore();
    }
  });

  it("honours a per-user opt-out: the opted-out tool is not offered even when the model names it", async () => {
    const optOuts = inMemoryToolOptOuts();
    optOuts.setEnabled("u1", "retrieve_structured", false);
    const h = modelAnswer('{"tool": "retrieve_structured", "reasoning": "typed cards"}');
    try {
      const d = await decideIntent("elaborate on the alpine glacier survey", true, "", EP, {
        webSearch: false,
        userId: "u1",
        registry: createToolRegistry({ optOuts }),
      });
      expect(d.tool).toBe("text_response");
      expect(h.bodies.length).toBe(1);
    } finally {
      h.restore();
    }
  });

  it("routes a degraded external question to the web when the tenant has collections", async () => {
    // An empty tenant never reaches the model — it answers in prose before the
    // routing call — so the degraded branch belongs to a tenant that has
    // something to retrieve and an outside question to ask about.
    const h = modelAnswer("no json here at all");
    try {
      const d = await quiet(() =>
        decideIntent("who won the championship yesterday", true, "", EP, { webSearch: true }),
      );
      expect(d.fallback).toBe(true);
      expect(d.tool).toBe("web_search");
      expect(d.reasoningKey).toBe("fallbackDocuments");
    } finally {
      h.restore();
    }
  });
});

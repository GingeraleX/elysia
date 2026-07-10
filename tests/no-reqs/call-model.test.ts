/**
 * call-model.test.ts — the one place a chat turn talks to a model endpoint.
 *
 * Three call sites used to hand-roll their own `fetch` and they drifted: one
 * sent an empty bearer token, one swallowed the status, one lost the body.
 * This module replaced them, so its contract is the contract every caller
 * now relies on:
 *
 *   - the request carries the endpoint's credentials and the body as JSON;
 *   - a refusal, a body that is not JSON and a dead socket all raise the same
 *     error type, so no caller has to know which of the three happened;
 *   - a timeout is marked as such, because a caller must not retry it;
 *   - the call is recorded when a recorder is given, and a streaming call can
 *     be completed under the same id once its response is known.
 */

import { describe, expect, it, spyOn } from "bun:test";
import { callModel, ModelCallError } from "../../src/application/llm/call-model";
import type { ModelEndpoint } from "../../src/domain/inference/model-registry";
import type { RawCall, TraceRecorder } from "../../src/domain/trace";
import { fetchStub } from "./support/fetch-stub";

const EP: ModelEndpoint = {
  url: "http://router.test/v1/chat/completions",
  apiKey: "sk-test-key",
  model: "test-model",
  provider: "local",
};

/** A recorder that keeps every call it is given. */
function recorder(): { calls: RawCall[]; steps: number; recorder: TraceRecorder } {
  const calls: RawCall[] = [];
  const box = {
    calls,
    steps: 0,
    recorder: {
      recordStep: () => {
        box.steps += 1;
      },
      recordCall: (call: RawCall) => {
        calls.push(call);
      },
      completeCall: () => {},
    } satisfies TraceRecorder,
  };
  return box;
}

/** The request the stub received. */
interface Seen {
  url: string;
  headers: Record<string, string>;
  body: string;
  signal?: AbortSignal | null;
}

function stubFetch(handle: (seen: Seen) => Response | Promise<Response>): {
  seen: Seen[];
  restore: () => void;
} {
  const seen: Seen[] = [];
  const spy = spyOn(globalThis, "fetch").mockImplementation(
    fetchStub((input, init) => {
      const headers: Record<string, string> = {};
      new Headers(init?.headers).forEach((value, key) => {
        headers[key] = value;
      });
      const record: Seen = {
        url: String(input),
        headers,
        body: String(init?.body ?? ""),
        signal: init?.signal ?? null,
      };
      seen.push(record);
      return Promise.resolve(handle(record));
    }),
  );
  return { seen, restore: () => spy.mockRestore() };
}

describe("callModel — the request it sends", () => {
  it("carries the endpoint's credentials and the body as JSON", async () => {
    const stub = stubFetch(() => Response.json({ choices: [] }));
    try {
      await callModel({
        kind: "route",
        endpoint: EP,
        body: { model: "test-model", messages: [{ role: "user", content: "hi" }] },
      });
      const sent = stub.seen[0];
      expect(sent?.url).toBe(EP.url);
      expect(sent?.headers["content-type"]).toBe("application/json");
      expect(sent?.headers["authorization"]).toBe("Bearer sk-test-key");
      expect(JSON.parse(sent?.body ?? "{}")).toEqual({
        model: "test-model",
        messages: [{ role: "user", content: "hi" }],
      });
    } finally {
      stub.restore();
    }
  });

  it("sends no Authorization header when the endpoint has no key", async () => {
    // An empty bearer token is a credential that is not there, and a provider
    // reads it differently from no header at all.
    const stub = stubFetch(() => Response.json({}));
    try {
      await callModel({
        kind: "route",
        endpoint: { ...EP, apiKey: "" },
        body: { model: "test-model" },
      });
      expect(stub.seen[0]?.headers["authorization"]).toBeUndefined();
    } finally {
      stub.restore();
    }
  });

  it("hands the caller's own signal to the request", async () => {
    // The answer stage re-arms its deadline between chunks, so it owns the
    // signal and the helper must not replace it with one of its own.
    const stub = stubFetch(() => Response.json({}));
    const controller = new AbortController();
    try {
      await callModel({
        kind: "answer",
        endpoint: EP,
        body: { model: "test-model" },
        signal: controller.signal,
      });
      expect(stub.seen[0]?.signal).toBe(controller.signal);
    } finally {
      stub.restore();
    }
  });

  it("returns the parsed body of a successful call", async () => {
    const stub = stubFetch(() => Response.json({ choices: [{ message: { content: "ok" } }] }));
    try {
      const res = await callModel({ kind: "route", endpoint: EP, body: { model: "m" } });
      expect(res.kind).toBe("json");
      expect(res.status).toBe(200);
      expect(res.json).toEqual({ choices: [{ message: { content: "ok" } }] });
    } finally {
      stub.restore();
    }
  });
});

describe("callModel — the failures it reports", () => {
  it("maps a refusal to one error carrying the status, the body and the headers", async () => {
    const stub = stubFetch(
      () => new Response("no quota", { status: 429, headers: { "retry-after": "30" } }),
    );
    try {
      const failure = await callModel({
        kind: "answer",
        endpoint: EP,
        body: { model: "m" },
      }).catch((err: unknown) => err);
      expect(failure).toBeInstanceOf(ModelCallError);
      const error = failure as ModelCallError;
      expect(error.failure).toBe("refused");
      expect(error.status).toBe(429);
      expect(error.body).toBe("no quota");
      expect(error.headers.get("retry-after")).toBe("30");
    } finally {
      stub.restore();
    }
  });

  it("maps a dead socket to one error carrying the cause", async () => {
    const cause = new TypeError("fetch failed");
    const spy = spyOn(globalThis, "fetch").mockImplementation(
      fetchStub(() => Promise.reject(cause)),
    );
    try {
      const failure = await callModel({
        kind: "answer",
        endpoint: EP,
        body: { model: "m" },
      }).catch((err: unknown) => err);
      expect(failure).toBeInstanceOf(ModelCallError);
      const error = failure as ModelCallError;
      expect(error.failure).toBe("transport");
      expect(error.status).toBeNull();
      expect(error.cause).toBe(cause);
    } finally {
      spy.mockRestore();
    }
  });

  it("marks a timeout as aborted, so a caller knows not to try again", async () => {
    const timeout = new Error("The operation timed out.");
    timeout.name = "TimeoutError";
    const spy = spyOn(globalThis, "fetch").mockImplementation(
      fetchStub(() => Promise.reject(timeout)),
    );
    try {
      const failure = await callModel({
        kind: "route",
        endpoint: EP,
        body: { model: "m" },
      }).catch((err: unknown) => err);
      expect((failure as ModelCallError).aborted).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it("maps a body that is not JSON to the same error type", async () => {
    const stub = stubFetch(() => new Response("<html>gateway</html>", { status: 200 }));
    try {
      const failure = await callModel({
        kind: "route",
        endpoint: EP,
        body: { model: "m" },
      }).catch((err: unknown) => err);
      expect(failure).toBeInstanceOf(ModelCallError);
      const error = failure as ModelCallError;
      expect(error.failure).toBe("malformed");
      expect(error.status).toBe(200);
    } finally {
      stub.restore();
    }
  });
});

describe("callModel — what it records", () => {
  it("records the call with the request it sent", async () => {
    const stub = stubFetch(() => Response.json({ ok: true }));
    const box = recorder();
    try {
      await callModel({
        kind: "title",
        endpoint: EP,
        body: { model: "test-model" },
        recorder: box.recorder,
      });
      expect(box.calls.length).toBe(1);
      const call = box.calls[0];
      expect(call?.kind).toBe("title");
      expect(call?.model).toBe("test-model");
      expect(call?.provider).toBe("local");
      expect(call?.url).toBe(EP.url);
      expect(call?.request).toEqual({ model: "test-model" });
      expect(call?.response).toEqual({ ok: true });
    } finally {
      stub.restore();
    }
  });

  it("records a refusal with the reason it failed", async () => {
    const stub = stubFetch(() => new Response("boom", { status: 500 }));
    const box = recorder();
    try {
      await callModel({
        kind: "answer",
        endpoint: EP,
        body: { model: "test-model" },
        recorder: box.recorder,
      }).catch(() => undefined);
      expect(box.calls[0]?.error).toBe("HTTP 500");
    } finally {
      stub.restore();
    }
  });

  it("completes the record of a streaming call under the same id", async () => {
    // A streaming call has no response until its stream ends, so the call is
    // written twice: the id is what ties the two halves together.
    const stub = stubFetch(
      () =>
        new Response("data: hello\n\n", {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }),
    );
    const box = recorder();
    try {
      const res = await callModel({
        kind: "answer",
        endpoint: EP,
        body: { model: "test-model" },
        stream: true,
        recorder: box.recorder,
      });
      expect(res.kind).toBe("stream");
      box.recorder.recordCall({
        ...(box.calls[0] as RawCall),
        response: "hello",
        duration_ms: 12,
      });
      expect(box.calls.length).toBe(2);
      expect(box.calls[1]?.id).toBe(box.calls[0]?.id);
      expect(box.calls[1]?.response).toBe("hello");
    } finally {
      stub.restore();
    }
  });

  it("hands a streaming call its body untouched", async () => {
    const payload = 'data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n';
    const stub = stubFetch(
      () =>
        new Response(payload, { status: 200, headers: { "content-type": "text/event-stream" } }),
    );
    try {
      const res = await callModel({
        kind: "answer",
        endpoint: EP,
        body: { model: "test-model" },
        stream: true,
      });
      expect(res.kind).toBe("stream");
      const text = await new Response(res.stream).text();
      expect(text).toBe(payload);
    } finally {
      stub.restore();
    }
  });

  it("never lets a failing recorder break the call", async () => {
    const stub = stubFetch(() => Response.json({ ok: true }));
    const broken: TraceRecorder = {
      recordStep: () => {},
      recordCall: () => {
        throw new Error("the recorder is down");
      },
      completeCall: () => {},
    };
    try {
      const res = await callModel({
        kind: "route",
        endpoint: EP,
        body: { model: "test-model" },
        recorder: broken,
      });
      expect(res.json).toEqual({ ok: true });
    } finally {
      stub.restore();
    }
  });
});

/**
 * A turn that can be cancelled still needs its own deadline.
 *
 * `signal` and `timeoutMs` used to be alternatives, which meant a caller could
 * have one or the other: the answer stage owned its signal and so had no
 * timeout, and a timed call could not be stopped. They compose instead, and
 * whichever fires first wins — with its reason, so the caller can still tell a
 * reader's stop from a deadline.
 */
describe("callModel — the signal and the deadline together", () => {
  it("composes the caller's signal with the timeout, keeping the reason", async () => {
    const stub = stubFetch(() => Response.json({}));
    const controller = new AbortController();
    controller.abort(new Error("the reader pressed stop"));
    try {
      await callModel({
        kind: "answer",
        endpoint: EP,
        body: { model: "test-model" },
        signal: controller.signal,
        timeoutMs: 5_000,
      });
      const sent = stub.seen[0]?.signal;
      expect(sent).not.toBe(controller.signal);
      expect(sent?.aborted).toBe(true);
      expect(String(sent?.reason)).toContain("the reader pressed stop");
    } finally {
      stub.restore();
    }
  });

  it("still enforces the timeout when the caller's signal never fires", async () => {
    const stub = stubFetch(
      (seen) =>
        new Promise<Response>((_, reject) => {
          seen.signal?.addEventListener("abort", () =>
            reject(new DOMException("The operation timed out.", "TimeoutError")),
          );
        }),
    );
    const controller = new AbortController();
    try {
      await callModel({
        kind: "route",
        endpoint: EP,
        body: { model: "test-model" },
        signal: controller.signal,
        timeoutMs: 20,
      });
      throw new Error("the call should have timed out");
    } catch (err) {
      expect(err).toBeInstanceOf(ModelCallError);
      expect((err as ModelCallError).aborted).toBe(true);
      expect((err as ModelCallError).failure).toBe("transport");
    } finally {
      stub.restore();
    }
  });

  it("marks a reader's stop as aborted, whatever the reason is named", async () => {
    // A stop aborts with the turn's own reason, which is named neither
    // AbortError nor TimeoutError. Reading the name alone called it a transport
    // failure, and the router retried a question the reader had withdrawn.
    const stop = new Error("the reader pressed stop");
    stop.name = "TurnStopped";
    const stub = stubFetch(
      (seen) =>
        new Promise<Response>((_, reject) => {
          seen.signal?.addEventListener("abort", () => reject(seen.signal?.reason));
        }),
    );
    const controller = new AbortController();
    try {
      const pending = callModel({
        kind: "route",
        endpoint: EP,
        body: { model: "test-model" },
        signal: controller.signal,
        timeoutMs: 5_000,
      }).catch((err: unknown) => err);
      controller.abort(stop);
      const failure = await pending;
      expect(failure).toBeInstanceOf(ModelCallError);
      expect((failure as ModelCallError).aborted).toBe(true);
    } finally {
      stub.restore();
    }
  });
});

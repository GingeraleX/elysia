/**
 * Transport rules for the local extractor.
 *
 * Every path in extractLocal performs the same sequence — POST, look at the
 * status, parse, then decide whether the failure is a connection problem, a
 * timeout, or just an answer — and each copy worded it slightly differently.
 * This file pins what each copy does, so the shared transport can be proved
 * equivalent.
 *
 * The endpoint is the tenant's own. Before the call, the extractor asks the
 * configured server how it is doing; a server that reports no slots is a
 * single-model server, not a broken stack, and the call is made anyway. A
 * multi-slot router reports its slots and those are gated on.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { fetchStub } from "./support/fetch-stub";
import * as connection from "../../src/application/ingestion/extract/connection";
import { RouterConnectionError } from "../../src/application/ingestion/extract/connection";
import { defined } from "../support/narrow";
import { routerHealth, singleModelHealth } from "../support/local-endpoint-health";

/** The configured endpoint every local call is made at. */
const ENDPOINT = "http://router.test:8090/v1/chat/completions";

let requests: Array<{ url: string; body: Record<string, unknown> }>;
let fetchSpy: ReturnType<typeof spyOn> | null = null;
let healthSpy: ReturnType<typeof spyOn> | null = null;

const { extractLocal } = await import("../../src/application/ingestion/extract/local");

const settings = {
  STACK_MODE: "conversation",
  LOCAL_MODEL_API_BASE: "http://router.test:8090/v1",
  LOCAL_BASE_MODEL: "base-x",
  LOCAL_COMPLEX_MODEL: "complex-x",
  LOCAL_OCR_MODEL: "ocr-x",
};

const base64 = (text: string): string => Buffer.from(text).toString("base64");

const completion = (content: string): Response =>
  new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

const oneRecord = (text = "Alpha record text"): Response =>
  completion(JSON.stringify([{ content: text, category: "general" }]));

/** Serves every request through `handler`, recording it. */
function serve(handler: (url: string, body: Record<string, unknown>) => Response): void {
  fetchSpy = spyOn(globalThis, "fetch");
  fetchSpy.mockImplementation(
    fetchStub(async (input, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      requests.push({ url: String(input), body });
      return handler(String(input), body);
    }),
  );
}

/** Serves a health payload to the real probe, recording the URL it asked. */
function serveHealth(payload: Record<string, unknown>): string[] {
  const asked: string[] = [];
  fetchSpy = spyOn(globalThis, "fetch");
  fetchSpy.mockImplementation(
    fetchStub(async (input) => {
      asked.push(String(input));
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }),
  );
  return asked;
}

async function rejection(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error: unknown) {
    if (error instanceof Error) return error;
    throw new Error(`rejected with a non-Error: ${String(error)}`, { cause: error });
  }
  throw new Error("expected the call to reject");
}

beforeEach(() => {
  requests = [];
  // The endpoint probe is a real HTTP request; answer it from the double.
  healthSpy = spyOn(connection, "probeLocalEndpoint").mockResolvedValue(routerHealth());
});

afterEach(() => {
  fetchSpy?.mockRestore();
  healthSpy?.mockRestore();
  fetchSpy = null;
  healthSpy = null;
});

describe("the endpoint probe", () => {
  it("asks the configured endpoint, not a guessed port", async () => {
    healthSpy?.mockRestore();
    const asked = serveHealth({ status: "ok" });

    await connection.probeLocalEndpoint(settings);

    expect(asked).toEqual(["http://router.test:8090/health"]);
  });

  it("reads a router's slot report", async () => {
    healthSpy?.mockRestore();
    serveHealth({ router: "ok", flash_8082: true, brain_8081: false, ocr_8083: true });

    const health = await connection.probeLocalEndpoint(settings);

    expect(health.reachable).toBe(true);
    expect(health.isRouter).toBe(true);
    expect(health.slots).toEqual({ brain: false, flash: true, ocr: true });
  });

  it("calls a server that reports no slots a single-model server", async () => {
    healthSpy?.mockRestore();
    serveHealth({ status: "ok" });

    const health = await connection.probeLocalEndpoint(settings);

    expect(health.reachable).toBe(true);
    expect(health.isRouter).toBe(false);
    expect(health.slots).toEqual({});
  });

  it("reports an endpoint that does not answer as unreachable", async () => {
    healthSpy?.mockRestore();
    fetchSpy = spyOn(globalThis, "fetch");
    fetchSpy.mockImplementation(
      fetchStub(async () => {
        throw new Error("fetch failed");
      }),
    );

    const health = await connection.probeLocalEndpoint(settings);

    expect(health.reachable).toBe(false);
    expect(health.isRouter).toBe(false);
  });
});

describe("text path", () => {
  it("posts to the endpoint with the route's model and waits the long timeout", async () => {
    const timeouts: number[] = [];
    const timeout = spyOn(AbortSignal, "timeout").mockImplementation((ms: number) => {
      timeouts.push(ms);
      return AbortSignal.abort();
    });
    serve(() => oneRecord());

    const records = await extractLocal(
      base64("A customer note about a late delivery."),
      "text/plain",
      "note.txt",
      "context",
      settings,
    );

    timeout.mockRestore();
    expect(records).toHaveLength(1);
    expect(defined(records[0]).content).toBe("Alpha record text");
    // Every record carries the file it came from.
    expect(defined(records[0]).source_filename).toBe("note.txt");
    expect(requests).toHaveLength(1);
    expect(defined(requests[0]).url).toBe(ENDPOINT);
    expect(defined(requests[0]).body.model).toBe("base-x");
    expect(timeouts).toEqual([180_000]);
  });

  it("posts to a single-model server, which has no slot to be down", async () => {
    healthSpy.mockResolvedValue(singleModelHealth());
    serve(() => oneRecord());

    const records = await extractLocal(
      base64("A customer note about a late delivery."),
      "text/plain",
      "note.txt",
      "context",
      settings,
    );

    expect(records).toHaveLength(1);
    expect(defined(requests[0]).url).toBe(ENDPOINT);
  });

  it("raises on 503, carrying the router's detail", async () => {
    serve(
      () =>
        new Response(JSON.stringify({ error: { message: "no slot" } }), {
          status: 503,
        }),
    );

    const error = await rejection(
      extractLocal(
        base64("A customer note about a late delivery."),
        "text/plain",
        "note.txt",
        "c",
        settings,
      ),
    );

    expect(error).toBeInstanceOf(RouterConnectionError);
    expect(error.message).toBe("AI model not reachable — no slot");
  });

  it("raises on 503 with no body message", async () => {
    serve(() => new Response("", { status: 503 }));

    const error = await rejection(
      extractLocal(
        base64("A customer note about a late delivery."),
        "text/plain",
        "note.txt",
        "c",
        settings,
      ),
    );

    expect(error).toBeInstanceOf(RouterConnectionError);
    expect(error.message).toBe(
      "The local AI stack is not running. Check the GPU Stack Status in Settings and wait for all required slots to show Ready.",
    );
  });

  it("returns no records on a plain HTTP error and does not retry", async () => {
    serve(() => new Response("boom", { status: 500 }));

    const records = await extractLocal(
      base64("A customer note about a late delivery."),
      "text/plain",
      "note.txt",
      "c",
      settings,
    );

    expect(records).toEqual([]);
    expect(requests).toHaveLength(1);
  });

  it("raises when the endpoint is unreachable", async () => {
    serve(() => {
      throw new Error("fetch failed");
    });

    const error = await rejection(
      extractLocal(
        base64("A customer note about a late delivery."),
        "text/plain",
        "note.txt",
        "c",
        settings,
      ),
    );

    expect(error).toBeInstanceOf(RouterConnectionError);
  });

  it("names the configured endpoint when it is not a router", async () => {
    healthSpy.mockResolvedValue(singleModelHealth());
    serve(() => {
      throw new Error("fetch failed");
    });

    const error = await rejection(
      extractLocal(
        base64("A customer note about a late delivery."),
        "text/plain",
        "note.txt",
        "c",
        settings,
      ),
    );

    expect(error.message).toBe(
      "⚡ The configured local endpoint http://router.test:8090/v1 is not reachable. Start the server at that address, then try again.",
    );
  });

  it("raises on a timeout, naming the slot for this mode", async () => {
    serve(() => {
      throw new DOMException("The operation timed out.", "AbortError");
    });

    const error = await rejection(
      extractLocal(
        base64("A customer note about a late delivery."),
        "text/plain",
        "note.txt",
        "c",
        settings,
      ),
    );

    expect(error).toBeInstanceOf(RouterConnectionError);
    // RouterConnectionError prefixes an unrecognised detail with this label.
    expect(error.message).toBe(
      'AI model not reachable — Inference timed out — is model "base-x" running on Brain slot :8081? Check GPU Stack Status in Settings.',
    );
  });

  it("returns no records on an unrelated failure", async () => {
    serve(() => {
      throw new Error("something unexpected");
    });

    const records = await extractLocal(
      base64("A customer note about a late delivery."),
      "text/plain",
      "note.txt",
      "c",
      settings,
    );

    expect(records).toEqual([]);
  });

  it("skips the model entirely for content that is too short", async () => {
    serve(() => oneRecord());

    const records = await extractLocal(base64("hi"), "text/plain", "tiny.txt", "c", settings);

    expect(records).toEqual([]);
    expect(requests).toEqual([]);
  });

  it("chunks long text and waits the short timeout per chunk", async () => {
    const timeouts: number[] = [];
    const timeout = spyOn(AbortSignal, "timeout").mockImplementation((ms: number) => {
      timeouts.push(ms);
      return AbortSignal.abort();
    });
    serve((_url, body) => {
      const user = defined((body.messages as Array<{ role: string; content: string }>)[1]).content;
      const chunk = /chunk (\d+)\/(\d+)/.exec(user);
      // The chunked path drops records under 61 characters, so keep them longer.
      return oneRecord(
        `Record ${chunk?.[1] ?? "?"} from the delivery note, long enough to survive the micro-record filter`,
      );
    });

    const longText = "Sentence about the delivery. ".repeat(1200); // ~33k chars
    const records = await extractLocal(base64(longText), "text/plain", "long.txt", "c", settings);

    timeout.mockRestore();
    expect(requests.length).toBeGreaterThan(1);
    expect(timeouts.every((ms) => ms === 60_000)).toBe(true);
    expect(records.length).toBe(requests.length);
  });

  it("retries a zero-record answer on the Brain model in conversation mode", async () => {
    serve((_url, body) => (body.model === "base-x" ? completion("[]") : oneRecord("from brain")));

    const records = await extractLocal(
      base64("A customer note about a late delivery."),
      "text/plain",
      "note.txt",
      "c",
      settings,
    );

    expect(requests).toHaveLength(2);
    expect(defined(requests[1]).body.model).toBe("complex-x");
    expect(records).toHaveLength(1);
    expect(defined(records[0]).content).toBe("from brain");
  });
});

describe("vision path", () => {
  it("posts the image to the configured endpoint with the OCR model", async () => {
    serve(() => oneRecord("read from the image"));

    const records = await extractLocal(
      base64("fake png bytes"),
      "image/png",
      "receipt.png",
      "c",
      settings,
    );

    expect(requests).toHaveLength(1);
    expect(defined(requests[0]).url).toBe(ENDPOINT);
    expect(defined(requests[0]).body.model).toBe("ocr-x");
    expect(records).toHaveLength(1);
  });

  it("raises on a 503 from the endpoint, like every other path", async () => {
    serve(() => new Response(JSON.stringify({ error: { message: "down" } }), { status: 503 }));

    const error = await extractLocal(
      base64("fake png bytes"),
      "image/png",
      "receipt.png",
      "c",
      settings,
    ).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(RouterConnectionError);
  });

  it("falls back to a lossy text request when the OCR slot is down", async () => {
    healthSpy.mockResolvedValue(routerHealth(["ocr"]));
    const timeouts: number[] = [];
    const timeout = spyOn(AbortSignal, "timeout").mockImplementation((ms: number) => {
      timeouts.push(ms);
      return AbortSignal.abort();
    });
    serve(() => oneRecord("guessed from the filename"));

    const records = await extractLocal(
      base64("fake png bytes"),
      "image/png",
      "receipt.png",
      "c",
      settings,
    );

    timeout.mockRestore();
    expect(requests).toHaveLength(1);
    expect(defined(requests[0]).url).toBe(ENDPOINT);
    expect(defined(requests[0]).body.model).toBe("base-x");
    expect(timeouts).toEqual([60_000]);
    expect(records).toHaveLength(1);
  });
});

describe("unknown MIME", () => {
  it("decodes the bytes as text and posts them to the endpoint", async () => {
    serve(() => oneRecord());

    const records = await extractLocal(
      base64("key=value pairs in an unknown container"),
      "application/x-custom",
      "blob.bin",
      "c",
      settings,
    );

    expect(requests).toHaveLength(1);
    expect(defined(requests[0]).url).toBe(ENDPOINT);
    expect(defined(requests[0]).body.model).toBe("base-x");
    expect(records).toHaveLength(1);
  });
});

describe("raw PDF", () => {
  it("returns nothing when no text can be extracted and never calls the model", async () => {
    serve(() => oneRecord());

    const records = await extractLocal(
      base64("%PDF-1.4 not really a pdf"),
      "application/pdf",
      "broken.pdf",
      "c",
      settings,
    );

    expect(records).toEqual([]);
    expect(requests).toEqual([]);
  });
});

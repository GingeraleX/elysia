/**
 * The unknown-MIME branch, characterised before it folds into the text path.
 *
 * Nothing covered this branch: a file whose MIME is none of text, JSON, image or
 * PDF falls through to a best-effort decode, and the rules it follows are NOT the
 * text path's rules. These cases pin the differences, so moving the code cannot
 * quietly convert one branch into the other:
 *
 *   - it never probes a slot's health, so a dead Flash slot cannot re-point it;
 *   - it has no minimum-length guard — one character is still a document;
 *   - it makes exactly one call, with the "Document Content:" label rather than
 *     the "extracted text" one the PDF fallback uses;
 *   - a 503 raises, a plain HTTP error returns nothing, and it never retries.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { fetchStub } from "./support/fetch-stub";
import * as connection from "../../src/application/ingestion/extract/connection";
import { RouterConnectionError } from "../../src/application/ingestion/extract/connection";
import { routerHealth } from "../support/local-endpoint-health";

let requests: Array<{ url: string; body: Record<string, unknown> }>;
let fetchSpy: ReturnType<typeof spyOn> | null = null;
let healthSpy: ReturnType<typeof spyOn> | null = null;

const { extractLocal } = await import("../../src/application/ingestion/extract/local");

const settings = (mode = "conversation"): Record<string, unknown> => ({
  STACK_MODE: mode,
  LOCAL_MODEL_API_BASE: "http://router.test:8090/v1",
  LOCAL_BASE_MODEL: "base-x",
  LOCAL_COMPLEX_MODEL: "complex-x",
  LOCAL_OCR_MODEL: "ocr-x",
});

const base64 = (text: string): string => Buffer.from(text).toString("base64");

const completion = (content: string): Response =>
  new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

function serve(response: () => Response): void {
  fetchSpy = spyOn(globalThis, "fetch");
  fetchSpy.mockImplementation(
    fetchStub(async (input, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      requests.push({ url: String(input), body });
      return response();
    }),
  );
}

function userMessage(body: Record<string, unknown>): string {
  const messages = body.messages as Array<{ role: string; content: string }>;
  return messages.find((m) => m.role === "user")?.content ?? "";
}

beforeEach(() => {
  requests = [];
  healthSpy = spyOn(connection, "probeLocalEndpoint").mockResolvedValue(routerHealth());
});

afterEach(() => {
  fetchSpy?.mockRestore();
  healthSpy?.mockRestore();
  fetchSpy = null;
  healthSpy = null;
});

describe("extractLocal and an unrecognised MIME type", () => {
  it("decodes the payload and makes exactly one call to the router", async () => {
    serve(() => completion(JSON.stringify([{ content: "Alpha", category: "general" }])));

    const records = await extractLocal(
      base64("Order 4711 for 3 pallets"),
      "application/octet-stream",
      "export.bin",
      "context",
      settings(),
    );

    expect(records).toHaveLength(1);
    expect(records[0]?.content).toBe("Alpha");
    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toContain(":8090");
    expect(requests[0]?.body.model).toBe("base-x");
    expect(userMessage(requests[0]?.body ?? {})).toContain("Document Content:");
    expect(userMessage(requests[0]?.body ?? {})).toContain("Order 4711 for 3 pallets");
  });

  it("does not probe the endpoint first", async () => {
    serve(() => completion("[]"));

    await extractLocal(base64("x"), "application/octet-stream", "a.bin", "ctx", settings());

    expect(healthSpy).not.toHaveBeenCalled();
  });

  it("sends a single character — there is no minimum-length guard here", async () => {
    serve(() => completion("[]"));

    await extractLocal(base64("x"), "application/octet-stream", "a.bin", "ctx", settings());

    expect(requests).toHaveLength(1);
  });

  it("raises when the router answers 503", async () => {
    serve(() => new Response("[]", { status: 503 }));

    const attempt = extractLocal(
      base64("Order 4711"),
      "application/octet-stream",
      "a.bin",
      "ctx",
      settings(),
    );

    await expect(attempt).rejects.toBeInstanceOf(RouterConnectionError);
  });

  it("returns nothing for a plain HTTP error instead of retrying", async () => {
    serve(() => new Response("boom", { status: 500 }));

    const records = await extractLocal(
      base64("Order 4711"),
      "application/octet-stream",
      "a.bin",
      "ctx",
      settings(),
    );

    expect(records).toEqual([]);
    expect(requests).toHaveLength(1);
  });

  it("returns nothing when the router cannot be reached, after raising the transport error", async () => {
    fetchSpy = spyOn(globalThis, "fetch");
    fetchSpy.mockImplementation(
      fetchStub(async () => {
        throw new TypeError("connection refused");
      }),
    );

    const attempt = extractLocal(
      base64("Order 4711"),
      "application/octet-stream",
      "a.bin",
      "ctx",
      settings(),
    );

    await expect(attempt).rejects.toBeInstanceOf(RouterConnectionError);
  });
});

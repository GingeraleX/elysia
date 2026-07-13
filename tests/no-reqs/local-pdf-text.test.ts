/**
 * The PDF text fallback: pdf-parse first, then the BT/ET operator scan.
 *
 * Characterisation, run GREEN through extractLocal (a PDF is redirected here
 * before any vision call) while the fallback was still private to the extractor:
 *
 *   - a real PDF is parsed and its text sent to the text model on the router;
 *   - a PDF with no text layer, and bytes that are not a PDF at all, produce no
 *     model call at all;
 *   - a 503 on the router raises like everywhere else, while a plain HTTP error
 *     returns nothing;
 *   - a dead router raises.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { fetchStub } from "./support/fetch-stub";
import { buildPdf } from "./support/pdf-fixture";
import * as connection from "../../src/application/ingestion/extract/connection";
import { RouterConnectionError } from "../../src/application/ingestion/extract/connection";
import { defined } from "../support/narrow";
import { routerHealth } from "../support/local-endpoint-health";

const ROUTER = "http://router.test:8090/v1/chat/completions";

let requests: Array<{ url: string; body: Record<string, unknown> }>;
let timeouts: number[];
let fetchSpy: ReturnType<typeof spyOn> | null = null;
let healthSpy: ReturnType<typeof spyOn> | null = null;
let timeoutSpy: ReturnType<typeof spyOn> | null = null;

const { extractLocal } = await import("../../src/application/ingestion/extract/local");

const settings = (mode = "conversation"): Record<string, unknown> => ({
  STACK_MODE: mode,
  LOCAL_MODEL_API_BASE: "http://router.test:8090/v1",
  LOCAL_BASE_MODEL: "base-x",
  LOCAL_COMPLEX_MODEL: "complex-x",
  LOCAL_OCR_MODEL: "ocr-x",
});

const oneRecord = (text = "Record read from the PDF"): Response =>
  new Response(
    JSON.stringify({ choices: [{ message: { content: JSON.stringify([{ content: text }]) } }] }),
    {
      status: 200,
      headers: { "content-type": "application/json" },
    },
  );

function serve(handler: (body: Record<string, unknown>) => Response): void {
  fetchSpy = spyOn(globalThis, "fetch");
  fetchSpy.mockImplementation(
    fetchStub(async (input, init) => {
      requests.push({
        url: String(input),
        body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      });
      return handler(JSON.parse(String(init?.body)) as Record<string, unknown>);
    }),
  );
}

const userMessage = (body: Record<string, unknown>): string =>
  defined((body.messages as Array<{ role: string; content: string }>)[1]).content;

beforeEach(() => {
  requests = [];
  timeouts = [];
  healthSpy = spyOn(connection, "probeLocalEndpoint").mockResolvedValue(routerHealth());
  timeoutSpy = spyOn(AbortSignal, "timeout");
  timeoutSpy.mockImplementation((ms: number) => {
    timeouts.push(ms);
    return AbortSignal.abort();
  });
});

afterEach(() => {
  fetchSpy?.mockRestore();
  healthSpy?.mockRestore();
  timeoutSpy?.mockRestore();
  fetchSpy = null;
  healthSpy = null;
  timeoutSpy = null;
});

describe("a PDF with a text layer", () => {
  it("sends the extracted text to the text model on the router", async () => {
    serve(() => oneRecord());
    const pdf = buildPdf(["Hello from a real PDF page"]);

    const records = await extractLocal(pdf, "application/pdf", "invoice.pdf", "ctx", settings());

    expect(requests).toHaveLength(1);
    expect(defined(requests[0]).url).toBe(ROUTER);
    expect(defined(requests[0]).body.model).toBe("base-x");
    expect(timeouts).toEqual([180_000]);
    expect(userMessage(defined(requests[0]).body)).toContain("Document Content (extracted text):");
    expect(userMessage(defined(requests[0]).body)).toContain("Hello from a real PDF page");
    expect(defined(records[0]).content).toBe("Record read from the PDF");
  });

  it("joins several drawn lines into one document", async () => {
    serve(() => oneRecord());
    const pdf = buildPdf(["First line of the order", "Second line of the order"]);

    await extractLocal(pdf, "application/pdf", "order.pdf", "ctx", settings());

    const user = userMessage(defined(requests[0]).body);
    expect(user).toContain("First line of the order");
    expect(user).toContain("Second line of the order");
  });
});

describe("a PDF with no usable text", () => {
  it("makes no model call when the page draws nothing", async () => {
    serve(() => oneRecord());

    const records = await extractLocal(
      buildPdf([]),
      "application/pdf",
      "blank.pdf",
      "ctx",
      settings(),
    );

    expect(records).toEqual([]);
    expect(requests).toEqual([]);
  });

  it("makes no model call for bytes that are not a PDF", async () => {
    serve(() => oneRecord());

    const records = await extractLocal(
      Buffer.from("%PDF-1.4 not really a pdf").toString("base64"),
      "application/pdf",
      "broken.pdf",
      "ctx",
      settings(),
    );

    expect(records).toEqual([]);
    expect(requests).toEqual([]);
  });
});

describe("transport failures on the fallback's own call", () => {
  it("raises when the router answers 503", async () => {
    serve(() => new Response(JSON.stringify({ error: { message: "down" } }), { status: 503 }));

    const error = await extractLocal(
      buildPdf(["Hello from a real PDF page"]),
      "application/pdf",
      "invoice.pdf",
      "ctx",
      settings(),
    ).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(RouterConnectionError);
  });

  it("returns nothing for a plain HTTP error", async () => {
    serve(() => new Response("boom", { status: 500 }));

    const records = await extractLocal(
      buildPdf(["Hello from a real PDF page"]),
      "application/pdf",
      "invoice.pdf",
      "ctx",
      settings(),
    );

    expect(records).toEqual([]);
  });

  it("raises when the router cannot be reached", async () => {
    serve(() => {
      throw new Error("fetch failed");
    });

    const error = await extractLocal(
      buildPdf(["Hello from a real PDF page"]),
      "application/pdf",
      "invoice.pdf",
      "ctx",
      settings(),
    ).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(RouterConnectionError);
  });
});

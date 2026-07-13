/**
 * The PDF fallback is reached through a direct import, not an injected function.
 *
 * Retiring the injection is the point of this step: the vision path imports
 * extractPdfText from pdf-text.ts, so spying on that module's namespace catches
 * both a missing import and a quiet fallback to returning nothing.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { fetchStub } from "./support/fetch-stub";
import { buildPdf } from "./support/pdf-fixture";
import * as connection from "../../src/application/ingestion/extract/connection";
import * as pdfText from "../../src/application/ingestion/extract/pdf-text";
import { routerHealth } from "../support/local-endpoint-health";

let healthSpy: ReturnType<typeof spyOn> | null = null;
let fetchSpy: ReturnType<typeof spyOn> | null = null;
let pdfSpy: ReturnType<typeof spyOn> | null = null;

const { extractLocal } = await import("../../src/application/ingestion/extract/local");

const settings = {
  STACK_MODE: "conversation",
  LOCAL_MODEL_API_BASE: "http://router.test:8090/v1",
  LOCAL_BASE_MODEL: "base-x",
  LOCAL_COMPLEX_MODEL: "complex-x",
  LOCAL_OCR_MODEL: "ocr-x",
};

beforeEach(() => {
  healthSpy = spyOn(connection, "probeLocalEndpoint").mockResolvedValue(routerHealth());
  fetchSpy = spyOn(globalThis, "fetch");
  fetchSpy.mockImplementation(
    fetchStub(
      async () =>
        new Response(JSON.stringify({ choices: [{ message: { content: "[]" } }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    ),
  );
  pdfSpy = spyOn(pdfText, "extractPdfText").mockResolvedValue([]);
});

afterEach(() => {
  pdfSpy?.mockRestore();
  healthSpy?.mockRestore();
  fetchSpy?.mockRestore();
  pdfSpy = null;
  healthSpy = null;
  fetchSpy = null;
});

describe("extractLocal and the PDF fallback", () => {
  it("reaches extractPdfText for a PDF, with the text model and settings", async () => {
    const payload = buildPdf(["Hello from a real PDF page"]);

    const result = await extractLocal(
      payload,
      "application/pdf",
      "invoice.pdf",
      "context",
      settings,
    );

    expect(pdfSpy).toHaveBeenCalledTimes(1);
    expect(pdfSpy?.mock.calls[0]).toEqual([payload, "invoice.pdf", "context", "base-x", settings]);
    expect(result).toEqual([]);
  });

  it("does not reach the PDF fallback for an image", async () => {
    await extractLocal(
      Buffer.from("fake png bytes").toString("base64"),
      "image/png",
      "receipt.png",
      "context",
      settings,
    );

    expect(pdfSpy).not.toHaveBeenCalled();
  });

  it("does not reach the PDF fallback for decoded text", async () => {
    await extractLocal(
      Buffer.from("A customer note about a late delivery.").toString("base64"),
      "text/plain",
      "note.txt",
      "context",
      settings,
    );

    expect(pdfSpy).not.toHaveBeenCalled();
  });
});

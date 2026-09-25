/**
 * The vision branch is a module now, and this is the test that says so.
 *
 * A PDF and an image must both reach extractVision with the caller's route and
 * settings; decoded text must not. Where the PDF redirect leads is tested in
 * local-pdf-text-wiring.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { fetchStub } from "./support/fetch-stub";
import * as connection from "../../src/application/ingestion/extract/connection";
import * as visionPath from "../../src/application/ingestion/extract/vision-path";
import { routerHealth } from "../support/local-endpoint-health";

let healthSpy: ReturnType<typeof spyOn> | null = null;
let fetchSpy: ReturnType<typeof spyOn> | null = null;
let visionSpy: ReturnType<typeof spyOn> | null = null;

const { extractLocal } = await import("../../src/application/ingestion/extract/local");

const settings = {
  STACK_MODE: "conversation",
  LOCAL_MODEL_API_BASE: "http://router.test:8090/v1",
  LOCAL_BASE_MODEL: "base-x",
  LOCAL_COMPLEX_MODEL: "complex-x",
  LOCAL_OCR_MODEL: "ocr-x",
};

const image = Buffer.from("fake png bytes").toString("base64");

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
  visionSpy = spyOn(visionPath, "extractVision").mockResolvedValue([]);
});

afterEach(() => {
  visionSpy?.mockRestore();
  healthSpy?.mockRestore();
  fetchSpy?.mockRestore();
  visionSpy = null;
  healthSpy = null;
  fetchSpy = null;
});

describe("extractLocal and the vision path", () => {
  it("hands an image to extractVision with the route, settings and PDF fallback", async () => {
    await extractLocal(image, "image/png", "receipt.png", "context", settings);

    expect(visionSpy).toHaveBeenCalledTimes(1);
    const input = visionSpy?.mock.calls[0][0];
    expect(input).toMatchObject({
      payload: image,
      mimeType: "image/png",
      filename: "receipt.png",
      context: "context",
      settings,
      route: { stackMode: "conversation", visionModel: "ocr-x" },
    });
  });

  it("hands a PDF to extractVision as well, for the redirect it owns", async () => {
    await extractLocal(
      Buffer.from("%PDF-1.4 not really a pdf").toString("base64"),
      "application/pdf",
      "broken.pdf",
      "context",
      settings,
    );

    expect(visionSpy).toHaveBeenCalledTimes(1);
    expect(visionSpy?.mock.calls[0][0]?.mimeType).toBe("application/pdf");
  });

  it("does not send decoded text through the vision path", async () => {
    await extractLocal(
      Buffer.from("A customer note about a late delivery.").toString("base64"),
      "text/plain",
      "note.txt",
      "context",
      settings,
    );

    expect(visionSpy).not.toHaveBeenCalled();
  });
});

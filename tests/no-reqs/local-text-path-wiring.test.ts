/**
 * The text branch is a module now, and this is the test that says so.
 *
 * `local-text-path.test.ts` drives the branch through extractLocal, so it would
 * stay green if the extractor quietly kept the logic inline. Here the module is
 * spied on: a text payload must reach it with the route and settings the caller
 * passed, and an image must not reach it at all.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { fetchStub } from "./support/fetch-stub";
import * as connection from "../../src/application/ingestion/extract/connection";
import * as textPath from "../../src/application/ingestion/extract/text-path";
import { routerHealth } from "../support/local-endpoint-health";

let healthSpy: ReturnType<typeof spyOn> | null = null;
let fetchSpy: ReturnType<typeof spyOn> | null = null;
let textSpy: ReturnType<typeof spyOn> | null = null;

const { extractLocal } = await import("../../src/application/ingestion/extract/local");

const settings = {
  STACK_MODE: "conversation",
  LOCAL_MODEL_API_BASE: "http://router.test:8090/v1",
  LOCAL_BASE_MODEL: "base-x",
  LOCAL_COMPLEX_MODEL: "complex-x",
  LOCAL_OCR_MODEL: "ocr-x",
};

const payload = Buffer.from("A customer note about a late delivery.").toString("base64");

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
  textSpy = spyOn(textPath, "extractText").mockResolvedValue([]);
});

afterEach(() => {
  textSpy?.mockRestore();
  healthSpy?.mockRestore();
  fetchSpy?.mockRestore();
  textSpy = null;
  healthSpy = null;
  fetchSpy = null;
});

describe("extractLocal and the text path", () => {
  it("hands a text payload to extractText with the caller's route and settings", async () => {
    const result = await extractLocal(payload, "text/plain", "note.txt", "context", settings);

    expect(textSpy).toHaveBeenCalledTimes(1);
    const input = textSpy?.mock.calls[0][0];
    expect(input).toMatchObject({
      payload,
      mimeType: "text/plain",
      filename: "note.txt",
      context: "context",
      settings,
      route: { stackMode: "conversation", textModel: "base-x" },
    });
    // The byte hint is the base64 approximation, shared with the routing log.
    expect(input?.inputByteHint).toBe(Math.round(payload.length * 0.75));
    expect(result).toEqual([]);
  });

  it("does not send an image through the text path", async () => {
    await extractLocal(
      Buffer.from("fake png bytes").toString("base64"),
      "image/png",
      "receipt.png",
      "context",
      settings,
    );

    expect(textSpy).not.toHaveBeenCalled();
  });
});

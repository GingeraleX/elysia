/**
 * The vision branch: the PDF redirect, the OCR-down fallback, and the call.
 *
 * Characterisation, written and run GREEN through extractLocal before the branch
 * moved to vision-path.ts. Everything here holds today, including the defect:
 *
 *   - a PDF never goes to the vision URL; it is redirected to the text fallback;
 *   - when the OCR slot is down the image is described to the TEXT model instead
 *     (lossy, 60s), and any failure on that path is swallowed;
 *   - the vision call sends the image as a data URI to the OCR URL with the long
 *     timeout;
 *   - big_brain skips the OCR probe and sends vision through the router;
 *   - a 503 from the vision URL raises, like the text paths do; it used to return
 *     [] — the defect this commit fixes.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { fetchStub } from "./support/fetch-stub";
import * as connection from "../../src/application/ingestion/extract/connection";
import { RouterConnectionError } from "../../src/application/ingestion/extract/connection";
import { defined } from "../support/narrow";
import { routerHealth } from "../support/local-endpoint-health";
import type { LocalSlot } from "../../src/domain/inference/model-registry";

/** The configured endpoint every local call is made at. */
const ENDPOINT = "http://router.test:8090/v1/chat/completions";

let requests: Array<{ url: string; body: Record<string, unknown> }>;
/** How many times the endpoint was asked how it is doing. */
let probes: number;
/** The slots the endpoint reports as down. */
let slotsDown: LocalSlot[];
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

const base64 = (text: string): string => Buffer.from(text).toString("base64");

const completion = (content: string): Response =>
  new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

const oneRecord = (text = "Record read from the image"): Response =>
  completion(JSON.stringify([{ content: text, category: "general" }]));

const image = base64("fake png bytes");

function serve(handler: (body: Record<string, unknown>) => Response): void {
  fetchSpy = spyOn(globalThis, "fetch");
  fetchSpy.mockImplementation(
    fetchStub(async (input, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      requests.push({ url: String(input), body });
      return handler(body);
    }),
  );
}

beforeEach(() => {
  requests = [];
  probes = 0;
  timeouts = [];
  slotsDown = [];
  healthSpy = spyOn(connection, "probeLocalEndpoint");
  healthSpy.mockImplementation(async () => {
    probes++;
    return routerHealth(slotsDown);
  });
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

describe("the vision call", () => {
  it("posts the image to the configured endpoint with the long timeout", async () => {
    serve(() => oneRecord());

    const records = await extractLocal(image, "image/png", "receipt.png", "ctx", settings());

    expect(requests).toHaveLength(1);
    expect(defined(requests[0]).url).toBe(ENDPOINT);
    expect(defined(requests[0]).body.model).toBe("ocr-x");
    expect(timeouts).toEqual([180_000]);
    expect(defined(records[0]).content).toBe("Record read from the image");
    // The endpoint is asked how it is doing once, at its own address — the old
    // code probed two ports it had guessed.
    expect(probes).toBe(1);
  });

  it("sends the image as a data URI and asks for structured records", async () => {
    serve(() => oneRecord());

    await extractLocal(image, "image/jpeg", "photo.jpg", "ctx", settings());

    const user = (
      defined(requests[0]).body.messages as Array<{ role: string; content: unknown }>
    )[1];
    const parts = defined(user).content as Array<{
      type: string;
      text?: string;
      image_url?: { url: string };
    }>;
    expect(defined(parts[0]).type).toBe("text");
    expect(defined(parts[0]).text).toContain(
      "Extract all structured records from this document image.",
    );
    expect(defined(parts[1]).type).toBe("image_url");
    expect(defined(parts[1]).image_url?.url).toBe(`data:image/jpeg;base64,${image}`);
    expect(defined(requests[0]).body.chat_template_kwargs).toEqual({ enable_thinking: false });
  });

  it("sends vision through the endpoint in big_brain", async () => {
    serve(() => oneRecord());

    await extractLocal(image, "image/png", "receipt.png", "ctx", settings("big_brain"));

    expect(defined(requests[0]).url).toBe(ENDPOINT);
    expect(defined(requests[0]).body.model).toBe("gemini-big-brain");
  });

  it("returns no records for an empty answer, without retrying", async () => {
    serve(() => completion("[]"));

    const records = await extractLocal(image, "image/png", "receipt.png", "ctx", settings());

    expect(records).toEqual([]);
    expect(requests).toHaveLength(1);
  });
});

describe("the OCR-down fallback", () => {
  it("describes the image to the text model instead, with the short timeout", async () => {
    slotsDown = ["ocr"];
    serve(() => oneRecord("guessed from the filename"));

    const records = await extractLocal(image, "image/png", "receipt.png", "ctx", settings());

    expect(requests).toHaveLength(1);
    expect(defined(requests[0]).url).toBe(ENDPOINT);
    expect(defined(requests[0]).body.model).toBe("base-x");
    expect(timeouts).toEqual([60_000]);
    const user = (
      defined(requests[0]).body.messages as Array<{ role: string; content: string }>
    )[1];
    expect(defined(user).content).toContain("OCR slot unavailable");
    expect(defined(records[0]).content).toBe("guessed from the filename");
  });

  it("swallows a failure on the lossy path and returns nothing", async () => {
    slotsDown = ["ocr"];
    serve(() => {
      throw new Error("fetch failed");
    });

    const records = await extractLocal(image, "image/png", "receipt.png", "ctx", settings());

    expect(records).toEqual([]);
  });
});

describe("transport failures on the vision URL", () => {
  it("raises on a 503, so the run stops instead of reporting an empty file", async () => {
    serve(
      () => new Response(JSON.stringify({ error: { message: "ocr slot down" } }), { status: 503 }),
    );

    const error = await extractLocal(image, "image/png", "receipt.png", "ctx", settings()).catch(
      (caught: unknown) => caught,
    );

    expect(error).toBeInstanceOf(RouterConnectionError);
  });

  it("returns [] for a plain HTTP error", async () => {
    serve(() => new Response("boom", { status: 500 }));

    expect(await extractLocal(image, "image/png", "receipt.png", "ctx", settings())).toEqual([]);
  });

  it("raises on a timeout, naming the OCR slot", async () => {
    serve(() => {
      throw new DOMException("The operation timed out.", "AbortError");
    });

    const error = await extractLocal(image, "image/png", "receipt.png", "ctx", settings()).catch(
      (caught: unknown) => caught,
    );

    expect(error).toBeInstanceOf(RouterConnectionError);
    // RouterConnectionError maps a detail mentioning :8083 to the OCR message.
    expect((error as Error).message).toBe(
      "📄 The image reader (OCR) is not running. Switch to Ingestion mode in the stack slider to process images and PDFs.",
    );
  });

  it("raises when the vision URL cannot be reached", async () => {
    serve(() => {
      throw new Error("fetch failed");
    });

    const error = await extractLocal(image, "image/png", "receipt.png", "ctx", settings()).catch(
      (caught: unknown) => caught,
    );

    expect(error).toBeInstanceOf(RouterConnectionError);
  });
});

describe("a PDF that reached this branch", () => {
  it("never goes to the vision URL", async () => {
    serve(() => oneRecord());

    const records = await extractLocal(
      base64("%PDF-1.4 not really a pdf"),
      "application/pdf",
      "broken.pdf",
      "ctx",
      settings(),
    );

    expect(records).toEqual([]);
    expect(requests.map((request) => request.url)).not.toContain(ENDPOINT);
  });
});

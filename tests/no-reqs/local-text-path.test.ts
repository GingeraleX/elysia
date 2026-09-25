/**
 * The text branch: guards, slot health, chunking and the zero-record retry.
 *
 * Characterisation, written and run GREEN against extractLocal before the branch
 * moved to text-path.ts. These are the rules a plain move can quietly lose:
 *
 *   - under five decoded characters nothing is sent at all;
 *   - a dead Flash slot is not fatal while Brain is up (conversation and
 *     ingestion-full only) — the request is re-pointed at the complex model;
 *   - the window profile depends on the model class: flash splits at 4k with 3k
 *     windows, everything else at 20k with 12k windows;
 *   - records shorter than 61 characters are dropped in the CHUNKED pass only,
 *     and if that leaves nothing the full document is tried instead;
 *   - a zero-record answer is retried on Brain only in conversation/ingestion-full,
 *     only when Brain is healthy, and never against the model that just failed.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { fetchStub } from "./support/fetch-stub";
import * as connection from "../../src/application/ingestion/extract/connection";
import { RouterConnectionError } from "../../src/application/ingestion/extract/connection";
import { defined } from "../support/narrow";
import { routerHealth, singleModelHealth } from "../support/local-endpoint-health";
import type { LocalSlot } from "../../src/domain/inference/model-registry";

let requests: Array<{ url: string; body: Record<string, unknown> }>;
/** How many times the endpoint was asked how it is doing. */
let probes: number;
/** The slots the endpoint reports as down. */
let slotsDown: LocalSlot[];
let fetchSpy: ReturnType<typeof spyOn> | null = null;
let healthSpy: ReturnType<typeof spyOn> | null = null;

const { extractLocal } = await import("../../src/application/ingestion/extract/local");

const settings = (mode: string): Record<string, unknown> => ({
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

const oneRecord = (text = "Alpha record text"): Response =>
  completion(JSON.stringify([{ content: text, category: "general" }]));

function serve(handler: (body: Record<string, unknown>, index: number) => Response): void {
  let index = 0;
  fetchSpy = spyOn(globalThis, "fetch");
  fetchSpy.mockImplementation(
    fetchStub(async (input, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      requests.push({ url: String(input), body });
      return handler(body, index++);
    }),
  );
}

const userMessage = (body: Record<string, unknown>): string =>
  defined((body.messages as Array<{ role: string; content: string }>)[1]).content;

beforeEach(() => {
  requests = [];
  probes = 0;
  slotsDown = [];
  healthSpy = spyOn(connection, "probeLocalEndpoint");
  healthSpy.mockImplementation(async () => {
    probes++;
    return routerHealth(slotsDown);
  });
});

afterEach(() => {
  fetchSpy?.mockRestore();
  healthSpy?.mockRestore();
  fetchSpy = null;
  healthSpy = null;
});

describe("the tiny-content guard", () => {
  it("skips the model under five characters", async () => {
    serve(() => oneRecord());

    const records = await extractLocal(
      base64("abcd"),
      "text/plain",
      "tiny.txt",
      "c",
      settings("conversation"),
    );

    expect(records).toEqual([]);
    expect(requests).toEqual([]);
  });

  it("sends exactly five characters", async () => {
    serve(() => oneRecord());

    await extractLocal(base64("abcde"), "text/plain", "five.txt", "c", settings("conversation"));

    expect(requests).toHaveLength(1);
  });
});

describe("slot health", () => {
  it("re-points text at the Brain model when Flash is down", async () => {
    slotsDown = ["flash"];
    serve(() => oneRecord());

    await extractLocal(
      base64("A customer note about a late delivery."),
      "text/plain",
      "n.txt",
      "c",
      settings("conversation"),
    );

    // One probe answers for every slot.
    expect(probes).toBe(1);
    expect(defined(requests[0]).body.model).toBe("complex-x");
  });

  it("makes the call when the endpoint is a single-model server, which has no slots", async () => {
    healthSpy.mockImplementation(async () => singleModelHealth());
    serve(() => oneRecord());

    const records = await extractLocal(
      base64("A customer note about a late delivery."),
      "text/plain",
      "n.txt",
      "c",
      settings("conversation"),
    );

    expect(records).toHaveLength(1);
    expect(requests).toHaveLength(1);
  });

  it("refuses when Flash and Brain are both down in conversation mode", async () => {
    slotsDown = ["flash", "brain"];
    serve(() => oneRecord());

    await expect(
      extractLocal(
        base64("A customer note about a late delivery."),
        "text/plain",
        "n.txt",
        "c",
        settings("conversation"),
      ),
    ).rejects.toThrow(
      "⚡ The AI models are not running. Check GPU Stack Status in Settings — make sure Flash and Brain slots are ready, then try again.",
    );
    expect(requests).toEqual([]);
  });

  it("refuses when Flash is down in ingestion mode, naming the mode", async () => {
    slotsDown = ["flash"];
    serve(() => oneRecord());

    await expect(
      extractLocal(
        base64("A customer note about a late delivery."),
        "text/plain",
        "n.txt",
        "c",
        settings("ingestion"),
      ),
    ).rejects.toThrow(
      "⚡ Flash model is not running. Switch to Ingestion mode in the stack slider, wait for the stack to load, then try again.",
    );
  });

  it("uses the OCR model in ocr-solo, where no Flash slot is consulted", async () => {
    serve(() => oneRecord());

    await extractLocal(
      base64("A customer note about a late delivery."),
      "text/plain",
      "n.txt",
      "c",
      settings("ocr-solo"),
    );

    expect(defined(requests[0]).body.model).toBe("ocr-x");
  });

  it("refuses when the Big Brain slot is still loading", async () => {
    slotsDown = ["brain"];
    serve(() => oneRecord());

    await expect(
      extractLocal(
        base64("A customer note about a late delivery."),
        "text/plain",
        "n.txt",
        "c",
        settings("big_brain"),
      ),
    ).rejects.toThrow("🧠 Big Brain model is not ready yet.");
    expect(requests).toEqual([]);
  });
});

describe("chunking", () => {
  it("splits a 5k file for flash but not for conversation", async () => {
    serve(() => oneRecord("Record from a window, long enough to survive the filter."));

    const text = "Sentence about the delivery. ".repeat(180); // ~5k chars
    await extractLocal(base64(text), "text/plain", "five-k.txt", "c", settings("conversation"));
    const conversationCalls = requests.length;

    requests = [];
    await extractLocal(base64(text), "text/plain", "five-k.txt", "c", settings("flash"));
    const flashCalls = requests.length;

    expect(conversationCalls).toBe(1);
    expect(flashCalls).toBeGreaterThan(1);
    expect(userMessage(defined(requests[0]).body)).toContain("chunk 1/");
  });

  it("drops short chunk records and falls through to the full document", async () => {
    serve((body) => {
      const user = userMessage(body);
      return user.includes("chunk")
        ? oneRecord("short")
        : oneRecord("A full record, long enough to be kept");
    });

    const text = "Sentence about the delivery. ".repeat(800); // ~22k chars, over the 20k threshold
    const records = await extractLocal(
      base64(text),
      "text/plain",
      "long.txt",
      "c",
      settings("conversation"),
    );

    const fullCalls = requests.filter((request) => !userMessage(request.body).includes("chunk"));
    expect(fullCalls).toHaveLength(1);
    expect(requests.length).toBeGreaterThan(1);
    expect(records).toHaveLength(1);
    expect(defined(records[0]).content).toBe("A full record, long enough to be kept");
  });
});

describe("the zero-record Brain retry", () => {
  it("retries on the complex model in conversation mode", async () => {
    serve((body) => (body.model === "base-x" ? completion("[]") : oneRecord("from the brain")));

    const records = await extractLocal(
      base64("A customer note about a late delivery."),
      "text/plain",
      "n.txt",
      "c",
      settings("conversation"),
    );

    expect(requests.map((request) => request.body.model)).toEqual(["base-x", "complex-x"]);
    expect(defined(records[0]).content).toBe("from the brain");
  });

  it("does not retry when the Brain slot is down", async () => {
    slotsDown = ["brain"];
    serve(() => completion("[]"));

    await extractLocal(
      base64("A customer note about a late delivery."),
      "text/plain",
      "n.txt",
      "c",
      settings("conversation"),
    );

    expect(requests).toHaveLength(1);
  });

  it("does not retry in flash mode", async () => {
    serve(() => completion("[]"));

    await extractLocal(
      base64("A customer note about a late delivery."),
      "text/plain",
      "n.txt",
      "c",
      settings("flash"),
    );

    expect(requests).toHaveLength(1);
    expect(defined(requests[0]).body.model).toBe("base-x");
  });

  it("does not retry against the model that just failed", async () => {
    const same = { ...settings("conversation"), LOCAL_COMPLEX_MODEL: "base-x" };
    serve(() => completion("[]"));

    await extractLocal(
      base64("A customer note about a late delivery."),
      "text/plain",
      "n.txt",
      "c",
      same,
    );

    expect(requests).toHaveLength(1);
  });
});

describe("CSV", () => {
  it("turns the rows into prose before sending", async () => {
    serve(() => oneRecord());

    await extractLocal(
      base64("name,total\nAda,10\nGrace,20"),
      "text/csv",
      "sales.csv",
      "c",
      settings("conversation"),
    );

    const user = userMessage(defined(requests[0]).body);
    expect(user).toContain("Columns: name,total");
    expect(user).toContain("Row 1: Ada,10");
    expect(user).toContain("Row 2: Grace,20");
  });
});

describe("the error a dead slot raises", () => {
  it("is a RouterConnectionError, so the websocket can abort the loop", async () => {
    slotsDown = ["flash", "brain"];
    serve(() => oneRecord());

    const error = await extractLocal(
      base64("A customer note about a late delivery."),
      "text/plain",
      "n.txt",
      "c",
      settings("conversation"),
    ).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(RouterConnectionError);
  });
});

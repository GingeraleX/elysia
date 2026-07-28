/**
 * fanout-prose.test.ts — the lead-in to a fan-out answer.
 *
 * A genuine fan-out shows each source in its own rendering: two counters and
 * two tables, and nothing that says what the two together amount to. The
 * prose is that paragraph.
 *
 * Four properties, each of which has a way of going wrong:
 *
 *  - it is written over the records the branches gathered, and it says what
 *    they amount to — so the prompt must carry the records, not a summary of
 *    the question;
 *  - it is written in the reader's language, like every other naming call;
 *  - a turn with no records asks no model: a call that reads an empty digest
 *    costs the turn a model call for a sentence about nothing;
 *  - a writer that fails costs the turn its prose, not its answer: the
 *    renderings below are still the turn's answer.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { synthesiseFanoutProse } from "../../src/application/chat/pipeline/fanout-prose";
import type { EnvRecord } from "../../src/domain/brain/environment-context";
import type { ModelEndpoint } from "../../src/domain/inference/model-registry";
import type { TraceRecorder, TraceStep } from "../../src/domain/trace";
import { muteLogs } from "./support/chat-turn-harness";

/** The cheap model that writes the prose. */
const endpoint: ModelEndpoint = {
  url: "http://localhost:11434/v1/chat/completions",
  apiKey: "test-key",
  model: "cheap-model",
  provider: "ollama",
};

/** The question the turn answered. */
const QUESTION = "list all the quotations";

/** The prose the writer produces. */
const PROSE = "The documents and the ERP describe the same quotations.";

/** The records the two branches gathered. */
const RECORDS: EnvRecord[] = [
  { doc_title: "Price list", content: "The deluxe costs 42." },
  { doc_title: "Quotation P_2025_033", content: "Quotation for the coffee supply." },
];

let unmute: () => void = () => {};
let restore: () => void = () => {};
beforeEach(() => {
  unmute = muteLogs();
});
afterEach(() => {
  unmute();
  restore();
});

/**
 * A model that answers the prose call.
 *
 * The prose is the only call this stage makes, so the stub answers every
 * request with one JSON field.
 */
function stubWriter(prose: string = PROSE): { bodies: string[] } {
  const bodies: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    bodies.push(String(init?.body ?? ""));
    return Response.json({ choices: [{ message: { content: JSON.stringify({ prose }) } }] });
  }) as typeof fetch;
  restore = () => {
    globalThis.fetch = original;
  };
  return { bodies };
}

/** A model that fails the way a dead socket does. */
function stubFailingWriter(): void {
  const original = globalThis.fetch;
  globalThis.fetch = (async (_input: RequestInfo | URL, _init?: RequestInit): Promise<Response> => {
    throw new Error("the socket is closed");
  }) as typeof fetch;
  restore = () => {
    globalThis.fetch = original;
  };
}

/** A recorder that keeps the steps it was given. */
function stepRecorder(): { steps: TraceStep[]; recorder: TraceRecorder } {
  const steps: TraceStep[] = [];
  return {
    steps,
    recorder: {
      recordStep: (step) => {
        steps.push(step);
      },
      recordCall: () => {},
      completeCall: () => {},
    },
  };
}

describe("the lead-in to a fan-out answer", () => {
  it("is written over the records the branches gathered", async () => {
    const stub = stubWriter();

    const result = await synthesiseFanoutProse({
      endpoint,
      records: RECORDS,
      question: QUESTION,
      locale: "en",
    });

    expect(result.prose).toBe(PROSE);
    expect(result.called).toBe(true);
    // The writer had its say: an empty prose would be a writer that chose
    // silence, not a writer that could not answer.
    expect(result.failed).toBe(false);

    // The writer read the records…
    const body = stub.bodies[0] ?? "";
    expect(body).toContain("The deluxe costs 42.");
    expect(body).toContain("Quotation P_2025_033");
    // …and the question they answer.
    expect(body).toContain(QUESTION);
  });

  it("asks no model when there are no records", async () => {
    const stub = stubWriter();

    const result = await synthesiseFanoutProse({
      endpoint,
      records: [],
      question: QUESTION,
      locale: "en",
    });

    expect(result.prose).toBe("");
    expect(result.called).toBe(false);
    expect(stub.bodies).toHaveLength(0);
  });

  it("asks no model when the turn was stopped", async () => {
    const stub = stubWriter();
    const controller = new AbortController();
    controller.abort();

    const result = await synthesiseFanoutProse({
      endpoint,
      records: RECORDS,
      question: QUESTION,
      locale: "en",
      signal: controller.signal,
    });

    expect(result.prose).toBe("");
    expect(result.called).toBe(false);
    expect(stub.bodies).toHaveLength(0);
  });

  it("keeps the turn's answer when the writer fails", async () => {
    stubFailingWriter();
    const { steps, recorder } = stepRecorder();

    // The writer's failure is not the turn's failure: the renderings below
    // the prose are still the answer.
    const result = await synthesiseFanoutProse({
      endpoint,
      records: RECORDS,
      question: QUESTION,
      locale: "en",
      recorder,
    });

    expect(result.prose).toBe("");
    expect(result.called).toBe(true);
    // The writer could not answer: the turn says so to the reader, above the
    // renderings that are still the turn's answer.
    expect(result.failed).toBe(true);
    // The trace says the step ran and says nothing else.
    expect(steps).toHaveLength(1);
    expect(steps[0]?.kind).toBe("summarise");
  });

  it("is written in the reader's language", async () => {
    const stub = stubWriter();

    await synthesiseFanoutProse({
      endpoint,
      records: RECORDS,
      question: QUESTION,
      locale: "it",
    });

    expect(stub.bodies[0] ?? "").toContain("Rispondi in Italiano");
  });

  it("is a step of the trace", async () => {
    stubWriter();
    const { steps, recorder } = stepRecorder();

    await synthesiseFanoutProse({
      endpoint,
      records: RECORDS,
      question: QUESTION,
      locale: "en",
      recorder,
    });

    expect(steps).toHaveLength(1);
    expect(steps[0]?.kind).toBe("summarise");
    expect(Number(steps[0]?.response_chars)).toBeGreaterThan(0);
  });
});

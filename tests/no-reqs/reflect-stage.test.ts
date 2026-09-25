/**
 * reflect-stage.test.ts — the reflection over the conversation's earlier turns.
 *
 * The reflection spends a model call per turn, so what it reads and what it
 * does with the answer have to be pinned: the selection is bounded and
 * deterministic, the verdict is one of three values, and a better answer is
 * offered beside the answer that was streamed — never in its place.
 *
 * These cases drive the real stage against a stubbed transport, so the request
 * that goes out and the step that is recorded are both observable.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { ModelEndpoint } from "../../src/domain/inference/model-registry";
import type { TraceRecorder } from "../../src/domain/trace";
import {
  REFLECTION_MAX_PRIOR_TURNS,
  REFLECTION_RECENT_TURNS,
  selectPriorTurns,
} from "../../src/application/chat/pipeline/reflect-selection";
import { priorTurnsFrom, type PriorTurn } from "../../src/domain/conversation/prior-turn";
import { parseReflection, runReflection } from "../../src/application/chat/pipeline/reflect-stage";
import { fetchStub } from "./support/fetch-stub";
import { muteLogs } from "./support/chat-turn-harness";

const EP: ModelEndpoint = {
  url: "http://router.test/v1/chat/completions",
  apiKey: "",
  model: "base-model",
  provider: "local",
};

let unmute: () => void = () => () => {};
let restore: () => void = () => () => {};

beforeEach(() => {
  unmute = muteLogs();
});

afterEach(() => {
  unmute();
  restore();
});

/** Answer every model call with the given content. */
function stubModel(content: string): { bodies: string[] } {
  const bodies: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = fetchStub(async (_input, init) => {
    bodies.push(String(init?.body ?? ""));
    return Response.json({ choices: [{ message: { content } }] });
  });
  restore = () => {
    globalThis.fetch = original;
  };
  return { bodies };
}

/** A turn, as the transcript carries it. */
function turn(sources: string[], index: number): PriorTurn {
  return { queryId: `q${index}`, query: `question ${index}`, answer: `answer ${index}`, sources };
}

/** The steps a recorder was given. */
function recorder(): {
  steps: { kind: string; verdict?: string; issues?: string[]; revised_answer?: string }[];
  recorder: TraceRecorder;
} {
  const steps: {
    kind: string;
    verdict?: string;
    issues?: string[];
    revised_answer?: string;
  }[] = [];
  return {
    steps,
    recorder: {
      recordStep: (step) => {
        steps.push(step as (typeof steps)[number]);
      },
      recordCall: () => {},
      completeCall: () => {},
    },
  };
}

describe("which earlier turns the reflection reads", () => {
  it("reads the last few turns, whatever they were about", () => {
    const priors = [turn(["A"], 0), turn(["B"], 1), turn(["C"], 2), turn(["D"], 3)];
    const selected = selectPriorTurns({ sources: ["Z"] }, priors);

    expect(selected.map((t) => t.answer)).toEqual(["answer 1", "answer 2", "answer 3"]);
  });

  it("also reads an earlier turn that touched the same document", () => {
    // The turn that can contradict this one is the one that used the same
    // document, however long ago it was. Four turns, so the one in question
    // is outside the recency window and is only in the running because it
    // shares a document.
    const priors = [
      turn(["Contract A"], 0),
      turn(["Contract B"], 1),
      turn(["Contract C"], 2),
      turn(["Contract D"], 3),
    ];
    const selected = selectPriorTurns({ sources: ["Contract A"] }, priors);

    expect(selected.map((t) => t.answer)).toContain("answer 0");
  });

  it("leaves out an earlier turn about other documents", () => {
    // Four turns, so the first one is outside the recency window: it is only
    // in the running if it touched a document this turn also touched.
    const priors = [
      turn(["Contract A"], 0),
      turn(["Contract B"], 1),
      turn(["Contract C"], 2),
      turn(["Contract D"], 3),
    ];
    const selected = selectPriorTurns({ sources: ["Contract Z"] }, priors);

    expect(selected.map((t) => t.answer)).not.toContain("answer 0");
  });

  it("reads the turns in the order they happened", () => {
    const priors = [turn(["A"], 0), turn(["B"], 1), turn(["C"], 2), turn(["D"], 3)];
    const selected = selectPriorTurns({ sources: ["A"] }, priors);

    const answers = selected.map((t) => t.answer);
    expect(answers).toEqual([...answers].sort());
  });

  it("never reads more than the cap", () => {
    // Every turn touched the same document, so the overlap rule would pick them
    // all. The cap is what keeps the prompt a page long.
    const priors = Array.from({ length: 30 }, (_, index) => turn(["A"], index));
    const selected = selectPriorTurns({ sources: ["A"] }, priors);

    expect(selected.length).toBe(REFLECTION_MAX_PRIOR_TURNS);
    // The recent turns are the ones that are kept.
    expect(selected.map((t) => t.answer)).toContain(`answer ${priors.length - 1}`);
  });

  it("reads nothing when there is nothing to read", () => {
    expect(selectPriorTurns({ sources: ["A"] }, [])).toEqual([]);
  });

  it("keeps the recent turns even when they share no document", () => {
    const priors = Array.from({ length: REFLECTION_RECENT_TURNS }, (_, index) =>
      turn([`Doc ${index}`], index),
    );
    const selected = selectPriorTurns({ sources: ["Unrelated"] }, priors);

    expect(selected.length).toBe(REFLECTION_RECENT_TURNS);
  });
});

describe("reading the conversation's earlier turns", () => {
  it("joins each question to its answer", () => {
    const transcript = [
      { role: "user", query_id: "q1", content: "What is the price?" },
      { role: "assistant", query_id: "q1", content: "It is ten." },
    ];

    expect(priorTurnsFrom(transcript)).toEqual([
      { queryId: "q1", query: "What is the price?", answer: "It is ten.", sources: [] },
    ]);
  });

  it("reads the documents each turn retrieved", () => {
    const transcript = [
      { role: "user", query_id: "q1", content: "What is the price?" },
      {
        role: "assistant",
        query_id: "q1",
        content: "It is ten.",
        trace: {
          steps: [
            {
              kind: "retrieve",
              retrieved: { count: 1, sources: [{ title: "Contract A" }] },
            },
          ],
        },
      },
    ];

    expect(priorTurnsFrom(transcript)[0]?.sources).toEqual(["Contract A"]);
  });

  it("reads a transcript saved before the trace existed", () => {
    // No trace at all: the turn still counts, it just retrieved nothing.
    const transcript = [
      { role: "user", query_id: "q1", content: "What is the price?" },
      { role: "assistant", query_id: "q1", content: "It is ten." },
    ];

    expect(priorTurnsFrom(transcript)[0]?.sources).toEqual([]);
  });

  it("reads nothing out of a transcript that is not one", () => {
    expect(priorTurnsFrom([null, 42, "nope"])).toEqual([]);
  });
});

describe("the reflection's verdict", () => {
  it("reads the verdict the model gave", () => {
    const reflection = parseReflection('{"verdict":"revise","issues":["too terse"]}');

    expect(reflection?.verdict).toBe("revise");
    expect(reflection?.issues).toEqual(["too terse"]);
  });

  it("reads a verdict the model wrote without the JSON", () => {
    const reflection = parseReflection('verdict: "unsupported" because the source does not say so');

    expect(reflection?.verdict).toBe("unsupported");
  });

  it("does not care how the model spelled the verdict", () => {
    expect(parseReflection('{"verdict":"OK"}')?.verdict).toBe("ok");
  });

  it("has no verdict when the model said something else", () => {
    // A guess about what the model meant would be worse than nothing.
    expect(parseReflection('{"verdict":"maybe"}')).toBeNull();
    expect(parseReflection("I could not decide")).toBeNull();
  });

  it("keeps the revised answer that came with the verdict", () => {
    const reflection = parseReflection(
      '{"verdict":"revise","issues":[],"revised_answer":"A better answer."}',
    );

    expect(reflection?.revised_answer).toBe("A better answer.");
  });
});

describe("the reflection stage", () => {
  const priors = [turn(["Contract A"], 0)];

  it("asks the cheap model and records the verdict", async () => {
    const { bodies } = stubModel('{"verdict":"unsupported","issues":["no source says so"]}');
    const { steps, recorder: rec } = recorder();

    const reflection = await runReflection({
      endpoint: EP,
      query: "Is the price ten?",
      answer: "It is ten.",
      sources: ["Contract A"],
      priorTurns: priors,
      recorder: rec,
    });

    expect(reflection?.verdict).toBe("unsupported");
    expect(steps).toHaveLength(1);
    expect(steps[0]?.kind).toBe("reflect");
    expect(steps[0]?.verdict).toBe("unsupported");
    expect(steps[0]?.issues).toEqual(["no source says so"]);
    // The cheap model judges: the capable one wrote the answer.
    expect(JSON.parse(bodies[0] ?? "{}").model).toBe("base-model");
  });

  it("keeps a revised answer as an alternative, never as the answer", async () => {
    stubModel('{"verdict":"revise","issues":[],"revised_answer":"A better answer."}');
    const { steps, recorder: rec } = recorder();

    const reflection = await runReflection({
      endpoint: EP,
      query: "Is the price ten?",
      answer: "It is ten.",
      sources: ["Contract A"],
      priorTurns: priors,
      recorder: rec,
    });

    expect(reflection?.revised_answer).toBe("A better answer.");
    // The step carries it beside the verdict; the answer that was streamed is
    // untouched.
    expect(steps[0]?.revised_answer).toBe("A better answer.");
  });

  it("spends no call on a first turn", async () => {
    const { bodies } = stubModel('{"verdict":"ok"}');

    const reflection = await runReflection({
      endpoint: EP,
      query: "Is the price ten?",
      answer: "It is ten.",
      sources: [],
      priorTurns: [],
    });

    expect(reflection).toBeNull();
    expect(bodies).toHaveLength(0);
  });

  it("records nothing when the model did not answer in the agreed shape", async () => {
    stubModel("I think the answer looks fine.");
    const { steps, recorder: rec } = recorder();

    const reflection = await runReflection({
      endpoint: EP,
      query: "Is the price ten?",
      answer: "It is ten.",
      sources: ["Contract A"],
      priorTurns: priors,
      recorder: rec,
    });

    expect(reflection).toBeNull();
    // A step that claimed the answer was fine would be a lie.
    expect(steps).toHaveLength(0);
  });

  it("costs the turn its reflection and nothing else when the model refuses", async () => {
    const original = globalThis.fetch;
    globalThis.fetch = fetchStub(async () => new Response("gateway", { status: 500 }));
    restore = () => {
      globalThis.fetch = original;
    };
    const { steps, recorder: rec } = recorder();

    const reflection = await runReflection({
      endpoint: EP,
      query: "Is the price ten?",
      answer: "It is ten.",
      sources: ["Contract A"],
      priorTurns: priors,
      recorder: rec,
    });

    expect(reflection).toBeNull();
    expect(steps).toHaveLength(0);
  });
});

/**
 * The recall tool answers from the conversation, and searches nothing.
 *
 * This is the tool the reported defect needed: "impaginali come 3 prodotti" asked
 * for the packages the turn before had listed to be laid out as three products.
 * The system searched the dataset and returned three unrelated rows instead.
 *
 * Three things are pinned here, and each is a way the defect could come back:
 * no retrieval happens at all, the earlier answer reaches the prompt whole, and
 * the transcript is read as the asking user — never by conversation id alone.
 */
import { describe, expect, it } from "bun:test";
import { recallTool } from "../../src/application/chat/pipeline/tools/recall";
import type { AgentDecision } from "../../src/application/agents/agent-service";
import { getMessages } from "../../src/domain/locales";
import type { Locale } from "../../src/domain/locales/types";
import { makeService } from "./support/chat-turn-harness";

const ENDPOINT = {
  url: "http://model.test/v1/chat/completions",
  apiKey: "test-key",
  model: "test-model",
  provider: "local",
};

const PACKAGES_ANSWER =
  'Enviria offre tre pacchetti: Solo, Team e Large.\n\n```display_payload\n{"type":"table","objects":[{"name":"Solo","_REF_ID":"ref_0"}]}\n```';

/** The transcript as the store keeps it: a question, then its answer. */
function transcript(answer = PACKAGES_ANSWER) {
  return [
    { role: "user", query_id: "q1", content: "elenca i pacchetti di enviria" },
    {
      role: "assistant",
      query_id: "q1",
      content: answer,
      trace: { steps: [{ kind: "retrieve", retrieved: { sources: [{ title: "Listino.pdf" }] } }] },
    },
  ];
}

interface RunOptions {
  query: string;
  locale?: Locale;
  decision?: AgentDecision;
  votes?: Record<string, number>;
  history?: unknown[];
}

async function runTool(options: RunOptions) {
  const reads: Array<{ userId: string; conversationId: string }> = [];
  const frames: Array<{ type?: string; text?: string }> = [];
  const { service, calls } = makeService({
    loadTree: async (userId: string, conversationId: string) => {
      reads.push({ userId, conversationId });
      return (options.history ?? transcript()) as never;
    },
    feedbackForConversation: async () => options.votes ?? {},
  });

  const outcome = await recallTool({
    service,
    decision: options.decision ?? { tool: "recall", reasoning: "", fallback: false },
    emit: (frame) => {
      const { type, payload } = frame as { type?: string; payload?: { text?: string } };
      frames.push({ type, text: payload?.text });
    },
    userId: "guest-fp",
    conversationId: "conv-1",
    queryId: "q2",
    query: options.query,
    searchQuery: options.query,
    collectionNames: ["Docs"],
    locale: options.locale ?? "it",
    messages: getMessages(options.locale ?? "it"),
    settings: {},
    baseEndpoint: ENDPOINT,
  });

  return { outcome, calls, reads, frames };
}

describe("the recall tool", () => {
  it("searches nothing at all", async () => {
    const { calls } = await runTool({ query: "impaginali come 3 prodotti" });

    expect(calls.searched).toEqual([]);
    expect(calls.aggregated).toEqual([]);
    expect(calls.paginated).toEqual([]);
  });

  it("puts the earlier answer in the turn's context, payload and all", async () => {
    const { outcome } = await runTool({ query: "impaginali come 3 prodotti" });

    expect(outcome.extraContext).toContain("Solo, Team e Large");
    expect(outcome.extraContext).toContain("_REF_ID");
    expect(outcome.extraContext).toContain("Listino.pdf");
  });

  it("contributes no records of its own", async () => {
    const { outcome } = await runTool({ query: "impaginali come 3 prodotti" });

    expect(outcome.envRecords).toEqual([]);
    expect(outcome.webResults).toEqual([]);
  });

  it("reads the transcript as the asking user, in their conversation", async () => {
    const { reads } = await runTool({ query: "impaginali come 3 prodotti" });

    expect(reads).toEqual([{ userId: "guest-fp", conversationId: "conv-1" }]);
  });

  it("says what it is doing in the reader's language", async () => {
    const { frames } = await runTool({ query: "impaginali come 3 prodotti", locale: "it" });

    const status = frames.find((frame) => frame.type === "status");
    expect(status?.text).toBe(getMessages("it").chat.statusRecalling);
  });

  it("says how many turns it read", async () => {
    const { outcome } = await runTool({ query: "impaginali come 3 prodotti" });

    expect(outcome.toolMessage).toBe(
      getMessages("it").chat.reasoningRecalled.replace("{turns}", "1"),
    );
  });
});

describe("what the reader asked for", () => {
  it("names the display when the request is a transform", async () => {
    const { outcome } = await runTool({
      query: "impaginali come 3 prodotti",
      decision: {
        tool: "recall",
        displayHint: "ecommerce",
        reasoning: "",
        fallback: false,
      },
    });

    expect(outcome.extraContext).toContain("ecommerce");
    expect(outcome.extraContext).toContain("display_payload");
  });

  it("asks for prose when the request re-interrogates what was said", async () => {
    const { outcome } = await runTool({ query: "qual era il prezzo del Team?" });

    expect(outcome.extraContext).toContain("ONLY");
    expect(outcome.extraContext).not.toContain("ecommerce");
  });

  it("marks an answer the reader rejected", async () => {
    const { outcome } = await runTool({
      query: "impaginali come 3 prodotti",
      votes: { q1: 0 },
    });

    expect(outcome.extraContext?.toLowerCase()).toContain("unhelpful");
  });
});

describe("a conversation with nothing to recall", () => {
  it("still searches nothing, and says there is nothing to answer from", async () => {
    const { outcome, calls } = await runTool({
      query: "impaginali come 3 prodotti",
      history: [],
    });

    expect(calls.searched).toEqual([]);
    expect(outcome.extraContext?.toLowerCase()).toContain("nothing");
    expect(outcome.extraContext?.toLowerCase()).toContain("offer to search");
  });

  it("reports that it read no turns", async () => {
    const { outcome } = await runTool({ query: "impaginali come 3 prodotti", history: [] });

    expect(outcome.toolMessage).toBe(
      getMessages("it").chat.reasoningRecalled.replace("{turns}", "0"),
    );
  });
});

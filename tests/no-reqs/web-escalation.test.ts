/**
 * web-escalation.test.ts — the second route: from the corpus to the web.
 *
 * The corpus is the tenant's own answer, and a question about the outside
 * world is not in it. So the corpus is tried first, and a turn whose corpus
 * came back empty looks on the web rather than answering "no documents
 * found" — without the reader having to ask for the internet a second time.
 *
 * Three seams are under test: the domain policy (what earns the second route),
 * the walk (it runs the branch as a path of the graph and merges the two
 * contexts), and the tool stage (the corpus's emptiness is not reported when
 * the web is about to answer instead).
 */

import { describe, expect, it } from "bun:test";
import { reportsCorpusEmptiness, shouldEscalateToWeb } from "../../src/domain/web/web-escalation";
import {
  runTraversal,
  type EscalationStage,
  type TraversalDecider,
} from "../../src/application/chat/pipeline/traversal-stage";
import {
  builtinToolDispatch,
  runToolStage,
  type ToolDispatch,
} from "../../src/application/chat/pipeline/tool-stage";
import { runChatTurn } from "../../src/application/chat/chat-turn";
import type { AgentDecision } from "../../src/application/agents/agent-service";
import type { ToolRunResult } from "../../src/application/chat/pipeline/tool-run";
import type { ToolName } from "../../src/domain/graph/tool-registry";
import type { PresetGraph } from "../../src/domain/graph/preset-validation";
import { getMessages } from "../../src/domain/locales";
import {
  chunkText,
  frameRecorder,
  makeQuotaStore,
  makeService,
  noAccount,
  noPresets,
  payloadOf,
  promptOf,
  ROUTING_MARKER,
  sseBody,
} from "./support/chat-turn-harness";

/** A question about the outside world: nothing about it is in the documents. */
const OUTSIDE = "chi ha vinto la partita ieri?";
/** A question about the tenant's own business: the documents hold it. */
const INSIDE = "quanti clienti abbiamo?";

describe("the escalation policy", () => {
  it("looks on the web when the corpus found nothing about an outside question", () => {
    expect(shouldEscalateToWeb({ question: OUTSIDE, tool: "query", records: 0 })).toBe(true);
  });

  it("stays with the documents when the question is the tenant's own business", () => {
    expect(shouldEscalateToWeb({ question: INSIDE, tool: "query", records: 0 })).toBe(false);
  });

  it("stays with the documents when the corpus found something", () => {
    expect(shouldEscalateToWeb({ question: OUTSIDE, tool: "query", records: 3 })).toBe(false);
  });

  it("does not escalate a route that is not the corpus", () => {
    expect(shouldEscalateToWeb({ question: OUTSIDE, tool: "silkode", records: 0 })).toBe(false);
    expect(shouldEscalateToWeb({ question: OUTSIDE, tool: "web_search", records: 0 })).toBe(false);
    expect(shouldEscalateToWeb({ question: OUTSIDE, tool: "text_response", records: 0 })).toBe(
      false,
    );
  });

  it("looks on the web when the reader named the internet", () => {
    expect(
      shouldEscalateToWeb({
        question: "cerca online il prezzo del bitcoin",
        tool: "query",
        records: 0,
      }),
    ).toBe(true);
  });
});

describe("what the answer is told about the corpus's emptiness", () => {
  it("does not report it when the web is about to answer instead", () => {
    expect(reportsCorpusEmptiness({ question: OUTSIDE, tool: "query", webAvailable: true })).toBe(
      false,
    );
  });

  it("reports it for a question about the tenant's own business", () => {
    expect(reportsCorpusEmptiness({ question: INSIDE, tool: "query", webAvailable: true })).toBe(
      true,
    );
  });

  it("reports it when there is no web to look on", () => {
    expect(reportsCorpusEmptiness({ question: OUTSIDE, tool: "query", webAvailable: false })).toBe(
      true,
    );
  });

  it("says nothing about a tool that is not the corpus", () => {
    expect(reportsCorpusEmptiness({ question: OUTSIDE, tool: "silkode", webAvailable: true })).toBe(
      true,
    );
  });
});

const node = (id: string, isBranch: boolean) => ({
  id,
  name: id,
  description: null,
  instruction: null,
  is_branch: isBranch,
  is_root: id === "root",
});

const graphOf = (
  nodes: Record<string, ReturnType<typeof node>>,
  edges: [string, string][],
): PresetGraph => ({ nodes, edges });

/** root → { query, web_search }, each tool → its own answer leaf. */
const twoRoutes = graphOf(
  {
    root: node("root", true),
    query: node("query", true),
    web_search: node("web_search", true),
    query_text_response: node("query_text_response", false),
    web_search_text_response: node("web_search_text_response", false),
  },
  [
    ["root", "query"],
    ["root", "web_search"],
    ["query", "query_text_response"],
    ["web_search", "web_search_text_response"],
  ],
);

/** root → query → its answer leaf: the web is not on offer. */
const corpusOnly = graphOf(
  {
    root: node("root", true),
    query: node("query", true),
    query_text_response: node("query_text_response", false),
  },
  [
    ["root", "query"],
    ["query", "query_text_response"],
  ],
);

const ALL_TOOLS: ToolName[] = ["text_response", "query", "web_search"];

const decideQuery: TraversalDecider = async () => ({
  decision: { tool: "query", reasoning: "chose query", fallback: false },
  reasoning: "chose query",
});

const partsOf = (tool: string) => ({
  instruction: "",
  identity: "",
  agent: "",
  language: "",
  context: `context of ${tool}`,
  summary: "",
  extra: "",
  text: `context of ${tool}`,
});

const okRun = (tool: ToolName, records: number): ToolRunResult => ({
  completed: true,
  envRecords: Array.from({ length: records }, (_, index) => ({
    id: `${tool}-${index}`,
    collection: "c",
    text: `${tool} record`,
  })),
  webResults: [],
  webSearchError: "",
  toolMessage: `ran ${tool}`,
  systemParts: partsOf(tool),
});

/** The escalation the turn asks for: the web, in the reader's words. */
const toWeb: EscalationStage = (request) =>
  request.records === 0
    ? { tool: "web_search", reasoning: "the documents had nothing about it" }
    : undefined;

const edgeRecorder = () => {
  const edges: { from: string; to: string; reasoning: string }[] = [];
  return {
    edges,
    sendEdge: (from: string, to: string, reasoning: string) => {
      edges.push({ from, to, reasoning });
    },
  };
};

describe("the walk — the second route", () => {
  it("runs the web when the corpus came back empty", async () => {
    const ran: ToolName[] = [];
    const { sendEdge } = edgeRecorder();

    const result = await runTraversal({
      graph: twoRoutes,
      rootId: "root",
      availableTools: ALL_TOOLS,
      decide: decideQuery,
      runTool: async (decision) => {
        ran.push(decision.tool);
        return okRun(decision.tool, decision.tool === "query" ? 0 : 2);
      },
      sendEdge,
      sendThinking: () => {},
      escalate: toWeb,
    });

    expect(ran).toEqual(["query", "web_search"]);
    expect(result.hops).toBe(2);
    // The answer is written over both contexts: the corpus and the pages.
    expect(result.systemParts.map((parts) => parts.context)).toEqual([
      "context of query",
      "context of web_search",
    ]);
    // The turn ended on the route that answered.
    expect(result.decision.tool).toBe("web_search");
    expect(result.answeredNodeId).toBe("web_search_text_response");
  });

  it("branches from the node that offers the second tool", async () => {
    const { edges, sendEdge } = edgeRecorder();

    await runTraversal({
      graph: twoRoutes,
      rootId: "root",
      availableTools: ALL_TOOLS,
      decide: decideQuery,
      runTool: async (decision) => okRun(decision.tool, 0),
      sendEdge,
      sendThinking: () => {},
      escalate: toWeb,
    });

    expect(edges.map((edge) => `${edge.from}->${edge.to}`)).toEqual([
      "root->query",
      "root->web_search",
      "web_search->web_search_text_response",
    ]);
  });

  it("stays with the corpus when it found something", async () => {
    const ran: ToolName[] = [];

    const result = await runTraversal({
      graph: twoRoutes,
      rootId: "root",
      availableTools: ALL_TOOLS,
      decide: decideQuery,
      runTool: async (decision) => {
        ran.push(decision.tool);
        return okRun(decision.tool, 3);
      },
      sendEdge: edgeRecorder().sendEdge,
      sendThinking: () => {},
      escalate: toWeb,
    });

    expect(ran).toEqual(["query"]);
    expect(result.hops).toBe(1);
  });

  it("does not run a route the graph does not offer", async () => {
    const ran: ToolName[] = [];

    const result = await runTraversal({
      graph: corpusOnly,
      rootId: "root",
      availableTools: ALL_TOOLS,
      decide: decideQuery,
      runTool: async (decision) => {
        ran.push(decision.tool);
        return okRun(decision.tool, 0);
      },
      sendEdge: edgeRecorder().sendEdge,
      sendThinking: () => {},
      escalate: toWeb,
    });

    expect(ran).toEqual(["query"]);
    expect(result.hops).toBe(1);
    expect(result.answeredNodeId).toBe("query_text_response");
  });

  it("keeps the corpus's answer when the second route fails", async () => {
    const result = await runTraversal({
      graph: twoRoutes,
      rootId: "root",
      availableTools: ALL_TOOLS,
      decide: decideQuery,
      runTool: async (decision) =>
        decision.tool === "web_search"
          ? {
              completed: false,
              failure: { tool: "web_search", error: "no engine", recovered: false },
            }
          : okRun(decision.tool, 0),
      sendEdge: edgeRecorder().sendEdge,
      sendThinking: () => {},
      escalate: toWeb,
    });

    expect(result.completed).toBe(true);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]?.tool).toBe("web_search");
  });
});

const ENDPOINT = { url: "", apiKey: "test-key", model: "test-model", provider: "local" };

const DECISION: AgentDecision = {
  tool: "query",
  reasoning: "",
  fallback: false,
};

/** Run the tool stage with a query tool that found nothing. */
async function stageWith(query: string, webSearch: boolean) {
  const dispatch: ToolDispatch = {
    ...builtinToolDispatch,
    query: async () => ({
      envRecords: [],
      webResults: [],
      webSearchError: "",
      toolMessage: "found nothing",
    }),
  };
  const { service } = makeService();

  const result = await runToolStage({
    service,
    decision: DECISION,
    emit: () => {},
    sendThinking: () => {},
    userId: "guest-fp",
    conversationId: "c",
    queryId: "q",
    query,
    searchQuery: query,
    collectionNames: ["Docs"],
    locale: "en",
    messages: getMessages("en"),
    webSearch,
    agentPersona: {},
    complexEndpoint: ENDPOINT,
    baseEndpoint: ENDPOINT,
    settings: {},
    toolDispatch: dispatch,
  });

  return result;
}

describe("the prompt — the corpus's emptiness", () => {
  it("is not reported when the web is about to answer instead", async () => {
    const result = await stageWith(OUTSIDE, true);
    expect(result.completed).toBe(true);
    const context = result.completed && "systemParts" in result ? result.systemParts.context : "";
    expect(context).not.toContain("No matching documents were found");
  });

  it("is reported for a question about the tenant's own business", async () => {
    const result = await stageWith(INSIDE, true);
    const context = result.completed && "systemParts" in result ? result.systemParts.context : "";
    expect(context).toContain("No matching documents were found");
  });

  it("is reported when there is no web to look on", async () => {
    const result = await stageWith(OUTSIDE, false);
    const context = result.completed && "systemParts" in result ? result.systemParts.context : "";
    expect(context).toContain("No matching documents were found");
  });
});

/**
 * The whole turn, from the socket message to the streamed answer.
 *
 * The seams above prove that the policy, the walk and the prompt each do
 * their part. This one proves that the parts are joined: a question about the
 * outside world, a corpus with nothing to say, a reader who never asked for
 * the internet — and the answer is written over the pages, in the reader's
 * language, without the knowledge base claiming to be empty.
 */
describe("the turn, end to end", () => {
  const WS = { data: { request: { headers: new Headers({ "x-forwarded-for": "203.0.113.7" }) } } };

  /** The engine answers with one page; the model answers the router and the reader. */
  function stubEverything(): { urls: string[]; bodies: string[]; restore: () => void } {
    const urls: string[] = [];
    const bodies: string[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      urls.push(url);
      const body = typeof init?.body === "string" ? init.body : "";
      bodies.push(body);
      if (url.includes("/search?")) {
        return Response.json({
          results: [
            {
              title: "Il derby",
              url: "https://news.test/derby",
              content: "Il Milan ha vinto 2-1.",
            },
          ],
        });
      }
      if (body.includes('"stream":true')) {
        return new Response(sseBody(["Il Milan ha vinto 2-1."]), {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }
      if (promptOf(body).includes(ROUTING_MARKER)) {
        // The corpus is tried first: the router cannot know yet that the
        // documents have nothing to say.
        return Response.json({
          choices: [{ message: { content: JSON.stringify({ tool: "query" }) } }],
        });
      }
      return Response.json({ choices: [{ message: { content: "{}" } }] });
    }) as typeof fetch;
    return {
      urls,
      bodies,
      restore: () => {
        globalThis.fetch = original;
      },
    };
  }

  /** The engine's credential, as the deployment configures it. */
  async function withEngine(run: () => Promise<void>): Promise<void> {
    const previous = {
      url: process.env.SEARXNG_URL,
      user: process.env.SEARXNG_USER,
      password: process.env.SEARXNG_PASSWORD,
    };
    process.env.SEARXNG_URL = "http://engine.test";
    process.env.SEARXNG_USER = "engine";
    process.env.SEARXNG_PASSWORD = "engine";
    const restore = (name: string, value: string | undefined): void => {
      if (value === undefined) {
        delete process.env[name];
        return;
      }
      process.env[name] = value;
    };
    try {
      await run();
    } finally {
      restore("SEARXNG_URL", previous.url);
      restore("SEARXNG_USER", previous.user);
      restore("SEARXNG_PASSWORD", previous.password);
    }
  }

  /** The edges a turn emitted, in order, as "from->to". */
  function edgesOf(rec: { frames: Record<string, unknown>[] }): string[] {
    return rec.frames
      .filter((frame) => frame.type === "edge")
      .map((frame) => {
        const payload = payloadOf(frame);
        return `${String(payload.from)}->${String(payload.to)}`;
      });
  }

  /** One turn, on the outside question, with the engine stubbed. */
  async function runOutsideTurn(): Promise<{
    rec: ReturnType<typeof frameRecorder>;
    stub: ReturnType<typeof stubEverything>;
    calls: ReturnType<typeof makeService>["calls"];
  }> {
    const { service, calls } = makeService({
      getTenantCollections: async () => [{ weaviate_collection_name: "Visible", name: "Visible" }],
    });
    const stub = stubEverything();
    const rec = frameRecorder();
    try {
      await runChatTurn({
        ws: WS,
        send: rec.send,
        data: {
          user_id: "guest-fingerprint-abc",
          conversation_id: "conv-1",
          query_id: "q-1",
          query: OUTSIDE,
          collection_names: [],
          locale: "it",
        },
        weaviateService: service,
        quotaStore: makeQuotaStore(1),
        accountStatus: noAccount,
        presetLookup: noPresets,
        embedQuery: async () => undefined,
      });
    } finally {
      stub.restore();
    }
    return { rec, stub, calls };
  }

  it("answers an outside question from the pages when the documents had nothing", async () => {
    await withEngine(async () => {
      const { rec, stub, calls } = await runOutsideTurn();

      // The corpus was tried and came back empty, and the turn went on to the
      // web from the node that offers it.
      expect(calls.searched.length).toBeGreaterThan(0);
      expect(edgesOf(rec)).toEqual([
        "root->query",
        "root->web_search",
        "web_search->web_search_text_response",
      ]);

      // The engine was asked, and the answer was written over the page.
      expect(stub.urls.some((url) => url.includes("/search?"))).toBe(true);
      const answerCall = stub.bodies.find((body) => body.includes('"stream":true')) ?? "";
      expect(answerCall).toContain("WEB RESULT #1");
      expect(answerCall).toContain("Il derby");

      // The knowledge base did not claim to be empty: the pages are answering.
      expect(answerCall).not.toContain("No matching documents were found");

      // The turn is filed on the route that answered.
      const saved = calls.saved[calls.saved.length - 1];
      const tree = saved?.[4];
      const last = Array.isArray(tree) ? tree[tree.length - 1] : undefined;
      expect((last as { tool_node?: string } | undefined)?.tool_node).toBe(
        "web_search_text_response",
      );
    });
  });

  it("says why it went to the web, in the reader's language", async () => {
    await withEngine(async () => {
      const { rec } = await runOutsideTurn();

      // The reasoning panel reads the sentence the branch carries: the Italian
      // one, because the interface is Italian.
      const reasons = rec.frames
        .filter(
          (frame) =>
            frame.type === "text" &&
            (payloadOf(frame).metadata as { reasoning?: boolean } | undefined)?.reasoning === true,
        )
        .map((frame) => chunkText(frame))
        .join("\n");
      expect(reasons).toContain("I documenti non ne dicevano niente");
    });
  });
});

/**
 * The routing gate for live business records, at the decision that got it wrong.
 *
 * "elenca tutti i clienti" used to reach the sampled router, which sent it to a
 * document search. With ERP registered, the rule decides the hop without a
 * model call — and only for unambiguous shapes: document wording, write
 * verbs, a disabled tool, or a turn recovering from a failed silkode hop all
 * stay with the router. Recall keeps priority: a follow-up is about what was
 * already said, not about new records.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { decideIntent } from "../../src/application/agents/agent-service";
import type { ToolName } from "../../src/domain/graph/tool-registry";
import type { Locale } from "../../src/domain/locales/types";
import { fetchStub } from "./support/fetch-stub";

const ENDPOINT = {
  url: "http://model.test/v1/chat/completions",
  apiKey: "test-key",
  model: "test-model",
  provider: "local",
};

const HISTORY = "user: elenca i pacchetti di enviria\nassistant: Solo, Team e Large.";

let asked = 0;
let restore: () => void = () => {};

/** A router that answers "query" when it is asked at all. */
function stubRouter(): void {
  const original = globalThis.fetch;
  asked = 0;
  globalThis.fetch = fetchStub(async () => {
    asked += 1;
    return Response.json({ choices: [{ message: { content: '{"tool":"query"}' } }] });
  });
  restore = () => {
    globalThis.fetch = original;
  };
}

afterEach(() => {
  restore();
  restore = () => {};
});

interface RouteOpts {
  erp?: boolean;
  locale?: Locale;
  hasPriorTurns?: boolean;
  recoveringFrom?: string;
  presetTools?: ToolName[];
}

async function route(query: string, opts: RouteOpts = {}) {
  stubRouter();
  return decideIntent(query, true, opts.hasPriorTurns ? HISTORY : "", ENDPOINT, {
    erp: opts.erp ?? true,
    locale: opts.locale ?? "en",
    hasPriorTurns: opts.hasPriorTurns ?? false,
    ...(opts.recoveringFrom ? { recoveringFrom: opts.recoveringFrom } : {}),
    ...(opts.presetTools ? { presetTools: opts.presetTools } : {}),
  });
}

describe("the reported turn", () => {
  it("goes to silkode without asking the model", async () => {
    const decision = await route("elenca tutti i clienti", { locale: "it" });

    expect(decision.tool).toBe("silkode");
    expect(asked).toBe(0);
  });

  it("says a rule decided, in a key the flow view can localize", async () => {
    const decision = await route("elenca tutti i clienti", { locale: "it" });

    expect(decision.reasoningKey).toBe("ruleFired");
    expect(decision.fallback).toBe(false);
  });

  it("does the same in English", async () => {
    const decision = await route("list all the clients");

    expect(decision.tool).toBe("silkode");
    expect(asked).toBe(0);
  });
});

describe("the gate claims unambiguous ERP shapes", () => {
  it.each([
    "mostra i lead in silkode",
    "what does the CRM say about Acme",
    "i lead più caldi",
    "quante fatture abbiamo",
    "show the products",
    // A chart of records is a listing: the read draws the very rows it reads,
    // so the chart is drawn from the live records and not from the documents.
    "grafico dei lead",
  ])("routes %s to silkode without a model call", async (question) => {
    const decision = await route(question);

    expect(decision.tool).toBe("silkode");
    expect(asked).toBe(0);
  });
});

describe("the gate leaves ambiguous shapes to the router", () => {
  it.each(["elenca tutti i documenti sui clienti", "aggiungi un lead", "che tempo fa oggi"])(
    "asks the model for %s",
    async (question) => {
      const decision = await route(question);

      expect(asked).toBeGreaterThan(0);
      expect(decision.tool).toBe("query");
    },
  );

  it("never fires without ERP registered", async () => {
    const decision = await route("elenca tutti i clienti", { erp: false, locale: "it" });

    expect(asked).toBeGreaterThan(0);
    expect(decision.tool).not.toBe("silkode");
  });

  it("never fires when the preset withholds silkode", async () => {
    const decision = await route("list all the clients", {
      presetTools: ["query", "text_response"],
    });

    expect(asked).toBeGreaterThan(0);
    expect(decision.tool).not.toBe("silkode");
  });

  it("does not force a failed silkode hop again", async () => {
    const decision = await route("list all the clients", { recoveringFrom: "silkode" });

    expect(asked).toBeGreaterThan(0);
    expect(decision.tool).not.toBe("silkode");
  });

  it("still fires when recovering from a different tool", async () => {
    const decision = await route("list all the clients", { recoveringFrom: "query" });

    expect(decision.tool).toBe("silkode");
    expect(asked).toBe(0);
  });
});

describe("recall keeps priority over the gate", () => {
  it("a follow-up about the previous answer goes to recall", async () => {
    const decision = await route("impaginali come 3 prodotti", {
      locale: "it",
      hasPriorTurns: true,
    });

    expect(decision.tool).toBe("recall");
    expect(asked).toBe(0);
  });
});

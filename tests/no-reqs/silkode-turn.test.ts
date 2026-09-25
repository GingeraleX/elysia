import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { ErpSettings } from "@enviria/contracts";
import { runChatTurn } from "../../src/application/chat/chat-turn";
import { builtinToolDispatch } from "../../src/application/chat/pipeline/tool-stage";
import { createSilkodeTool } from "../../src/application/chat/pipeline/tools/silkode";
import type { ProposeWriteInput } from "../../src/application/erp/erp-approval-service";
import type { PendingWriteRecord } from "../../src/infrastructure/weaviate/erp-pending-write";
import type { CallerScope } from "../../src/application/tenancy/caller-scope";
import { defaultBackendConfig, defaultFrontendConfig } from "../../src/domain/config/defaults";
import type { ErpReadQuery, ErpReader } from "../../src/domain/erp/erp-reader";
import { getMessages } from "../../src/domain/locales";
import {
  chunkText,
  frameRecorder,
  makeQuotaStore,
  makeService,
  muteLogs,
  noPresets,
  stubRouter,
} from "./support/chat-turn-harness";

/** The answer the reader sees: the streamed text frames, joined. */
function answerTextOf(frames: Record<string, unknown>[]): string {
  return frames
    .filter((f) => f.type === "text" && typeof f.stream_id === "string" && f.stream_end !== true)
    .map((f) => chunkText(f))
    .join("");
}

const caller: CallerScope = {
  authenticated: true,
  guest: false,
  userId: "sales-user",
  tenantId: "tenant-1",
  role: "MEMBER",
  status: "APPROVED",
  isOwner: false,
  actingForOther: false,
};
const settings: ErpSettings = {
  defaultConnectionId: "demo",
  connections: [
    {
      id: "demo",
      name: "Demo",
      provider: "odoo",
      enabled: true,
      endpoint: "http://odoo:8069",
      database: "tenant_demo",
      host: "demo.silkode.it",
      companyIds: [1],
      limit: 10,
      models: ["crm.lead", "sale.order"],
      credentials: [
        { id: "sales", name: "Sales", apiKey: "private-erp-test-key", userIds: [caller.userId] },
      ],
    },
  ],
};
let unmute = () => {};
let restore = () => {};
beforeEach(() => {
  unmute = muteLogs();
});
afterEach(() => {
  restore();
  unmute();
});

async function turn(
  viewer: CallerScope | undefined,
  userId = viewer?.userId ?? "guest-fingerprint",
  evidence?: { query: ErpReadQuery; records: Record<string, unknown>[] },
  question = "Show me a table of live Silkode leads",
) {
  const read: ErpReadQuery[] = [];
  const keys: string[] = [];
  const reader: ErpReader = {
    describe: async () => ({
      id: { label: "ID", type: "integer" },
      name: { label: "Name", type: "char" },
      amount_total: { label: "Total", type: "monetary" },
      partner_id: { label: "Customer", type: "many2one", relation: "res.partner" },
      x_business: { label: "Business details", type: "json" },
    }),
    identity: async () => ({ userId: 5, companyIds: [1] }),
    read: async (query) => {
      read.push(query);
      return { records: evidence?.records ?? [{ id: 42, name: "Solar installation" }] };
    },
  };
  const config = {
    backend: defaultBackendConfig("cfg", {
      settings: { ...defaultBackendConfig("cfg").settings, ERP: settings },
    }),
    frontend: defaultFrontendConfig(),
  };
  const { service } = makeService({
    getTenantConfigs: async () => [{ uuid: "cfg", name: "Default", is_default: true }],
    getTenantConfig: async () => config,
  });
  const model = stubRouter(["Solar installation, record 42."], (offered) => ({
    tool: offered.includes("silkode") ? "silkode" : "text_response",
  }));
  restore = model.restore;
  const rec = frameRecorder();
  const result = await runChatTurn({
    ws: {},
    send: rec.send,
    data: {
      user_id: userId,
      conversation_id: "erp-conv",
      query_id: "erp-query",
      query: question,
      collection_names: [],
      locale: "en",
    },
    caller: viewer,
    weaviateService: service,
    quotaStore: makeQuotaStore(0),
    accountStatus: async (id) => ({ id, status: "APPROVED" }),
    presetLookup: noPresets,
    erpReaderFactory: (_connection, key) => {
      keys.push(key);
      return reader;
    },
    toolDispatch: {
      ...builtinToolDispatch,
      silkode: createSilkodeTool(async (prompt) =>
        prompt.includes("Catalog:")
          ? { connectionId: "demo", model: evidence?.query.model ?? "crm.lead" }
          : (evidence?.query ?? {
              model: "crm.lead",
              method: "search_read",
              domain: [],
              fields: ["id", "name"],
            }),
      ),
    },
  });
  return { read, keys, model, rec, result };
}

describe("Silkode through the chat pipeline", () => {
  it.each([
    {
      label: "arbitrary numeric and business fields",
      query: {
        model: "sale.order",
        method: "search_read",
        domain: [],
        fields: ["id", "name", "amount_total", "partner_id", "x_business"],
      } satisfies ErpReadQuery,
      records: [
        {
          id: 7193,
          name: "Solar order",
          amount_total: 9876.54,
          partner_id: [83, "Customer A"],
          x_business: { reference: "PO-418", quantities: [2, 0], approved: false },
        },
      ],
      uuids: ["silkode:demo:sale.order:7193"],
    },
    {
      label: "unnamed grouped rows",
      query: {
        model: "sale.order",
        method: "read_group",
        domain: [],
        fields: ["amount_total:sum"],
        groupBy: ["partner_id"],
      } satisfies ErpReadQuery,
      records: [
        {
          partner_id: [83, "Customer A"],
          amount_total: 9876.54,
          __count: 3,
          __domain: [["partner_id", "=", 83]],
        },
        {
          partner_id: false,
          amount_total: 4321.09,
          __count: 2,
          __domain: [["partner_id", "=", false]],
        },
      ],
      uuids: ["silkode:demo:sale.order:0", "silkode:demo:sale.order:1"],
    },
  ])(
    "renders $label once as a deterministic table, with provenance and no API key",
    async ({ query, records, uuids }) => {
      const result = await turn(caller, caller.userId, { query, records: [...records] });
      expect(result.result.completed).toBe(true);
      expect(result.read).toEqual([query]);
      expect(result.keys).toEqual(["private-erp-test-key"]);
      // The deterministic answer is finalised like any other: the stream is
      // marked ended and no error is reported.
      expect(result.rec.types()).toContain("text/end");
      expect(result.rec.types()).not.toContain("error");

      const requests = result.model.bodies.map(
        (body) =>
          JSON.parse(body) as {
            stream?: boolean;
            messages: { role: string; content: string }[];
          },
      );
      // A read is answered deterministically: the model is never asked to
      // answer, and the records are not summarised for an answer never written.
      expect(requests.filter((request) => request.stream === true)).toHaveLength(0);
      expect(
        requests.filter((request) =>
          request.messages.some((message) =>
            message.content.startsWith("Summarise the retrieved documents"),
          ),
        ),
      ).toHaveLength(0);

      // The reader sees a brief summary then exactly one table fence holding
      // the rows verbatim — the durable display that survives a reload.
      const answerText = answerTextOf(result.rec.frames);
      expect(answerText.split("```display_payload").length - 1).toBe(1);
      const match = /```display_payload\n([\s\S]*?)\n```/.exec(answerText);
      expect(match).not.toBeNull();
      const payload = JSON.parse(match?.[1] ?? "{}") as {
        type: string;
        objects: readonly unknown[];
        metadata: { collection_name: string };
      };
      expect(payload.type).toBe("table");
      expect(payload.objects).toEqual(records);
      expect(payload.metadata.collection_name).toBe("Demo / sale.order");
      expect(answerText).not.toContain("[object Object]");

      const frames = JSON.stringify(result.rec.frames);
      for (const uuid of uuids) expect(frames).toContain(uuid);
      expect(frames).toContain("Demo / sale.order");
      expect(frames).not.toContain("private-erp-test-key");
      expect(result.model.bodies.join("\n")).not.toContain("private-erp-test-key");
    },
  );

  it("routes a verified mapped caller to live ERP without indexed collections", async () => {
    const result = await turn(caller);
    expect(result.read).toHaveLength(1);
    expect(result.keys).toEqual(["private-erp-test-key"]);
    // The question names Silkode, so the rule decides the hop: the router is
    // never asked, and the turn still reaches the live read.
    expect(result.model.hops).toHaveLength(0);
    // The record reaches the reader in the deterministic table, not a prompt.
    expect(answerTextOf(result.rec.frames)).toContain("Solar installation");
    expect(JSON.stringify(result.rec.frames)).not.toContain("private-erp-test-key");
    expect(result.model.bodies.join("\n")).not.toContain("private-erp-test-key");
    expect(result.result.completed).toBe(true);
  });

  it("draws the live records as a chart when the reader asks for one", async () => {
    const result = await turn(
      caller,
      caller.userId,
      {
        query: {
          model: "sale.order",
          method: "search_read",
          domain: [],
          fields: ["id", "name", "amount_total"],
        },
        records: [
          { id: 7193, name: "Solar order", amount_total: 9876.54 },
          { id: 7194, name: "Coffee supply", amount_total: 4321.09 },
        ],
      },
      "grafico dei preventivi",
    );
    expect(result.result.completed).toBe(true);
    // The chart is a listing: the rule sends the question to the live read
    // without asking the router.
    expect(result.model.hops).toHaveLength(0);
    expect(result.read).toHaveLength(1);

    const answerText = answerTextOf(result.rec.frames);
    // One durable fence, and it is the chart: the rows are drawn, not listed.
    expect(answerText.split("```display_payload").length - 1).toBe(1);
    const payload = JSON.parse(
      /```display_payload\n([\s\S]*?)\n```/.exec(answerText)?.[1] ?? "{}",
    ) as {
      type: string;
      objects: {
        title: string;
        description: string;
        x_axis_label: string;
        y_axis_label: string;
        data: { x_labels: string[]; y_values: Record<string, number[]> };
      }[];
      metadata: { collection_name: string; return_type: string };
    };
    expect(payload.type).toBe("bar_chart");
    expect(payload.metadata.collection_name).toBe("Demo / sale.order");
    expect(payload.metadata.return_type).toBe("visualization");
    // The bar is named by the record and measured by the amount: not by the
    // row's own id, which would draw the database's numbering.
    expect(payload.objects[0]?.x_axis_label).toBe("name");
    expect(payload.objects[0]?.y_axis_label).toBe("amount_total");
    // The sentence under the title is written in the reader's language.
    expect(payload.objects[0]?.description).toBe(
      getMessages("en")
        .chart.measureByLabel.replace("{value}", "amount_total")
        .replace("{label}", "name")
        .replace("{collection}", "Demo / sale.order"),
    );
    expect(payload.objects[0]?.data.x_labels).toEqual(["Solar order", "Coffee supply"]);
    expect(payload.objects[0]?.data.y_values["amount_total"]).toEqual([9876.54, 4321.09]);
  });

  it("falls back to the rows when the records cannot be drawn", async () => {
    const result = await turn(
      caller,
      caller.userId,
      {
        query: {
          model: "sale.order",
          method: "search_read",
          domain: [],
          fields: ["id", "name"],
        },
        // Neither a measure nor a kind: a chart of these rows would say
        // nothing, so the rows are shown instead.
        records: [{ id: 7193, name: "Solar order" }],
      },
      "grafico dei preventivi",
    );
    const answerText = answerTextOf(result.rec.frames);
    const payload = JSON.parse(
      /```display_payload\n([\s\S]*?)\n```/.exec(answerText)?.[1] ?? "{}",
    ) as { type: string; objects: Record<string, unknown>[] };
    expect(payload.type).toBe("table");
    expect(payload.objects).toEqual([{ id: 7193, name: "Solar order" }]);
  });

  it("does not offer ERP to an unmapped user or anonymous guest", async () => {
    for (const viewer of [undefined, { ...caller, userId: "unmapped" }]) {
      const result = await turn(viewer);
      expect(result.read).toEqual([]);
      expect(result.keys).toEqual([]);
      expect(result.model.hops.flat()).not.toContain("silkode");
      result.model.restore();
    }
  });

  it("does not accept another query identity beside an authenticated binding", async () => {
    const result = await turn(caller, "another-user");
    expect(result.read).toEqual([]);
    expect(result.keys).toEqual([]);
    expect(result.result.completed).toBe(false);
  });
});

describe("Silkode fan-out through the chat pipeline", () => {
  /** The lead-in the writer produces over what the two branches gathered. */
  const FANOUT_PROSE = "The documents and the ERP list the same quotations.";

  it("renders documents and ERP as separated fences, counters only, no answer model", async () => {
    const read: ErpReadQuery[] = [];
    const erpRecords = [{ id: 42, name: "Preventivo P_2025_033" }];
    const reader: ErpReader = {
      describe: async () => ({
        id: { label: "ID", type: "integer" },
        name: { label: "Name", type: "char" },
      }),
      identity: async () => ({ userId: 5, companyIds: [1] }),
      read: async (query) => {
        read.push(query);
        return { records: erpRecords };
      },
    };
    const docHit = {
      _uuid: "doc-preventivo-1",
      title: "Preventivo P_2025_033 — Caffè delle Mura",
      content: "Quotation for the coffee supply.",
    };
    const config = {
      backend: defaultBackendConfig("cfg", {
        settings: { ...defaultBackendConfig("cfg").settings, ERP: settings },
      }),
      frontend: defaultFrontendConfig(),
    };
    const { service } = makeService({
      getTenantCollections: async () => [
        { name: "Preventivi", weaviate_collection_name: "Preventivi" },
      ],
      searchCollection: async () => ({ items: [docHit] }),
      getTenantConfigs: async () => [{ uuid: "cfg", name: "Default", is_default: true }],
      getTenantConfig: async () => config,
    });
    const model = stubRouter(
      [],
      (offered) => ({
        tool: offered.includes("query") ? "query" : "text_response",
      }),
      { prose: FANOUT_PROSE },
    );
    restore = model.restore;
    const rec = frameRecorder();
    const result = await runChatTurn({
      ws: {},
      send: rec.send,
      data: {
        user_id: caller.userId,
        conversation_id: "erp-conv",
        query_id: "erp-query",
        // A listing shape with both sources configured: the fan-out gate fires.
        query: "list all the quotations",
        collection_names: ["Preventivi"],
        locale: "en",
      },
      caller,
      weaviateService: service,
      quotaStore: makeQuotaStore(0),
      accountStatus: async (id) => ({ id, status: "APPROVED" }),
      presetLookup: noPresets,
      erpReaderFactory: () => reader,
      toolDispatch: {
        ...builtinToolDispatch,
        silkode: createSilkodeTool(async (prompt) =>
          prompt.includes("Catalog:")
            ? { connectionId: "demo", model: "sale.order" }
            : { model: "sale.order", method: "search_read", domain: [], fields: ["id", "name"] },
        ),
      },
    });

    expect(result.completed).toBe(true);
    // Both branches ran; the router was never asked (the rule decided both).
    expect(read).toHaveLength(1);
    expect(model.hops).toHaveLength(0);
    // The merged answer is the branches' own renderings: no answer model call,
    // and no summary for an answer never written.
    const requests = model.bodies.map((body) => JSON.parse(body) as { stream?: boolean });
    expect(requests.filter((request) => request.stream === true)).toHaveLength(0);

    const answerText = answerTextOf(rec.frames);
    // The lead-in comes first: what the two sources together amount to, then
    // the renderings themselves.
    expect(answerText.startsWith(FANOUT_PROSE)).toBe(true);
    // Two durable fences, separated by origin: the documents' cards first,
    // then the ERP table — each led by its own counter, no prose over either.
    const fences = [...answerText.matchAll(/```display_payload\n([\s\S]*?)\n```/g)].map(
      (match) =>
        JSON.parse(match[1] ?? "{}") as {
          type: string;
          objects: Record<string, unknown>[];
          metadata: { collection_name: string };
        },
    );
    expect(fences).toHaveLength(2);
    expect(fences[0]?.type).toBe("document");
    expect(fences[0]?.metadata.collection_name).toBe("Preventivi");
    expect(fences[0]?.objects[0]?.["title"]).toBe(docHit.title);
    expect(fences[1]?.type).toBe("table");
    expect(fences[1]?.metadata.collection_name).toBe("Demo / sale.order");
    expect(fences[1]?.objects).toEqual(erpRecords);
    // No live result frame: both sources live in the durable answer text, so
    // they survive a reload instead of vanishing with the stream.
    expect(rec.frames.filter((frame) => frame.type === "result")).toHaveLength(0);
    expect(rec.types()).toContain("text/end");
    expect(rec.types()).not.toContain("error");
    expect(JSON.stringify(rec.frames)).not.toContain("private-erp-test-key");
  });

  it("draws each source as its own chart, in the order they were gathered", async () => {
    const read: ErpReadQuery[] = [];
    const erpRecords = [
      { id: 42, name: "Preventivo P_2025_033", amount_total: 1200 },
      { id: 43, name: "Preventivo P_2025_034", amount_total: 800 },
    ];
    const reader: ErpReader = {
      describe: async () => ({
        id: { label: "ID", type: "integer" },
        name: { label: "Name", type: "char" },
        amount_total: { label: "Total", type: "monetary" },
      }),
      identity: async () => ({ userId: 5, companyIds: [1] }),
      read: async (query) => {
        read.push(query);
        return { records: erpRecords };
      },
    };
    const docHit = {
      _uuid: "doc-preventivo-1",
      title: "Preventivo P_2025_033 — Caffè delle Mura",
      content: "Quotation for the coffee supply.",
      amount_total: 1200,
    };
    const config = {
      backend: defaultBackendConfig("cfg", {
        settings: { ...defaultBackendConfig("cfg").settings, ERP: settings },
      }),
      frontend: defaultFrontendConfig(),
    };
    const { service } = makeService({
      getTenantCollections: async () => [
        { name: "Preventivi", weaviate_collection_name: "Preventivi" },
      ],
      searchCollection: async () => ({ items: [docHit] }),
      getTenantConfigs: async () => [{ uuid: "cfg", name: "Default", is_default: true }],
      getTenantConfig: async () => config,
    });
    const model = stubRouter(
      [],
      (offered) => ({
        tool: offered.includes("query") ? "query" : "text_response",
      }),
      { prose: FANOUT_PROSE },
    );
    restore = model.restore;
    const rec = frameRecorder();
    const result = await runChatTurn({
      ws: {},
      send: rec.send,
      data: {
        user_id: caller.userId,
        conversation_id: "erp-conv",
        query_id: "erp-query",
        // A chart of live records: the gate fires, and both sources are drawn.
        query: "grafico dei preventivi",
        collection_names: ["Preventivi"],
        locale: "en",
      },
      caller,
      weaviateService: service,
      quotaStore: makeQuotaStore(0),
      accountStatus: async (id) => ({ id, status: "APPROVED" }),
      presetLookup: noPresets,
      erpReaderFactory: () => reader,
      toolDispatch: {
        ...builtinToolDispatch,
        silkode: createSilkodeTool(async (prompt) =>
          prompt.includes("Catalog:")
            ? { connectionId: "demo", model: "sale.order" }
            : {
                model: "sale.order",
                method: "search_read",
                domain: [],
                fields: ["id", "name", "amount_total"],
              },
        ),
      },
    });

    expect(result.completed).toBe(true);
    expect(read).toHaveLength(1);
    const answerText = answerTextOf(rec.frames);
    expect(answerText.startsWith(FANOUT_PROSE)).toBe(true);
    // Two charts, one per source, each labeled by its own origin: the
    // documents' first, then the ERP's, in the order they were gathered.
    const fences = [...answerText.matchAll(/```display_payload\n([\s\S]*?)\n```/g)].map(
      (match) =>
        JSON.parse(match[1] ?? "{}") as {
          type: string;
          objects: {
            x_axis_label: string;
            y_axis_label: string;
            data: { x_labels: string[]; y_values: Record<string, number[]> };
          }[];
          metadata: { collection_name: string };
        },
    );
    expect(fences).toHaveLength(2);
    expect(fences[0]?.type).toBe("bar_chart");
    expect(fences[0]?.metadata.collection_name).toBe("Preventivi");
    expect(fences[0]?.objects[0]?.data.y_values["amount_total"]).toEqual([1200]);
    expect(fences[1]?.type).toBe("bar_chart");
    expect(fences[1]?.metadata.collection_name).toBe("Demo / sale.order");
    expect(fences[1]?.objects[0]?.data.x_labels).toEqual([
      "Preventivo P_2025_033",
      "Preventivo P_2025_034",
    ]);
    expect(fences[1]?.objects[0]?.data.y_values["amount_total"]).toEqual([1200, 800]);
  });
});

describe("Silkode write through the chat pipeline", () => {
  const writeSettings: ErpSettings = {
    ...settings,
    connections: [{ ...settings.connections[0]!, allowWrites: true }],
  };
  const proposal: PendingWriteRecord = {
    id: "proposal-1",
    tenant_id: "tenant-1",
    user_id: caller.userId,
    connection_id: "demo",
    model: "crm.lead",
    method: "create",
    payload: JSON.stringify([{ method: "create", model: "crm.lead", records: [{ name: "Acme" }] }]),
    summary: "Create lead Acme",
    status: "pending",
    result: null,
    before: null,
    records: null,
    undo_of: null,
    conversation_id: null,
    query_id: null,
    created_at: "2026-11-15T00:00:00.000Z",
    expires_at: "2026-11-16T00:00:00.000Z",
    decided_at: null,
  };

  it("binds the turn's caller and access to the proposer and tells the user to approve", async () => {
    const captured: ProposeWriteInput[] = [];
    const config = {
      backend: defaultBackendConfig("cfg", {
        settings: { ...defaultBackendConfig("cfg").settings, ERP: writeSettings },
      }),
      frontend: defaultFrontendConfig(),
    };
    const { service } = makeService({
      getTenantConfigs: async () => [{ uuid: "cfg", name: "Default", is_default: true }],
      getTenantConfig: async () => config,
    });
    const model = stubRouter(["Your lead is ready to approve."], (offered) => ({
      tool: offered.includes("silkode") ? "silkode" : "text_response",
    }));
    restore = model.restore;
    const rec = frameRecorder();
    const result = await runChatTurn({
      ws: {},
      send: rec.send,
      data: {
        user_id: caller.userId,
        conversation_id: "erp-conv",
        query_id: "erp-query",
        query: "Add a lead called Acme",
        collection_names: [],
        locale: "en",
      },
      caller,
      weaviateService: service,
      quotaStore: makeQuotaStore(0),
      accountStatus: async (id) => ({ id, status: "APPROVED" }),
      presetLookup: noPresets,
      erpReaderFactory: () => ({
        describe: async () => ({ name: { label: "Name", type: "char" } }),
        identity: async () => ({ userId: 5, companyIds: [1] }),
        read: async () => ({ records: [] }),
      }),
      erpApproval: {
        propose: async (input) => {
          captured.push(input);
          return proposal;
        },
      },
      toolDispatch: {
        ...builtinToolDispatch,
        silkode: createSilkodeTool(async (prompt) =>
          prompt.includes("Catalog:")
            ? { connectionId: "demo", model: "crm.lead", action: "write" }
            : {
                method: "create",
                model: "crm.lead",
                records: [{ name: "Acme" }],
                summary: "Create lead Acme",
              },
        ),
      },
    });

    expect(result.completed).toBe(true);
    expect(captured).toHaveLength(1);
    const input = captured[0]!;
    expect(input.scope.userId).toBe(caller.userId);
    expect(input.scope.tenantId).toBe("tenant-1");
    expect(input.connectionId).toBe("demo");
    expect(input.queries).toEqual([
      { method: "create", model: "crm.lead", records: [{ name: "Acme" }] },
    ]);
    expect(input.summary).toBe("Create crm.lead 'Acme'");
    // The proposal is bound to this turn, so its card belongs to this question
    // and not to every other write staged later in the same conversation.
    expect(input.conversationId).toBe("erp-conv");
    expect(input.queryId).toBe("erp-query");
    // allowWrites flowed through resolveErpAccess: the bound access carries a writer.
    expect(input.access.connections[0]?.writer).toBeDefined();

    // The announcement is deterministic: the reader sees the tool's own
    // localized line, and no answer model is asked to write (or paraphrase) it.
    expect(answerTextOf(rec.frames)).toContain(getMessages("en").chat.erpWriteProposed);
    const answers = model.bodies
      .map((body) => JSON.parse(body) as { stream?: boolean })
      .filter((request) => request.stream === true);
    expect(answers).toHaveLength(0);
    expect(JSON.stringify(rec.frames)).not.toContain("private-erp-test-key");
    expect(model.bodies.join("\n")).not.toContain("private-erp-test-key");
  });

  it("asks for a missing required customer instead of staging a doomed create", async () => {
    const captured: ProposeWriteInput[] = [];
    const config = {
      backend: defaultBackendConfig("cfg", {
        settings: { ...defaultBackendConfig("cfg").settings, ERP: writeSettings },
      }),
      frontend: defaultFrontendConfig(),
    };
    const { service } = makeService({
      getTenantConfigs: async () => [{ uuid: "cfg", name: "Default", is_default: true }],
      getTenantConfig: async () => config,
    });
    const model = stubRouter(["unused"], (offered) => ({
      tool: offered.includes("silkode") ? "silkode" : "text_response",
    }));
    restore = model.restore;
    const rec = frameRecorder();
    const result = await runChatTurn({
      ws: {},
      send: rec.send,
      data: {
        user_id: caller.userId,
        conversation_id: "erp-conv",
        query_id: "erp-query",
        query: "Crea un preventivo PREV-2024-001",
        collection_names: [],
        locale: "en",
      },
      caller,
      weaviateService: service,
      quotaStore: makeQuotaStore(0),
      accountStatus: async (id) => ({ id, status: "APPROVED" }),
      presetLookup: noPresets,
      // res.partner is not exposed on this connection, so the required customer
      // cannot be resolved: the planner must ask, never stage a write Odoo rejects.
      erpReaderFactory: () => ({
        describe: async () => ({
          id: { label: "ID", type: "integer" },
          name: { label: "Name", type: "char" },
          partner_id: {
            label: "Customer",
            type: "many2one",
            relation: "res.partner",
            required: true,
          },
        }),
        identity: async () => ({ userId: 5, companyIds: [1] }),
        read: async () => ({ records: [] }),
      }),
      erpApproval: {
        propose: async (input) => {
          captured.push(input);
          return proposal;
        },
      },
      toolDispatch: {
        ...builtinToolDispatch,
        silkode: createSilkodeTool(async (prompt) =>
          prompt.includes("Catalog:")
            ? { connectionId: "demo", model: "sale.order", action: "write" }
            : { method: "create", model: "sale.order", records: [{ name: "PREV-2024-001" }] },
        ),
      },
    });

    expect(result.completed).toBe(true);
    // Nothing was proposed: a create missing its required customer is never staged.
    expect(captured).toHaveLength(0);
    const expected = getMessages("en").chat.erpNeedsInput.replace("{fields}", "Customer");
    expect(answerTextOf(rec.frames)).toContain(expected);
    expect(rec.types()).toContain("text/end");
    expect(rec.types()).not.toContain("error");
    const answers = model.bodies
      .map((body) => JSON.parse(body) as { stream?: boolean })
      .filter((request) => request.stream === true);
    expect(answers).toHaveLength(0);
    expect(JSON.stringify(rec.frames)).not.toContain("private-erp-test-key");
  });
});

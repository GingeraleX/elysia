import { describe, expect, it } from "bun:test";
import { createSilkodeTool } from "../../src/application/chat/pipeline/tools/silkode";
import type { ToolContext } from "../../src/application/chat/pipeline/tools/tool-contract";
import type { ErpAccess } from "../../src/application/erp/erp-access";
import type { ErpWriteBatch } from "../../src/domain/erp/erp-writer";
import type { PendingWriteRecord } from "../../src/infrastructure/weaviate/erp-pending-write";
import { formatEnvironmentContext } from "../../src/domain/brain/environment-context";
import { recordDigest } from "../../src/domain/brain/record-digest";
import type { ErpReadQuery } from "../../src/domain/erp/erp-reader";
import { SafeErpError } from "../../src/domain/erp/erp-error";
import { getMessages } from "../../src/domain/locales";
import { makeService } from "./support/chat-turn-harness";

function context(): ToolContext {
  return {
    service: makeService().service,
    decision: { tool: "silkode", reasoning: "", fallback: false },
    emit: () => {},
    userId: "reader",
    conversationId: "conversation",
    queryId: "query",
    query: "List leads",
    searchQuery: "List leads",
    collectionNames: [],
    locale: "en",
    messages: getMessages("en"),
    settings: {},
    baseEndpoint: { url: "", apiKey: "", model: "test", provider: "local" },
  };
}

/** A single read-only connection returning a fixed result, for frame assertions. */
function readAccess(
  result: { records: Record<string, unknown>[]; count?: number; countIsLowerBound?: boolean },
  model = "sale.order",
): ErpAccess {
  return {
    defaultConnectionId: "demo",
    connections: [
      {
        id: "demo",
        name: "Demo",
        models: [model],
        limit: 20,
        reader: {
          describe: async () => ({}),
          identity: async () => ({ userId: 8, companyIds: [1] }),
          read: async () => result,
        },
      },
    ],
  };
}

function readAuthor(model = "sale.order", method = "search_read") {
  return async (prompt: string) =>
    prompt.includes("Catalog:") ? { connectionId: "demo", model } : { model, method, domain: [] };
}

describe("Silkode unsupported operation", () => {
  it.each(["en", "it"] as const)(
    "answers an unsupported operation deterministically in %s, explaining the model restriction",
    async (locale) => {
      const tool = createSilkodeTool(async () => ({ unsupported: true }));
      const outcome = await tool({
        ...context(),
        locale,
        messages: getMessages(locale),
        erp: readAccess({ records: [] }),
      });
      expect(outcome.deterministicAnswer).toBe(getMessages(locale).chat.erpUnsupported);
      expect(outcome.envRecords).toEqual([]);
      // The model mis-flags a restricted read as unsupported, so the refusal must
      // explain the enabled-model restriction, not only name delete/send/confirm.
      const restriction = { en: "enabled", it: "abilitati" }[locale];
      expect(outcome.deterministicAnswer).toContain(restriction);
    },
  );
});

describe("Silkode unavailable model", () => {
  it.each(["en", "it"] as const)(
    "answers a non-catalog read deterministically in %s, distinct from a delete refusal",
    async (locale) => {
      const tool = createSilkodeTool(async () => ({
        connectionId: "demo",
        model: "ir.config_parameter",
        action: "read",
      }));
      const outcome = await tool({
        ...context(),
        locale,
        messages: getMessages(locale),
        erp: readAccess({ records: [] }),
      });
      expect(outcome.deterministicAnswer).toBe(getMessages(locale).chat.erpModelUnavailable);
      expect(outcome.deterministicAnswer).not.toBe(getMessages(locale).chat.erpUnsupported);
      expect(outcome.envRecords).toEqual([]);
    },
  );
});

describe("Silkode adapter failure", () => {
  function failingAccess(read: () => Promise<never>): ErpAccess {
    return {
      defaultConnectionId: "demo",
      connections: [
        {
          id: "demo",
          name: "Demo",
          models: ["sale.order"],
          limit: 20,
          reader: {
            describe: async () => ({}),
            identity: async () => ({ userId: 8, companyIds: [1] }),
            read,
          },
        },
      ],
    };
  }

  it.each(["en", "it"] as const)(
    "surfaces an adapter denial in %s, not the adapter's English",
    async (locale) => {
      const tool = createSilkodeTool(readAuthor());
      const erp = failingAccess(async () => {
        throw new SafeErpError("access_denied", "ERP access denied");
      });
      await expect(
        tool({ ...context(), locale, messages: getMessages(locale), erp }),
      ).rejects.toThrow(getMessages(locale).chat.erpErrors.access_denied);
    },
  );

  it("leaves a non-adapter fault untouched", async () => {
    const tool = createSilkodeTool(readAuthor());
    const erp = failingAccess(async () => {
      throw new Error("planner fault");
    });
    await expect(tool({ ...context(), erp })).rejects.toThrow("planner fault");
  });
});

describe("Silkode read-only tool", () => {
  it.each([
    {
      method: "search_read" as const,
      record: {
        id: 7193,
        name: "Solar order",
        amount_total: 9876.54,
        partner_id: [83, "Customer A"],
        x_business: { reference: "PO-418", quantities: [2, 0], approved: false },
      },
      uuid: "silkode:demo:sale.order:7193",
    },
    {
      method: "read_group" as const,
      record: {
        partner_id: [83, "Customer A"],
        amount_total: 9876.54,
        __count: 3,
        __domain: [["partner_id", "=", 83]],
      },
      uuid: "silkode:demo:sale.order:0",
    },
  ])(
    "preserves $method evidence as JSON for the answer and summary",
    async ({ method, record, uuid }) => {
      const original = structuredClone(record);
      const tool = createSilkodeTool(async (prompt) =>
        prompt.includes("Catalog:")
          ? { connectionId: "demo", model: "sale.order" }
          : { model: "sale.order", method, domain: [] },
      );
      const outcome = await tool({
        ...context(),
        erp: {
          defaultConnectionId: "demo",
          connections: [
            {
              id: "demo",
              name: "Demo",
              models: ["sale.order"],
              limit: 20,
              reader: {
                describe: async () => ({}),
                identity: async () => ({ userId: 8, companyIds: [1] }),
                read: async () => ({ records: [record] }),
              },
            },
          ],
        },
      });

      expect(outcome.envRecords).toHaveLength(1);
      expect(outcome.envRecords[0]).toMatchObject({
        ...original,
        source_filename: "Demo / sale.order",
        _collection: "Demo / sale.order",
        _uuid: uuid,
      });
      const content = outcome.envRecords[0]?.content ?? "";
      expect(JSON.parse(content)).toEqual(original);
      expect(record).toEqual(original);
      expect(outcome.envRecords[0]?.raw_details).toBeUndefined();
      const prompt = formatEnvironmentContext(outcome.envRecords);
      expect(prompt).toContain(content);
      expect(prompt).toContain("**SOURCE:** Demo / sale.order");
      expect(prompt).toContain("**MAIN VALUE:** N/A");
      expect(prompt).not.toContain("**MAIN VALUE:** 0");
      expect(prompt).not.toContain("$9876.54");
      expect(recordDigest(outcome.envRecords)).toContain(content);
    },
  );

  it("marks a capped count as a lower bound rather than an exact total", async () => {
    const tool = createSilkodeTool(async (prompt) =>
      prompt.includes("Catalog:")
        ? { connectionId: "demo", model: "crm.lead" }
        : { model: "crm.lead", method: "search_count", domain: [] },
    );
    const outcome = await tool({
      ...context(),
      erp: {
        defaultConnectionId: "demo",
        connections: [
          {
            id: "demo",
            name: "Demo",
            models: ["crm.lead"],
            limit: 20,
            reader: {
              describe: async () => ({}),
              identity: async () => ({ userId: 8, companyIds: [1] }),
              read: async () => ({ records: [], count: 20, countIsLowerBound: true }),
            },
          },
        ],
      },
    });
    expect(outcome.toolMessage).toContain("≥20");
    // A count-only read has no rows to tabulate: the answer is the summary alone.
    expect(outcome.deterministicAnswer).toBe(outcome.toolMessage);
    expect(outcome.deterministicAnswer).toContain("≥20");
  });

  it("passes the turn signal through metadata and record reads", async () => {
    const controller = new AbortController();
    const signals: Array<AbortSignal | undefined> = [];
    const tool = createSilkodeTool(async (prompt) =>
      prompt.includes("Catalog:")
        ? { connectionId: "demo", model: "crm.lead" }
        : { model: "crm.lead", method: "search_read", domain: [] },
    );
    await tool({
      ...context(),
      signal: controller.signal,
      erp: {
        defaultConnectionId: "demo",
        connections: [
          {
            id: "demo",
            name: "Demo",
            models: ["crm.lead"],
            limit: 20,
            reader: {
              describe: async (_model, signal?: AbortSignal) => {
                signals.push(signal);
                return {};
              },
              identity: async () => ({ userId: 8, companyIds: [1] }),
              read: async (_query, signal?: AbortSignal) => {
                signals.push(signal);
                return { records: [] };
              },
            },
          },
        ],
      },
    });
    expect(signals).toEqual([controller.signal, controller.signal]);
  });
  it("refuses execution without a server-resolved binding even if a rule supplies credentials", async () => {
    let authored = false;
    const tool = createSilkodeTool(async () => {
      authored = true;
      return {};
    });
    await expect(
      tool({ ...context(), ruleInputs: { apiKey: "fake", connectionId: "demo" } }),
    ).rejects.toThrow("access");
    expect(authored).toBe(false);
  });

  it.each([0, 123.45, "250"])(
    "retains a reported primary value of %s and source record identity",
    async (primaryValue) => {
      const queries: ErpReadQuery[] = [];
      const tool = createSilkodeTool(async (prompt) =>
        prompt.includes("Catalog:")
          ? { connectionId: "demo", model: "crm.lead" }
          : {
              model: "crm.lead",
              method: "search_read",
              domain: [],
              fields: ["id", "name"],
              limit: 10,
            },
      );
      const outcome = await tool({
        ...context(),
        erp: {
          defaultConnectionId: "demo",
          connections: [
            {
              id: "demo",
              name: "Demo",
              models: ["crm.lead"],
              limit: 20,
              reader: {
                describe: async () => ({
                  id: { label: "ID", type: "integer" },
                  name: { label: "Name", type: "char" },
                }),
                identity: async () => ({ userId: 8, companyIds: [1] }),
                read: async (query) => {
                  queries.push(query);
                  return { records: [{ id: 42, name: "Test lead", primary_value: primaryValue }] };
                },
              },
            },
          ],
        },
      });
      expect(queries).toHaveLength(1);
      expect(outcome.envRecords).toMatchObject([
        { name: "Test lead", primary_value: primaryValue, _uuid: "silkode:demo:crm.lead:42" },
      ]);
      expect(outcome.deterministicAnswer).toContain("Test lead");
      expect(outcome.toolMessage).toContain("1");
    },
  );

  it("renders the rows once as a durable table fence in the answer", async () => {
    const frames: Record<string, unknown>[] = [];
    const record = { id: 7, name: "Solar order", amount_total: 9876.54 };
    const tool = createSilkodeTool(readAuthor());
    const outcome = await tool({
      ...context(),
      emit: (frame) => {
        frames.push(frame as Record<string, unknown>);
      },
      erp: readAccess({ records: [record] }),
    });
    // No live result frame: the table lives in the answer text, so it is
    // persisted with the turn and re-parsed on reload rather than vanishing.
    expect(frames.filter((frame) => frame.type === "result")).toHaveLength(0);

    const answer = outcome.deterministicAnswer ?? "";
    // The brief summary (count + source) leads, then exactly one table fence.
    expect(answer.startsWith(outcome.toolMessage)).toBe(true);
    expect(answer.split("```display_payload").length - 1).toBe(1);
    const match = /```display_payload\n([\s\S]*?)\n```/.exec(answer);
    expect(match).not.toBeNull();
    const payload = JSON.parse(match?.[1] ?? "{}") as {
      type: string;
      objects: unknown[];
      metadata: { collection_name: string };
    };
    expect(payload.type).toBe("table");
    expect(payload.objects).toEqual([record]);
    expect(payload.metadata.collection_name).toBe("Demo / sale.order");
  });

  it("gives a count-only read a summary with no table fence", async () => {
    const tool = createSilkodeTool(readAuthor("crm.lead", "search_count"));
    const outcome = await tool({
      ...context(),
      erp: readAccess({ records: [], count: 5 }, "crm.lead"),
    });
    expect(outcome.deterministicAnswer).toBe(outcome.toolMessage);
    expect(outcome.deterministicAnswer).not.toContain("display_payload");
  });

  it("keeps its verbatim answer when merged with documents", async () => {
    const record = { id: 7, name: "Solar order", amount_total: 9876.54 };
    const tool = createSilkodeTool(readAuthor());
    const outcome = await tool({
      ...context(),
      fanout: true,
      erp: readAccess({ records: [record] }),
    });
    // The merged turn streams each branch's rendering verbatim: the ERP
    // counter and table are its own answer, joined beside the documents'.
    const answer = outcome.deterministicAnswer ?? "";
    expect(answer.startsWith(outcome.toolMessage)).toBe(true);
    expect(answer.split("```display_payload").length - 1).toBe(1);
    expect(outcome.envRecords).toHaveLength(1);
  });
});

describe("Silkode analytical read", () => {
  it("hands the records to the answer model instead of a deterministic table", async () => {
    const record = { id: 7, name: "Solar order", amount_total: 9876.54 };
    const tool = createSilkodeTool(readAuthor());
    const outcome = await tool({
      ...context(),
      query: "how many orders this month",
      searchQuery: "how many orders this month",
      erp: readAccess({ records: [record] }),
    });
    // The rows are evidence for a prose answer, not the answer itself: no
    // deterministic fence, so the turn's answer model reasons over them.
    expect(outcome.envRecords).toHaveLength(1);
    expect(outcome.toolMessage).toContain("1");
    expect(outcome.deterministicAnswer).toBeUndefined();
  });

  it("still renders a plain listing deterministically", async () => {
    const record = { id: 7, name: "Solar order", amount_total: 9876.54 };
    const tool = createSilkodeTool(readAuthor());
    const outcome = await tool({
      ...context(),
      query: "list the orders",
      searchQuery: "list the orders",
      erp: readAccess({ records: [record] }),
    });
    expect(outcome.deterministicAnswer).toContain("display_payload");
  });
});

describe("Silkode write proposal", () => {
  const writeBatch: ErpWriteBatch = [
    { method: "create", model: "crm.lead", records: [{ name: "Acme" }] },
  ];

  function writeErp(reads: string[], writes: string[]): ErpAccess {
    return {
      defaultConnectionId: "demo",
      connections: [
        {
          id: "demo",
          name: "Demo",
          models: ["crm.lead"],
          limit: 20,
          reader: {
            describe: async () => ({ name: { label: "Name", type: "char" } }),
            identity: async () => ({ userId: 8, companyIds: [1] }),
            read: async () => {
              reads.push("read");
              return { records: [] };
            },
          },
          writer: {
            write: async () => {
              writes.push("write");
              return { ids: [1] };
            },
          },
        },
      ],
    };
  }

  const author = async (prompt: string) =>
    prompt.includes("Catalog:")
      ? { connectionId: "demo", model: "crm.lead", action: "write" }
      : {
          method: "create",
          model: "crm.lead",
          records: [{ name: "Acme" }],
          summary: "Create lead Acme",
        };

  const proposal: PendingWriteRecord = {
    id: "proposal-1",
    tenant_id: "tenant-1",
    user_id: "reader",
    connection_id: "demo",
    model: "crm.lead",
    method: "create",
    payload: JSON.stringify(writeBatch),
    summary: "Create crm.lead 'Acme'",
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

  it("stages the write for approval, executing and reading nothing", async () => {
    const reads: string[] = [];
    const writes: string[] = [];
    const proposed: { connectionId: string; queries: ErpWriteBatch; summary: string }[] = [];
    const frames: Record<string, unknown>[] = [];
    const tool = createSilkodeTool(author);
    const outcome = await tool({
      ...context(),
      query: "Add a lead called Acme",
      searchQuery: "Add a lead called Acme",
      emit: (frame) => {
        frames.push(frame as Record<string, unknown>);
      },
      erp: writeErp(reads, writes),
      proposeErpWrite: async (input) => {
        proposed.push(input);
        return proposal;
      },
    });

    expect(proposed).toEqual([
      { connectionId: "demo", queries: writeBatch, summary: "Create crm.lead 'Acme'" },
    ]);
    expect(reads).toEqual([]);
    expect(writes).toEqual([]);
    expect(outcome.envRecords).toEqual([]);
    expect(outcome.toolMessage).toContain("Create crm.lead 'Acme'");
    expect(outcome.toolMessage).toContain("crm.lead");
    // The announcement is the tool's own localized line, streamed verbatim: no
    // model paraphrase to mistranslate it, and no English context for a model
    // that is never asked to answer.
    expect(outcome.deterministicAnswer).toBe(getMessages("en").chat.erpWriteProposed);
    expect(outcome.extraContext).toBeUndefined();
    const statuses = frames
      .filter((frame) => frame.type === "status")
      .map((frame) => (frame.payload as { text?: string }).text);
    expect(statuses).toContain(getMessages("en").chat.statusProposingErp);
  });

  it.each(["en", "it"] as const)(
    "announces the staged write deterministically in %s, executing nothing",
    async (locale) => {
      const proposed: { connectionId: string; queries: ErpWriteBatch; summary: string }[] = [];
      const tool = createSilkodeTool(author);
      const outcome = await tool({
        ...context(),
        query: "Add a lead called Acme",
        searchQuery: "Add a lead called Acme",
        locale,
        messages: getMessages(locale),
        erp: writeErp([], []),
        proposeErpWrite: async (input) => {
          proposed.push(input);
          return proposal;
        },
      });
      expect(outcome.deterministicAnswer).toBe(getMessages(locale).chat.erpWriteProposed);
      expect(outcome.envRecords).toEqual([]);
      // The card's summary is built from the query in the reader's language; the
      // author's English free text ("Create lead Acme") never reaches it.
      expect(proposed[0]?.summary).toBe(
        locale === "it" ? "Crea crm.lead 'Acme'" : "Create crm.lead 'Acme'",
      );
    },
  );

  it("refuses to propose when no approval capability is bound", async () => {
    const reads: string[] = [];
    const writes: string[] = [];
    const tool = createSilkodeTool(author);
    await expect(
      tool({
        ...context(),
        query: "Add a lead called Acme",
        searchQuery: "Add a lead called Acme",
        erp: writeErp(reads, writes),
      }),
    ).rejects.toThrow("approved account");
    expect(reads).toEqual([]);
    expect(writes).toEqual([]);
  });
});

describe("Silkode invalid read repair", () => {
  const rejection =
    'Invalid ERP query: unknown field "won_status" on crm.stage (in "stage_id.won_status")';

  function repairAccess(reads: ErpReadQuery[], alwaysInvalid: boolean): ErpAccess {
    return {
      defaultConnectionId: "demo",
      connections: [
        {
          id: "demo",
          name: "Demo",
          models: ["crm.lead"],
          limit: 20,
          reader: {
            describe: async () => ({
              id: { label: "ID", type: "integer" },
              name: { label: "Name", type: "char" },
            }),
            identity: async () => ({ userId: 8, companyIds: [1] }),
            read: async (query) => {
              reads.push(query);
              if (alwaysInvalid || reads.length === 1)
                throw new SafeErpError("invalid_query", rejection);
              return { records: [{ id: 1, name: "Hot lead" }] };
            },
          },
        },
      ],
    };
  }

  function repairAuthor(prompts: string[]) {
    return async (prompt: string) => {
      prompts.push(prompt);
      if (prompt.includes("Catalog:"))
        return { connectionId: "demo", model: "crm.lead", action: "read" };
      if (prompt.includes(rejection))
        return {
          model: "crm.lead",
          method: "search_read",
          domain: [["active", "=", true]],
          fields: ["id", "name"],
        };
      return {
        model: "crm.lead",
        method: "search_read",
        domain: [["stage_id.won_status", "=", "open"]],
        fields: ["id", "name"],
      };
    };
  }

  it("re-authors once with the concrete rejection, then reads the corrected query", async () => {
    const reads: ErpReadQuery[] = [];
    const prompts: string[] = [];
    const tool = createSilkodeTool(repairAuthor(prompts));
    const outcome = await tool({ ...context(), erp: repairAccess(reads, false) });

    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain(rejection);
    expect(prompts[1]).toContain("corrected");
    expect(reads).toHaveLength(2);
    expect(reads[1]?.domain).toEqual([["active", "=", true]]);
    expect(outcome.envRecords).toHaveLength(1);
    expect(outcome.deterministicAnswer).toContain("display_payload");
  });

  it("does not re-author a denial that is not an invalid query", async () => {
    const reads: ErpReadQuery[] = [];
    const prompts: string[] = [];
    const tool = createSilkodeTool(repairAuthor(prompts));
    const erp = repairAccess(reads, false);
    erp.connections[0]!.reader.read = async () => {
      reads.push({} as ErpReadQuery);
      throw new SafeErpError("access_denied", "ERP access denied");
    };
    await expect(tool({ ...context(), erp })).rejects.toThrow(
      getMessages("en").chat.erpErrors.access_denied,
    );
    expect(reads).toHaveLength(1);
    expect(prompts).toHaveLength(1);
  });

  it("gives up after one repair when the corrected query is still invalid", async () => {
    const reads: ErpReadQuery[] = [];
    const prompts: string[] = [];
    const tool = createSilkodeTool(repairAuthor(prompts));
    await expect(tool({ ...context(), erp: repairAccess(reads, true) })).rejects.toThrow(
      getMessages("en").chat.erpErrors.invalid_query,
    );
    expect(reads).toHaveLength(2);
    expect(prompts).toHaveLength(2);
  });
});

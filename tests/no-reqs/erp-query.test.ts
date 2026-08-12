import { describe, expect, it } from "bun:test";
import { erpReadPrompt, planErpAction, type ErpPlan } from "../../src/application/erp/erp-query";
import type { ErpAccess } from "../../src/application/erp/erp-access";
import type { ErpDomain, ErpReadQuery } from "../../src/domain/erp/erp-reader";
import type { ErpWriter } from "../../src/domain/erp/erp-writer";

const reader = {
  describe: async () => ({
    id: { label: "ID", type: "integer" },
    name: { label: "Name", type: "char" },
  }),
  read: async () => ({ records: [] }),
  identity: async () => ({ userId: 8, companyIds: [1] }),
};

/** A connection that never opted into writes: the planner must refuse to stage one. */
const access: ErpAccess = {
  defaultConnectionId: "demo",
  connections: [
    { id: "demo", name: "Demo", models: ["crm.lead", "appointment.booking"], limit: 20, reader },
  ],
};

const writer: ErpWriter = { write: async () => ({ ids: [1] }) };

/** The same connection with a writer: create/edit may be proposed for approval. */
const writeAccess: ErpAccess = {
  defaultConnectionId: "demo",
  connections: [
    {
      id: "demo",
      name: "Demo",
      models: ["crm.lead", "sale.order"],
      limit: 20,
      reader,
      writer,
    },
  ],
};

/** The values the planned create sets on its record. */
const createdValues = (plan: ErpPlan): Record<string, unknown> => {
  const query = plan.kind === "write" ? plan.queries[0] : undefined;
  if (query?.method !== "create") throw new Error("expected a create plan");
  return query.records[0] ?? {};
};

/** The values the planned edit sets on its records. */
const writtenValues = (plan: ErpPlan): Record<string, unknown> => {
  const query = plan.kind === "write" ? plan.queries[0] : undefined;
  if (query?.method !== "write") throw new Error("expected a write plan");
  return query.vals;
};

const readDraft = {
  model: "crm.lead",
  method: "search_read",
  domain: [],
  fields: ["id", "name"],
};

describe("ERP read planning", () => {
  it("selects a permitted custom model then authors a schema-aware read", async () => {
    const prompts: string[] = [];
    const plan = await planErpAction(access, "List appointments", async (prompt) => {
      prompts.push(prompt);
      return prompts.length === 1
        ? { connectionId: "demo", model: "appointment.booking", action: "read" }
        : {
            model: "appointment.booking",
            method: "search_read",
            domain: [],
            fields: ["id", "name"],
            limit: 10,
          };
    });
    expect(plan.kind).toBe("read");
    if (plan.kind !== "read") throw new Error("expected a read plan");
    expect(plan.connection.id).toBe("demo");
    expect(plan.query.model).toBe("appointment.booking");
    expect(prompts[1]).toContain('"name":{"label":"Name","type":"char"}');
  });

  it("defaults to a read when the selection names no action", async () => {
    let calls = 0;
    const plan = await planErpAction(access, "List appointments", async () =>
      ++calls === 1
        ? { connectionId: "demo", model: "appointment.booking" }
        : {
            model: "appointment.booking",
            method: "search_read",
            domain: [],
            fields: ["id", "name"],
          },
    );
    expect(plan.kind).toBe("read");
  });

  it("rejects a foreign connection before accessing its schema", async () => {
    await expect(
      planErpAction(access, "Read", async () => ({ connectionId: "foreign", model: "crm.lead" })),
    ).rejects.toThrow();
  });

  it("reports a non-catalog model as unavailable, not a hard failure", async () => {
    const plan = await planErpAction(access, "Read system settings", async () => ({
      connectionId: "demo",
      model: "ir.config_parameter",
      action: "read",
    }));
    expect(plan.kind).toBe("unavailable");
  });

  it("honors an unavailable flag the author sets for a restricted read", async () => {
    const plan = await planErpAction(access, "Read system settings", async () => ({
      unavailable: true,
    }));
    expect(plan.kind).toBe("unavailable");
  });

  it("rejects a model switch or mutation from the second model response", async () => {
    for (const query of [
      { model: "crm.lead", method: "unlink", ids: [1] },
      { model: "appointment.booking", method: "search_read", domain: [], fields: ["name"] },
    ]) {
      let calls = 0;
      await expect(
        planErpAction(access, "Read appointments", async () =>
          ++calls === 1 ? { connectionId: "demo", model: "crm.lead" } : query,
        ),
      ).rejects.toThrow();
    }
  });

  it("refuses an unsupported action rather than fabricating a completed write", async () => {
    const plan = await planErpAction(access, "Confirm quotation", async () => ({
      unsupported: true,
    }));
    expect(plan.kind).toBe("unsupported");
  });

  it("tells the model which connections may propose writes", async () => {
    for (const [fixture, flag] of [
      [writeAccess, true],
      [access, false],
    ] as const) {
      const prompts: string[] = [];
      await planErpAction(fixture, "Read system settings", async (prompt) => {
        prompts.push(prompt);
        return prompts.length === 1 ? { connectionId: "demo", model: "crm.lead" } : readDraft;
      });
      expect(prompts[0]).toContain(`"writes":${flag}`);
    }
  });

  it("steers a create to action write even when no connection may propose writes", async () => {
    const prompts: string[] = [];
    await planErpAction(access, "Add a lead called Acme", async (prompt) => {
      prompts.push(prompt);
      return prompts.length === 1
        ? { connectionId: "demo", model: "crm.lead", action: "read" }
        : readDraft;
    });
    expect(prompts[0]).toContain("even if no connection marks writes:true");
    expect(prompts[0]).toContain("ONLY for deleting, sending, confirming");
  });

  it("steers a restricted read to unavailable, distinct from a delete/send/confirm", async () => {
    const prompts: string[] = [];
    await planErpAction(access, "Read system settings", async (prompt) => {
      prompts.push(prompt);
      return prompts.length === 1 ? { connectionId: "demo", model: "crm.lead" } : readDraft;
    });
    expect(prompts[0]).toContain("{unavailable:true}");
    expect(prompts[0]).toContain("not in the catalog");
  });
});

describe("ERP write planning", () => {
  it("stages a create write, never executing it and never authoring its label", async () => {
    const prompts: string[] = [];
    const plan = await planErpAction(writeAccess, "Add a lead called Acme", async (prompt) => {
      prompts.push(prompt);
      return prompts.length === 1
        ? { connectionId: "demo", model: "crm.lead", action: "write" }
        : {
            method: "create",
            model: "crm.lead",
            records: [{ name: "Acme" }],
            summary: "Create lead Acme",
          };
    });
    expect(plan.kind).toBe("write");
    if (plan.kind !== "write") throw new Error("expected a write plan");
    expect(plan.connection.id).toBe("demo");
    expect(plan.queries).toEqual([
      { method: "create", model: "crm.lead", records: [{ name: "Acme" }] },
    ]);
    // The card's summary is built from the query in the reader's language, so
    // the author is not asked for prose that could drift from the UI locale.
    expect(prompts[1]).not.toContain("summary");
    expect(prompts[1]).toContain('"name":{"label":"Name","type":"char"}');
    expect(prompts[1]).toContain("Never emit context, credentials");
  });

  it("tells the author to set only requested fields and use numeric ids for relations", async () => {
    const prompts: string[] = [];
    await planErpAction(writeAccess, "Add a lead called Acme", async (prompt) => {
      prompts.push(prompt);
      return prompts.length === 1
        ? { connectionId: "demo", model: "crm.lead", action: "write" }
        : {
            method: "create",
            model: "crm.lead",
            records: [{ name: "Acme" }],
            summary: "Create lead Acme",
          };
    });
    expect(prompts[1]).toContain("ONLY the fields the user explicitly asked");
    expect(prompts[1]).toContain("company_id");
    expect(prompts[1]).toContain("numeric record id");
    expect(prompts[1]).toContain("never a name or label");
  });

  it("stages an edit write with its target ids", async () => {
    let calls = 0;
    const plan = await planErpAction(writeAccess, "Rename lead 42", async () =>
      ++calls === 1
        ? { connectionId: "demo", model: "crm.lead", action: "write" }
        : {
            method: "write",
            model: "crm.lead",
            ids: [42],
            vals: { name: "Renamed" },
            summary: "Rename lead 42",
          },
    );
    expect(plan.kind).toBe("write");
    if (plan.kind !== "write") throw new Error("expected a write plan");
    expect(plan.queries).toEqual([
      { method: "write", model: "crm.lead", ids: [42], vals: { name: "Renamed" } },
    ]);
  });

  it("drops any summary the model offers unasked", async () => {
    const prompts: string[] = [];
    const plan = await planErpAction(writeAccess, "Add a lead", async (prompt) => {
      prompts.push(prompt);
      return prompts.length === 1
        ? { connectionId: "demo", model: "crm.lead", action: "write" }
        : {
            method: "create",
            model: "crm.lead",
            records: [{ name: "Acme" }],
            summary: "Free text",
          };
    });
    expect(plan.kind).toBe("write");
    expect("summary" in plan).toBe(false);
  });

  it("refuses to plan a write on a connection without a writer", async () => {
    let calls = 0;
    await expect(
      planErpAction(access, "Add a lead", async () =>
        ++calls === 1
          ? { connectionId: "demo", model: "crm.lead", action: "write" }
          : { method: "create", model: "crm.lead", records: [{ name: "Acme" }] },
      ),
    ).rejects.toThrow("writes are not enabled");
  });

  it("names the owner action when a write is refused on a read-only connection", async () => {
    let calls = 0;
    const error = await planErpAction(access, "Add a lead", async () =>
      ++calls === 1
        ? { connectionId: "demo", model: "crm.lead", action: "write" }
        : { method: "create", model: "crm.lead", records: [{ name: "Acme" }] },
    ).catch((caught: unknown) => caught);
    expect(String(error)).toContain("owner");
    expect(String(error)).toContain("enable writes");
  });

  it("rejects an invalid or model-switched write draft", async () => {
    for (const draft of [
      { method: "unlink", model: "crm.lead", records: [{ name: "x" }] },
      { method: "create", model: "sale.order", records: [{ name: "x" }] },
      { method: "create", model: "crm.lead", records: [{ "partner_id.name": "x" }] },
      { method: "write", model: "crm.lead", vals: { name: "x" } },
      { method: "create", model: "crm.lead", records: [{ password: "x" }] },
    ]) {
      let calls = 0;
      await expect(
        planErpAction(writeAccess, "Change a lead", async () =>
          ++calls === 1 ? { connectionId: "demo", model: "crm.lead", action: "write" } : draft,
        ),
      ).rejects.toThrow();
    }
  });
});

describe("erpReadPrompt", () => {
  it("steers a superlative question to a descending order on the ranking field", () => {
    const prompt = erpReadPrompt("crm.lead", 20, {}, "fammi una lista dei lead piu' caldi");
    expect(prompt).toContain("superlative");
    expect(prompt).toContain("probability desc nulls last");
    expect(prompt).toContain("keep the domain broad");
  });

  it("steers an exhaustive listing to an open domain", () => {
    const prompt = erpReadPrompt("res.partner", 20, {}, "list all the clients");
    expect(prompt).toContain("exhaustive");
    expect(prompt).toContain("domain is []");
    expect(prompt).toContain("never invent narrowing conditions");
  });

  it("feeds a rejection back without changing the base contract", () => {
    const rejection =
      'Invalid ERP query: unknown field "won_status" on crm.stage (in "stage_id.won_status")';
    const base = erpReadPrompt("crm.lead", 20, {}, "List leads");
    expect(base).not.toContain("rejected");
    const repaired = erpReadPrompt("crm.lead", 20, {}, "List leads", rejection);
    expect(repaired.startsWith(base)).toBe(true);
    expect(repaired).toContain(rejection);
    expect(repaired).toContain("corrected");
  });
});

describe("ranking order", () => {
  const rankReader = {
    ...reader,
    describe: async () => ({
      id: { label: "ID", type: "integer" },
      name: { label: "Name", type: "char" },
      probability: { label: "Probability", type: "float" },
      expected_revenue: { label: "Expected Revenue", type: "monetary" },
    }),
  };
  const rankAccess: ErpAccess = {
    defaultConnectionId: "demo",
    connections: [
      { id: "demo", name: "Demo", models: ["crm.lead"], limit: 20, reader: rankReader },
    ],
  };
  const selection = { connectionId: "demo", model: "crm.lead", action: "read" };
  const unranked = { model: "crm.lead", method: "search_read", domain: [], fields: ["id", "name"] };
  const authorOf = (draft: unknown) => {
    const prompts: string[] = [];
    const author = async (p: string) => {
      prompts.push(p);
      return p.startsWith("Choose one connection") ? selection : draft;
    };
    return { prompts, author };
  };

  it("ranks a superlative question deterministically when the draft carries no order", async () => {
    const { prompts, author } = authorOf(unranked);
    const plan = await planErpAction(rankAccess, "fammi una lista dei lead piu' caldi", author);
    expect(prompts.length).toBe(1);
    if (plan.kind !== "read") throw new Error("expected a read plan");
    expect(plan.query.order).toBe("probability desc nulls last");
  });

  it("overrides a non-desc or non-numeric first order key on a ranking question", async () => {
    for (const order of ["probability asc", "name desc", "stage_id, probability desc"]) {
      const { author } = authorOf({ ...unranked, order });
      const plan = await planErpAction(rankAccess, "the hottest leads", author);
      if (plan.kind !== "read") throw new Error("expected a read plan");
      expect(plan.query.order).toBe("probability desc nulls last");
    }
  });

  it("pins nulls last on a draft that already ranks by a numeric field desc", async () => {
    const { prompts, author } = authorOf({ ...unranked, order: "expected_revenue desc" });
    const plan = await planErpAction(rankAccess, "the hottest leads", author);
    expect(prompts.length).toBe(1);
    if (plan.kind !== "read") throw new Error("expected a read plan");
    expect(plan.query.order).toBe("expected_revenue desc nulls last");
  });

  it("upgrades a plain desc draft so unset values cannot bury the ranking", async () => {
    const { author } = authorOf({ ...unranked, order: "probability desc" });
    const plan = await planErpAction(rankAccess, "the hottest leads", author);
    if (plan.kind !== "read") throw new Error("expected a read plan");
    expect(plan.query.order).toBe("probability desc nulls last");
  });

  it("ranks a value question by revenue, not probability", async () => {
    const { author } = authorOf(unranked);
    const plan = await planErpAction(rankAccess, "the biggest deals", author);
    if (plan.kind !== "read") throw new Error("expected a read plan");
    expect(plan.query.order).toBe("expected_revenue desc nulls last");
  });

  it("leaves a non-ranking question without an order", async () => {
    const { prompts, author } = authorOf(unranked);
    const plan = await planErpAction(rankAccess, "List leads", author);
    expect(prompts.length).toBe(1);
    if (plan.kind !== "read") throw new Error("expected a read plan");
    expect(plan.query.order).toBeUndefined();
  });

  it("does not invent an order when the schema exposes no rankable field", async () => {
    const { author } = authorOf(unranked);
    const plan = await planErpAction(access, "the hottest leads", author);
    if (plan.kind !== "read") throw new Error("expected a read plan");
    expect(plan.query.order).toBeUndefined();
  });

  it("leaves a count query untouched: a count has no order to rank", async () => {
    const { author } = authorOf({ model: "crm.lead", method: "search_count", domain: [] });
    const plan = await planErpAction(rankAccess, "how many hot leads", author);
    if (plan.kind !== "read") throw new Error("expected a read plan");
    expect(plan.query.method).toBe("search_count");
  });
});

describe("exhaustive listing", () => {
  const listReader = {
    ...reader,
    describe: async () => ({
      id: { label: "ID", type: "integer" },
      name: { label: "Name", type: "char" },
      customer_rank: { label: "Customer Rank", type: "integer" },
      probability: { label: "Probability", type: "float" },
    }),
  };
  const listAccess: ErpAccess = {
    defaultConnectionId: "demo",
    connections: [
      { id: "demo", name: "Demo", models: ["res.partner"], limit: 100, reader: listReader },
    ],
  };
  const selection = { connectionId: "demo", model: "res.partner", action: "read" };
  const authorOf = (draft: unknown) => {
    return async (prompt: string) =>
      prompt.startsWith("Choose one connection") ? selection : draft;
  };
  const listing = (domain: unknown) => ({
    model: "res.partner",
    method: "search_read",
    domain,
    fields: ["id", "name"],
  });

  it("drops a narrowing condition the question never names", async () => {
    const author = authorOf(listing([["customer_rank", ">", 0]]));
    const plan = await planErpAction(listAccess, "list all the clients", author);
    if (plan.kind !== "read") throw new Error("expected a read plan");
    expect(plan.query.domain).toEqual([]);
  });

  it("keeps a condition whose value the question names", async () => {
    const author = authorOf(listing([["name", "ilike", "Acme"]]));
    const plan = await planErpAction(listAccess, "list all clients from Acme", author);
    if (plan.kind !== "read") throw new Error("expected a read plan");
    expect(plan.query.domain).toEqual([["name", "ilike", "Acme"]]);
  });

  it("keeps a condition whose field the question names", async () => {
    const author = authorOf(listing([["probability", ">", 50]]));
    const plan = await planErpAction(listAccess, "list all leads with probability over 50", author);
    if (plan.kind !== "read") throw new Error("expected a read plan");
    expect(plan.query.domain).toEqual([["probability", ">", 50]]);
  });

  it("never rewrites a domain that carries prefix operators", async () => {
    const domain: ErpDomain = ["|", ["customer_rank", ">", 0], ["name", "ilike", "x"]];
    const author = authorOf(listing(domain));
    const plan = await planErpAction(listAccess, "list all the clients", author);
    if (plan.kind !== "read") throw new Error("expected a read plan");
    expect(plan.query.domain).toEqual(domain);
  });

  it("leaves a non-exhaustive question's domain alone", async () => {
    const author = authorOf(listing([["customer_rank", ">", 0]]));
    const plan = await planErpAction(listAccess, "show the clients", author);
    if (plan.kind !== "read") throw new Error("expected a read plan");
    expect(plan.query.domain).toEqual([["customer_rank", ">", 0]]);
  });

  it("recognizes the Italian exhaustive quantifiers", async () => {
    const author = authorOf(listing([["customer_rank", ">", 0]]));
    const plan = await planErpAction(listAccess, "elenca tutti i clienti", author);
    if (plan.kind !== "read") throw new Error("expected a read plan");
    expect(plan.query.domain).toEqual([]);
  });
});

describe("selection pinning", () => {
  const partnerAccess: ErpAccess = {
    defaultConnectionId: "demo",
    connections: [{ id: "demo", name: "Demo", models: ["res.partner"], limit: 20, reader }],
  };
  const partnerDraft = {
    model: "res.partner",
    method: "search_read",
    domain: [],
    fields: ["id", "name"],
  };
  const counting = (
    draft: unknown,
    selection: unknown = { connectionId: "demo", model: "res.partner", action: "read" },
  ) => {
    const prompts: string[] = [];
    const author = async (prompt: string) => {
      prompts.push(prompt);
      return prompt.startsWith("Choose one connection") ? selection : draft;
    };
    return { prompts, author };
  };

  it("skips the selection hop when one kind maps to one exposed model", async () => {
    const { prompts, author } = counting(partnerDraft);
    const plan = await planErpAction(partnerAccess, "elenca tutti i clienti", author);

    expect(prompts.length).toBe(1);
    expect(prompts[0]).toContain("Author a read-only Odoo JSON query");
    expect(prompts[0]).toContain("Model is fixed: res.partner");
    if (plan.kind !== "read") throw new Error("expected a read plan");
    expect(plan.connection.id).toBe("demo");
    expect(plan.query.model).toBe("res.partner");
  });

  it("keeps the selection hop for a write question", async () => {
    const { prompts, author } = counting(partnerDraft);
    await planErpAction(partnerAccess, "aggiungi un cliente", author);

    expect(prompts.length).toBe(2);
    expect(prompts[0]).toContain("Choose one connection");
  });

  it("keeps the selection hop when the question names two kinds", async () => {
    const multi: ErpAccess = {
      defaultConnectionId: "demo",
      connections: [
        { id: "demo", name: "Demo", models: ["res.partner", "sale.order"], limit: 20, reader },
      ],
    };
    const { prompts, author } = counting(partnerDraft);
    await planErpAction(multi, "clienti e ordini", author);

    expect(prompts.length).toBe(2);
  });

  it("keeps the selection hop when two candidate models are exposed", async () => {
    const products: ErpAccess = {
      defaultConnectionId: "demo",
      connections: [
        {
          id: "demo",
          name: "Demo",
          models: ["product.product", "product.template"],
          limit: 20,
          reader,
        },
      ],
    };
    const { prompts, author } = counting(
      { model: "product.template", method: "search_read", domain: [], fields: ["id", "name"] },
      { connectionId: "demo", model: "product.template", action: "read" },
    );
    await planErpAction(products, "show the products", author);

    expect(prompts.length).toBe(2);
    expect(prompts[0]).toContain("Choose one connection");
  });

  it("keeps the selection hop when the kind's model is not exposed", async () => {
    const { prompts, author } = counting(partnerDraft);
    const plan = await planErpAction(access, "elenca tutti i clienti", author);

    expect(prompts[0]).toContain("Choose one connection");
    expect(plan.kind).toBe("unavailable");
  });

  it("pins the default connection when several expose the model", async () => {
    const two: ErpAccess = {
      defaultConnectionId: "second",
      connections: [
        { id: "first", name: "First", models: ["crm.lead"], limit: 20, reader },
        { id: "second", name: "Second", models: ["crm.lead"], limit: 20, reader },
      ],
    };
    const prompts: string[] = [];
    const plan = await planErpAction(two, "the hottest leads", async (prompt) => {
      prompts.push(prompt);
      return readDraft;
    });

    expect(prompts.length).toBe(1);
    if (plan.kind !== "read") throw new Error("expected a read plan");
    expect(plan.connection.id).toBe("second");
  });
});

describe("required link resolution", () => {
  // sale.order as the live demo describes it: partner_id is a required editable
  // link with no default; the invoice and delivery addresses are required yet
  // computed from the customer (depends non-empty, readonly false); company_id is
  // required and editable but defaults to the user's company; the order date is a
  // required scalar Odoo defaults itself.
  const orderSchema = {
    id: { label: "ID", type: "integer" },
    name: { label: "Name", type: "char" },
    partner_id: { label: "Customer", type: "many2one", relation: "res.partner", required: true },
    partner_invoice_id: {
      label: "Invoice Address",
      type: "many2one",
      relation: "res.partner",
      required: true,
      computed: true,
    },
    partner_shipping_id: {
      label: "Delivery Address",
      type: "many2one",
      relation: "res.partner",
      required: true,
      computed: true,
    },
    company_id: { label: "Company", type: "many2one", relation: "res.company", required: true },
    date_order: { label: "Order Date", type: "datetime", required: true },
  };
  const selection = { connectionId: "demo", model: "sale.order", action: "write" };

  function fixture(opts: {
    partners?: Record<string, unknown>[];
    models?: string[];
    readThrows?: boolean;
    vals?: Record<string, unknown>;
    method?: "create" | "write";
    pageSize?: number;
  }) {
    const reads: ErpReadQuery[] = [];
    const orderReader = {
      describe: async () => orderSchema,
      identity: async () => ({ userId: 8, companyIds: [1] }),
      read: async (query: ErpReadQuery) => {
        reads.push(query);
        if (opts.readThrows) throw new Error("transport down");
        const partners = opts.partners ?? [];
        // The relation answers a name search with the names that match it, an
        // id search with that record, and a blank domain with the first page.
        let pattern: string | undefined;
        let wantedId: number | undefined;
        for (const token of query.domain) {
          if (!Array.isArray(token)) continue;
          const [field, operator, operand] = token;
          if (field === "name" && operator === "ilike" && typeof operand === "string")
            pattern = operand.toLowerCase();
          if (field === "id" && operator === "=" && typeof operand === "number") wantedId = operand;
        }
        if (wantedId !== undefined) {
          return { records: partners.filter((partner) => partner.id === wantedId) };
        }
        if (pattern !== undefined) {
          return {
            records: partners.filter((partner) =>
              String(partner.name ?? "")
                .toLowerCase()
                .includes(pattern),
            ),
          };
        }
        return { records: partners.slice(0, opts.pageSize ?? partners.length) };
      },
    };
    const fixtureAccess: ErpAccess = {
      defaultConnectionId: "demo",
      connections: [
        {
          id: "demo",
          name: "Demo",
          models: opts.models ?? ["sale.order", "res.partner"],
          limit: 20,
          reader: orderReader,
          writer,
        },
      ],
    };
    const draft =
      opts.method === "write"
        ? {
            method: "write",
            model: "sale.order",
            ids: [7],
            vals: opts.vals ?? { name: "PREV-2024-001" },
          }
        : {
            method: "create",
            model: "sale.order",
            records: [opts.vals ?? { name: "PREV-2024-001" }],
          };
    const author = async (prompt: string) =>
      prompt.startsWith("Choose one connection") ? selection : draft;
    return { access: fixtureAccess, author, reads };
  }

  it("resolves a uniquely named customer and injects its id, leaving computed/scalar required fields to Odoo", async () => {
    const { access, author, reads } = fixture({
      partners: [
        { id: 183, name: "Mario Rossi" },
        { id: 5, name: "Azure Interior" },
      ],
    });
    const plan = await planErpAction(
      access,
      "crea un preventivo PREV-2024-001 per Mario Rossi",
      author,
    );
    expect(plan.kind).toBe("write");
    if (plan.kind !== "write") throw new Error("expected a write plan");
    expect(createdValues(plan)).toEqual({ name: "PREV-2024-001", partner_id: 183 });
    expect(reads.every((read) => read.model === "res.partner")).toBe(true);
    // The customer is asked for by name, not found on a blind page.
    expect(reads.some((read) => JSON.stringify(read.domain).includes("Mario Rossi"))).toBe(true);
  });

  it("finds a customer the first page of the relation does not hold", async () => {
    const { access, author, reads } = fixture({
      partners: [
        { id: 5, name: "Azure Interior" },
        { id: 183, name: "Mario Rossi" },
      ],
      pageSize: 1,
    });
    const plan = await planErpAction(access, "crea un preventivo per Mario Rossi", author);
    expect(plan.kind).toBe("write");
    if (plan.kind !== "write") throw new Error("expected a write plan");
    expect(createdValues(plan).partner_id).toBe(183);
    // The blank page never held the customer, and it was never read for it.
    expect(reads.every((read) => read.domain.length > 0)).toBe(true);
  });

  it("prefers the uniquely longest name when several partners match the question", async () => {
    const { access, author } = fixture({
      partners: [
        { id: 10, name: "Mario" },
        { id: 183, name: "Mario Rossi" },
      ],
    });
    const plan = await planErpAction(access, "crea un preventivo per Mario Rossi", author);
    expect(plan.kind).toBe("write");
    if (plan.kind !== "write") throw new Error("expected a write plan");
    expect(createdValues(plan).partner_id).toBe(183);
  });

  it("asks for the customer when two equally specific names match", async () => {
    const { access, author } = fixture({
      partners: [
        { id: 10, name: "Mario Rossi" },
        { id: 11, name: "Mario Verdi" },
      ],
    });
    const plan = await planErpAction(
      access,
      "crea un preventivo per Mario Rossi e Mario Verdi",
      author,
    );
    expect(plan.kind).toBe("needs_input");
    if (plan.kind !== "needs_input") throw new Error("expected a needs_input plan");
    expect(plan.fields).toEqual([{ field: "partner_id", label: "Customer" }]);
  });

  it("asks when no partner name appears in the question", async () => {
    const { access, author, reads } = fixture({ partners: [{ id: 183, name: "Mario Rossi" }] });
    const plan = await planErpAction(access, "crea un preventivo PREV-2024-001", author);
    expect(plan.kind).toBe("needs_input");
    // The names the question carries find nothing, so the relation's first page
    // is read as the last resort.
    expect(reads.length).toBeGreaterThan(0);
    expect(reads[reads.length - 1]?.domain).toEqual([]);
    // Only the direct customer link is asked: the computed invoice and delivery
    // addresses are derived by Odoo from it, never requested of the reader.
    if (plan.kind !== "needs_input") throw new Error("expected a needs_input plan");
    expect(plan.fields).toEqual([{ field: "partner_id", label: "Customer" }]);
  });

  it("asks without reading when the relation model is not exposed", async () => {
    const { access, author, reads } = fixture({
      models: ["sale.order"],
      partners: [{ id: 183, name: "Mario Rossi" }],
    });
    const plan = await planErpAction(access, "crea un preventivo per Mario Rossi", author);
    expect(plan.kind).toBe("needs_input");
    expect(reads).toHaveLength(0);
  });

  it("verifies a link the draft already sets against the name the question carries", async () => {
    const { access, author, reads } = fixture({
      vals: { name: "PREV-2024-001", partner_id: 183 },
      partners: [{ id: 183, name: "Mario Rossi" }],
    });
    const plan = await planErpAction(access, "crea un preventivo per Mario Rossi", author);
    expect(plan.kind).toBe("write");
    if (plan.kind !== "write") throw new Error("expected a write plan");
    expect(createdValues(plan)).toEqual({ name: "PREV-2024-001", partner_id: 183 });
    // The id is checked against the name the question carries, not trusted.
    expect(reads.some((read) => JSON.stringify(read.domain).includes("Mario Rossi"))).toBe(true);
  });

  it("overrides a guessed customer id with the record the question names", async () => {
    const { access, author } = fixture({
      vals: { name: "PREV-2024-001", partner_id: 7 },
      partners: [{ id: 183, name: "Mario Rossi" }],
    });
    const plan = await planErpAction(access, "crea un preventivo per Mario Rossi", author);
    expect(plan.kind).toBe("write");
    if (plan.kind !== "write") throw new Error("expected a write plan");
    expect(createdValues(plan)).toEqual({ name: "PREV-2024-001", partner_id: 183 });
  });

  it("asks when the guessed customer names no record the question describes", async () => {
    const { access, author } = fixture({
      vals: { name: "PREV-2024-001", partner_id: 7 },
      partners: [{ id: 7, name: "Silkode Demo" }],
    });
    const plan = await planErpAction(access, "crea un preventivo per Vauxoo", author);
    expect(plan.kind).toBe("needs_input");
    if (plan.kind !== "needs_input") throw new Error("expected a needs_input plan");
    expect(plan.fields).toEqual([{ field: "partner_id", label: "Customer" }]);
  });

  it("keeps a customer id the question itself names", async () => {
    const { access, author } = fixture({
      vals: { name: "PREV-2024-001", partner_id: 42 },
      partners: [{ id: 42, name: "Silkode Demo" }],
    });
    const plan = await planErpAction(access, "crea un preventivo per il partner 42", author);
    expect(plan.kind).toBe("write");
    if (plan.kind !== "write") throw new Error("expected a write plan");
    expect(createdValues(plan)).toEqual({ name: "PREV-2024-001", partner_id: 42 });
  });

  it("keeps a customer id whose record the question names in another case", async () => {
    const { access, author } = fixture({
      vals: { name: "PREV-2024-001", partner_id: 15 },
      partners: [
        { id: 5, name: "Azure Interior" },
        { id: 15, name: "Beta Corp" },
      ],
      pageSize: 1,
    });
    const plan = await planErpAction(access, "crea un preventivo per beta corp", author);
    expect(plan.kind).toBe("write");
    if (plan.kind !== "write") throw new Error("expected a write plan");
    expect(createdValues(plan).partner_id).toBe(15);
  });

  it("corrects the customer of an edit to the record the question names", async () => {
    const { access, author } = fixture({
      method: "write",
      vals: { partner_id: 7 },
      partners: [{ id: 183, name: "Mario Rossi" }],
    });
    const plan = await planErpAction(
      access,
      "cambia il cliente del preventivo 7 in Mario Rossi",
      author,
    );
    expect(plan.kind).toBe("write");
    if (plan.kind !== "write") throw new Error("expected a write plan");
    expect(writtenValues(plan)).toEqual({ partner_id: 183 });
  });

  it("leaves the company-scope link to Odoo rather than asking the reader for it", async () => {
    const { access, author, reads } = fixture({
      vals: { name: "PREV-2024-001", partner_id: 183 },
      partners: [{ id: 183, name: "Mario Rossi" }],
    });
    const plan = await planErpAction(access, "crea un preventivo per Mario Rossi", author);
    expect(plan.kind).toBe("write");
    if (plan.kind !== "write") throw new Error("expected a write plan");
    // company_id is required and editable but defaults to the user's company:
    // it is neither flagged as missing nor resolved with a read.
    expect(createdValues(plan)).toEqual({ name: "PREV-2024-001", partner_id: 183 });
    expect(reads.every((read) => read.model === "res.partner")).toBe(true);
  });

  it("asks when the resolution read fails rather than staging a doomed create", async () => {
    const { access, author, reads } = fixture({ readThrows: true });
    const plan = await planErpAction(access, "crea un preventivo per Mario Rossi", author);
    expect(plan.kind).toBe("needs_input");
    expect(reads).toHaveLength(1);
  });

  it("skips the guard for an edit: the record already carries its required links", async () => {
    const { access, author, reads } = fixture({ method: "write", vals: { name: "Renamed" } });
    const plan = await planErpAction(access, "rinomina l'ordine 7", author);
    expect(plan.kind).toBe("write");
    if (plan.kind !== "write") throw new Error("expected a write plan");
    expect(plan.queries).toEqual([
      { method: "write", model: "sale.order", ids: [7], vals: { name: "Renamed" } },
    ]);
    expect(reads).toHaveLength(0);
  });
});

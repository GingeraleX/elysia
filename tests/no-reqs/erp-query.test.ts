import { describe, expect, it } from "bun:test";
import { erpReadPrompt, planErpAction } from "../../src/application/erp/erp-query";
import type { ErpAccess } from "../../src/application/erp/erp-access";
import type { ErpDomain } from "../../src/domain/erp/erp-reader";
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
    const plan = await planErpAction(access, "List leads", async () =>
      ++calls === 1 ? { connectionId: "demo", model: "crm.lead" } : readDraft,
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
        planErpAction(access, "Read leads", async () =>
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
      await planErpAction(fixture, "List leads", async (prompt) => {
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
            vals: { name: "Acme" },
            summary: "Create lead Acme",
          };
    });
    expect(plan.kind).toBe("write");
    if (plan.kind !== "write") throw new Error("expected a write plan");
    expect(plan.connection.id).toBe("demo");
    expect(plan.query).toEqual({ method: "create", model: "crm.lead", vals: { name: "Acme" } });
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
            vals: { name: "Acme" },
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
    expect(plan.query).toEqual({
      method: "write",
      model: "crm.lead",
      ids: [42],
      vals: { name: "Renamed" },
    });
  });

  it("drops any summary the model offers unasked", async () => {
    const prompts: string[] = [];
    const plan = await planErpAction(writeAccess, "Add a lead", async (prompt) => {
      prompts.push(prompt);
      return prompts.length === 1
        ? { connectionId: "demo", model: "crm.lead", action: "write" }
        : { method: "create", model: "crm.lead", vals: { name: "Acme" }, summary: "Free text" };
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
          : { method: "create", model: "crm.lead", vals: { name: "Acme" } },
      ),
    ).rejects.toThrow("writes are not enabled");
  });

  it("names the owner action when a write is refused on a read-only connection", async () => {
    let calls = 0;
    const error = await planErpAction(access, "Add a lead", async () =>
      ++calls === 1
        ? { connectionId: "demo", model: "crm.lead", action: "write" }
        : { method: "create", model: "crm.lead", vals: { name: "Acme" } },
    ).catch((caught: unknown) => caught);
    expect(String(error)).toContain("owner");
    expect(String(error)).toContain("enable writes");
  });

  it("rejects an invalid or model-switched write draft", async () => {
    for (const draft of [
      { method: "unlink", model: "crm.lead", vals: { name: "x" } },
      { method: "create", model: "sale.order", vals: { name: "x" } },
      { method: "create", model: "crm.lead", vals: { "partner_id.name": "x" } },
      { method: "write", model: "crm.lead", vals: { name: "x" } },
      { method: "create", model: "crm.lead", vals: { password: "x" } },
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
      return prompts.length === 1 ? selection : draft;
    };
    return { prompts, author };
  };

  it("ranks a superlative question deterministically when the draft carries no order", async () => {
    const { prompts, author } = authorOf(unranked);
    const plan = await planErpAction(rankAccess, "fammi una lista dei lead piu' caldi", author);
    expect(prompts.length).toBe(2);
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
    expect(prompts.length).toBe(2);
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
    expect(prompts.length).toBe(2);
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
    let calls = 0;
    return async () => (++calls === 1 ? selection : draft);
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

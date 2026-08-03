import { describe, expect, it } from "bun:test";
import type { ErpConnection } from "@enviria/contracts";
import { createOdooClient } from "../../src/infrastructure/erp/odoo-reader";

const connection: ErpConnection = {
  id: "demo",
  name: "Demo",
  provider: "odoo",
  enabled: true,
  endpoint: "http://odoo:8069",
  database: "tenant_demo",
  host: "",
  companyIds: [1],
  limit: 20,
  models: ["sale.order", "res.partner"],
  credentials: [{ id: "sales", name: "Sales", apiKey: "private-erp-test-key", userIds: ["u"] }],
};

// sale.order as the live demo describes it: the customer is a direct required
// link; the invoice and delivery addresses are required yet computed from the
// customer (depends non-empty, readonly false); a non-boolean flag is noise.
const fieldsPayload = {
  id: { string: "ID", type: "integer", required: false, readonly: true, depends: [] },
  name: { string: "Name", type: "char", required: false, readonly: false, depends: [] },
  partner_id: {
    string: "Customer",
    type: "many2one",
    relation: "res.partner",
    required: true,
    readonly: false,
    depends: [],
  },
  partner_invoice_id: {
    string: "Invoice Address",
    type: "many2one",
    relation: "res.partner",
    required: true,
    readonly: false,
    depends: ["partner_id"],
  },
  partner_shipping_id: {
    string: "Delivery Address",
    type: "many2one",
    relation: "res.partner",
    required: true,
    readonly: false,
    depends: ["partner_id"],
  },
  weird: { string: "Weird", type: "char", required: "yes", readonly: 1, depends: "nope" },
  // crm.lead as the demo describes it: the opportunity's title is derived from
  // the contact, so Odoo reports it computed, yet it refuses the record
  // without it — a derived scalar the reader supplies is the reader's to set.
  title: {
    string: "Opportunity",
    type: "char",
    required: true,
    readonly: false,
    depends: ["contact_name"],
  },
};

describe("Odoo describe required/readonly/computed metadata", () => {
  it("requests the flags and surfaces only the true ones the guard needs", async () => {
    let url = "";
    let body: { attributes?: string[] } = {};
    const fetcher = (async (input, init) => {
      url = String(input);
      body = JSON.parse(String(init?.body)) as { attributes?: string[] };
      return new Response(JSON.stringify(fieldsPayload), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    const client = createOdooClient(connection, "private-erp-test-key", fetcher);
    const schema = await client.describe("sale.order");

    expect(url).toBe("http://odoo:8069/json/2/sale.order/fields_get");
    expect(body.attributes).toEqual([
      "string",
      "type",
      "relation",
      "required",
      "readonly",
      "depends",
    ]);
    // The editable required link the guard resolves.
    expect(schema.partner_id?.required).toBe(true);
    expect(schema.partner_id?.readonly).toBeUndefined();
    expect(schema.partner_id?.computed).toBeUndefined();
    expect(schema.partner_id?.relation).toBe("res.partner");
    // A required computed link is derived by Odoo, never asked of the reader:
    // it reports readonly false, so depends is the signal that locks it.
    expect(schema.partner_invoice_id?.required).toBe(true);
    expect(schema.partner_invoice_id?.readonly).toBeUndefined();
    expect(schema.partner_invoice_id?.computed).toBe(true);
    expect(schema.partner_shipping_id?.computed).toBe(true);
    // False flags are omitted, and a non-boolean is ignored rather than trusted.
    expect(schema.name?.required).toBeUndefined();
    expect(schema.name?.readonly).toBeUndefined();
    expect(schema.name?.computed).toBeUndefined();
    expect(schema.weird?.required).toBeUndefined();
    expect(schema.weird?.readonly).toBeUndefined();
    expect(schema.weird?.computed).toBeUndefined();
    expect(schema.id?.readonly).toBe(true);
    expect(schema.id?.computed).toBeUndefined();
  });
});

describe("Odoo write readonly/computed guard", () => {
  // A create the model authored with computed links Odoo derives itself: the
  // invoice and delivery addresses follow the customer, so sending them is
  // rejected on approval even though fields_get reports them editable.
  const writable: ErpConnection = { ...connection, allowWrites: true };

  function writeClient(sent: { vals?: Record<string, unknown> }) {
    const fetcher = (async (input, init) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      const json = (value: unknown) =>
        new Response(JSON.stringify(value), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      if (url.endsWith("/res.users/context_get")) return json({ uid: 8, allowed_company_ids: [1] });
      if (url.endsWith("/fields_get")) return json(fieldsPayload);
      if (url.endsWith("/create")) {
        sent.vals = (body.vals_list as Record<string, unknown>[])[0];
        return json([99]);
      }
      if (url.endsWith("/write")) {
        sent.vals = body.vals as Record<string, unknown>;
        return json(true);
      }
      throw new Error(`unexpected request ${url}`);
    }) as typeof fetch;
    return createOdooClient(writable, "private-erp-test-key", fetcher);
  }

  it("drops computed address links from a create so Odoo derives them", async () => {
    const sent: { vals?: Record<string, unknown> } = {};
    const client = writeClient(sent);
    const result = await client.write({
      method: "create",
      model: "sale.order",
      records: [
        {
          name: "PREV-2024-002",
          partner_id: 183,
          partner_invoice_id: 183,
          partner_shipping_id: 183,
        },
      ],
    });
    expect(result.ids).toEqual([99]);
    expect(sent.vals).toEqual({ name: "PREV-2024-002", partner_id: 183 });
  });

  it("drops a computed field from an update too", async () => {
    const sent: { vals?: Record<string, unknown> } = {};
    const client = writeClient(sent);
    const result = await client.write({
      method: "write",
      model: "sale.order",
      ids: [99],
      vals: { name: "Renamed", partner_invoice_id: 183 },
    });
    expect(result.ids).toEqual([99]);
    expect(sent.vals).toEqual({ name: "Renamed" });
  });

  it("drops a genuinely readonly field as well", async () => {
    const sent: { vals?: Record<string, unknown> } = {};
    const client = writeClient(sent);
    await client.write({
      method: "create",
      model: "sale.order",
      records: [{ name: "PREV-2024-002", partner_id: 183, id: 9 }],
    });
    expect(sent.vals).toEqual({ name: "PREV-2024-002", partner_id: 183 });
  });

  it("keeps a field whose flags are noise, not true booleans or a real depends", async () => {
    const sent: { vals?: Record<string, unknown> } = {};
    const client = writeClient(sent);
    await client.write({
      method: "create",
      model: "sale.order",
      records: [{ name: "PREV-2024-002", partner_id: 183, weird: "kept" }],
    });
    expect(sent.vals).toEqual({ name: "PREV-2024-002", partner_id: 183, weird: "kept" });
  });

  it("keeps a required computed scalar, which Odoo refuses the record without", async () => {
    const sent: { vals?: Record<string, unknown> } = {};
    const client = writeClient(sent);
    await client.write({
      method: "create",
      model: "sale.order",
      records: [{ name: "PREV-2024-002", partner_id: 183, title: "TEST-DELTA" }],
    });
    expect(sent.vals).toEqual({ name: "PREV-2024-002", partner_id: 183, title: "TEST-DELTA" });
  });
});

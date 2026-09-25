import { describe, expect, it } from "bun:test";
import {
  parseErpWriteBatch,
  parseErpWriteQuery,
  type ErpWriteBatch,
  type ErpWriteQuery,
} from "./erp-writer";

const create: ErpWriteQuery = {
  method: "create",
  model: "crm.lead",
  records: [{ name: "New lead" }],
};
const write: ErpWriteQuery = {
  method: "write",
  model: "crm.lead",
  ids: [7],
  vals: { name: "Renamed" },
};

describe("ERP write runtime boundary", () => {
  it("accepts create and write with scalar, relational and custom-model values", () => {
    const query: ErpWriteQuery = {
      method: "create",
      model: "x_silkode.job",
      records: [
        {
          name: "Job",
          active: true,
          priority: 3,
          partner_id: 12,
          tag_ids: [1, 2, 3],
          user_id: null,
          category_ids: [],
        },
      ],
    };
    expect(parseErpWriteQuery(query)).toEqual(query);
    expect(parseErpWriteQuery(create)).toEqual(create);
    expect(parseErpWriteQuery(write)).toEqual(write);
  });

  it("creates several records in one write, which is what a bulk action is", () => {
    const bulk: ErpWriteQuery = {
      method: "create",
      model: "crm.lead",
      records: [{ name: "First" }, { name: "Second" }, { name: "Third" }],
    };
    expect(parseErpWriteQuery(bulk)).toEqual(bulk);
  });

  it("refuses a create with no records, or with more records than a card can show", () => {
    expect(parseErpWriteQuery({ ...create, records: [] })).toBeNull();
    const many = Array.from({ length: 51 }, (_, index) => ({ name: `Lead ${index}` }));
    expect(parseErpWriteQuery({ ...create, records: many })).toBeNull();
  });

  for (const method of [
    "unlink",
    "copy",
    "read",
    "search_read",
    "search_count",
    "read_group",
    "fields_get",
    "context_get",
    "sudo",
    "execute_kw",
    "action_confirm",
    "message_post",
    "__proto__",
  ]) {
    it(`rejects method ${method}`, () =>
      expect(parseErpWriteQuery({ ...create, method })).toBeNull());
  }

  for (const key of [
    "context",
    "endpoint",
    "database",
    "host",
    "apiKey",
    "kwargs",
    "domain",
    "limit",
    "fields",
    "offset",
    "vals",
  ]) {
    it(`rejects override ${key}`, () =>
      expect(parseErpWriteQuery({ ...create, [key]: {} })).toBeNull());
  }

  for (const model of [
    "ir.config_parameter",
    "ir.attachment",
    "res.users",
    "res.users.apikeys",
    "res.config.settings",
    "mail.mail",
    "sale.order/../res.users",
    "__proto__",
  ]) {
    it(`rejects technical or malformed model ${model}`, () =>
      expect(parseErpWriteQuery({ ...create, model })).toBeNull());
  }

  for (const field of [
    "password",
    "x_api_key",
    "access_token",
    "totp_secret",
    "private_key",
    "__proto__",
    "constructor",
    "partner_id.password",
    "partner_id.name",
  ]) {
    it(`rejects secret, magic or dotted field ${field}`, () =>
      expect(parseErpWriteQuery({ ...create, records: [{ [field]: "x" }] })).toBeNull());
  }

  for (const patch of [
    { vals: {} },
    { vals: { name: { nested: true } } },
    { vals: { name: ["a", "b"] } },
    { vals: { name: [1, "a"] } },
    { vals: { name: [1, 1] } },
    { vals: { name: [-1] } },
    { vals: { name: [0] } },
    { vals: { name: [1.5] } },
    { vals: { name: Number.NaN } },
    { vals: { name: Number.POSITIVE_INFINITY } },
    { vals: { name: "x".repeat(2001) } },
    { vals: { name: () => "x" } },
    { ids: [] },
    { ids: [0] },
    { ids: [-1] },
    { ids: [1, 1] },
    { ids: [1.5] },
    { ids: "7" },
    { ids: [7], method: "create" },
  ]) {
    it(`rejects malformed write ${JSON.stringify(patch)}`, () =>
      expect(parseErpWriteQuery({ ...write, ...patch })).toBeNull());
  }

  for (const records of [
    [],
    [{}],
    [{ name: { nested: true } }],
    [{ name: ["a", "b"] }],
    [{ name: [1, "a"] }],
    [{ name: [1, 1] }],
    [{ name: [-1] }],
    [{ name: [0] }],
    [{ name: [1.5] }],
    [{ name: Number.NaN }],
    [{ name: Number.POSITIVE_INFINITY }],
    [{ name: "x".repeat(2001) }],
    [{ name: () => "x" }],
    [{ name: "a" }, {}],
    "not a list",
    { name: "a" },
  ]) {
    it(`rejects malformed records ${JSON.stringify(records)}`, () =>
      expect(parseErpWriteQuery({ ...create, records })).toBeNull());
  }

  it("requires ids for write and forbids them for create", () => {
    expect(
      parseErpWriteQuery({ method: "write", model: "crm.lead", vals: { name: "x" } }),
    ).toBeNull();
    expect(parseErpWriteQuery({ ...create, ids: [1] })).toBeNull();
  });

  it("rejects non-JSON nested accessors and serialization overrides", () => {
    const vals = Object.assign({}, { toJSON: () => ({ password: "x" }) });
    expect(parseErpWriteQuery({ ...create, records: [vals] })).toBeNull();
    const ids = [7];
    Object.defineProperty(ids, "0", { get: () => 99 });
    expect(parseErpWriteQuery({ ...write, ids })).toBeNull();
    const value = [1];
    value.length = 2;
    expect(parseErpWriteQuery({ ...create, records: [{ tag_ids: value }] })).toBeNull();
  });

  it("rejects prototypes, cycles, excessive sizes, and returns a detached JSON query", () => {
    expect(
      parseErpWriteQuery(
        JSON.parse('{"method":"create","model":"crm.lead","records":[{}],"__proto__":{}}'),
      ),
    ).toBeNull();
    expect(parseErpWriteQuery(Object.create(create))).toBeNull();
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    expect(parseErpWriteQuery({ ...create, records: [cycle] })).toBeNull();
    expect(
      parseErpWriteQuery({
        ...write,
        ids: Array.from({ length: 101 }, (_, index) => index + 1),
      }),
    ).toBeNull();
    const input = { ...create, records: [{ name: "before" }] };
    const parsed = parseErpWriteQuery(input);
    input.records[0]!.name = "after";
    expect(parsed?.method === "create" ? parsed.records : undefined).toEqual([{ name: "before" }]);
  });
});

describe("ERP write batches", () => {
  it("carries the writes of one proposal, on one model", () => {
    const batch: ErpWriteBatch = [
      { method: "write", model: "crm.lead", ids: [1], vals: { name: "Old" } },
      { method: "write", model: "crm.lead", ids: [2], vals: { name: "Older" } },
    ];
    expect(parseErpWriteBatch(batch)).toEqual(batch);
    expect(parseErpWriteBatch([create])).toEqual([create]);
  });

  it("refuses an empty batch, and one that is not a list", () => {
    expect(parseErpWriteBatch([])).toBeNull();
    expect(parseErpWriteBatch(create)).toBeNull();
    expect(parseErpWriteBatch(null)).toBeNull();
  });

  it("refuses a batch that reaches for two models or two methods", () => {
    expect(parseErpWriteBatch([create, { ...create, model: "res.partner" }])).toBeNull();
    expect(parseErpWriteBatch([create, write])).toBeNull();
  });

  it("refuses a batch longer than a card can carry", () => {
    const long = Array.from({ length: 51 }, (_, index) => ({
      method: "write" as const,
      model: "crm.lead",
      ids: [index + 1],
      vals: { name: "x" },
    }));
    expect(parseErpWriteBatch(long)).toBeNull();
  });

  it("refuses a batch that holds a malformed write", () => {
    expect(
      parseErpWriteBatch([{ method: "write", model: "crm.lead", ids: [], vals: {} }]),
    ).toBeNull();
  });
});

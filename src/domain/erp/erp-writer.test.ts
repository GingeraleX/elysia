import { describe, expect, it } from "bun:test";
import { parseErpWriteQuery, type ErpWriteQuery } from "./erp-writer";

const create: ErpWriteQuery = { method: "create", model: "crm.lead", vals: { name: "New lead" } };
const write: ErpWriteQuery = { method: "write", model: "crm.lead", ids: [7], vals: { name: "Renamed" } };

describe("ERP write runtime boundary", () => {
  it("accepts create and write with scalar, relational and custom-model values", () => {
    const query: ErpWriteQuery = {
      method: "create",
      model: "x_silkode.job",
      vals: {
        name: "Job",
        active: true,
        priority: 3,
        partner_id: 12,
        tag_ids: [1, 2, 3],
        user_id: null,
        category_ids: [],
      },
    };
    expect(parseErpWriteQuery(query)).toEqual(query);
    expect(parseErpWriteQuery(create)).toEqual(create);
    expect(parseErpWriteQuery(write)).toEqual(write);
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
      expect(parseErpWriteQuery({ ...create, vals: { [field]: "x" } })).toBeNull());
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

  it("requires ids for write and forbids them for create", () => {
    expect(parseErpWriteQuery({ method: "write", model: "crm.lead", vals: { name: "x" } })).toBeNull();
    expect(parseErpWriteQuery({ ...create, ids: [1] })).toBeNull();
  });

  it("rejects non-JSON nested accessors and serialization overrides", () => {
    const vals = Object.assign({}, { toJSON: () => ({ password: "x" }) });
    expect(parseErpWriteQuery({ ...create, vals })).toBeNull();
    const ids = [7];
    Object.defineProperty(ids, "0", { get: () => 99 });
    expect(parseErpWriteQuery({ ...write, ids })).toBeNull();
    const value = [1];
    value.length = 2;
    expect(parseErpWriteQuery({ ...create, vals: { tag_ids: value } })).toBeNull();
  });

  it("rejects prototypes, cycles, excessive sizes, and returns a detached JSON query", () => {
    expect(
      parseErpWriteQuery(JSON.parse('{"method":"create","model":"crm.lead","vals":{},"__proto__":{}}')),
    ).toBeNull();
    expect(parseErpWriteQuery(Object.create(create))).toBeNull();
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    expect(parseErpWriteQuery({ ...create, vals: cycle })).toBeNull();
    expect(
      parseErpWriteQuery({
        ...write,
        ids: Array.from({ length: 101 }, (_, index) => index + 1),
      }),
    ).toBeNull();
    const input = { ...create, vals: { name: "before" } };
    const parsed = parseErpWriteQuery(input);
    input.vals.name = "after";
    expect(parsed?.vals).toEqual({ name: "before" });
  });
});
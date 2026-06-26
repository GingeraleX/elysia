import { describe, expect, it } from "bun:test";
import { parseErpReadQuery, type ErpReadQuery } from "./erp-reader";
import { isAllowedErpModel, isSafeErpField } from "./erp-policy";

const base = { method: "search_read", model: "sale.order", domain: [] };

describe("ERP query runtime boundary", () => {
  it("accepts bounded JSON predicates, logical operators, and custom models", () => {
    const query: ErpReadQuery = {
      ...base,
      method: "search_read",
      model: "x_silkode.job",
      fields: ["id", "name"],
      domain: [
        "|",
        ["name", "ilike", "sale"],
        "&",
        ["amount_total", ">", 2],
        ["partner_id.country_id.code", "in", ["IT", "FR"]],
      ],
      order: "name asc, id DESC",
      limit: 100,
    };
    expect(parseErpReadQuery(query)).toEqual(query);
    expect(parseErpReadQuery({ ...base, method: "search_count" })).not.toBeNull();
    expect(
      parseErpReadQuery({
        ...base,
        method: "read_group",
        fields: ["amount_total:sum"],
        groupBy: ["date_order:month"],
      }),
    ).not.toBeNull();
  });

  for (const method of [
    "create",
    "write",
    "unlink",
    "copy",
    "read",
    "fields_get",
    "context_get",
    "sudo",
    "search",
    "execute_kw",
    "action_confirm",
    "__proto__",
  ]) {
    it(`rejects user method ${method}`, () =>
      expect(parseErpReadQuery({ ...base, method })).toBeNull());
  }
  for (const key of [
    "context",
    "ids",
    "endpoint",
    "database",
    "host",
    "apiKey",
    "kwargs",
    "offset",
  ]) {
    it(`rejects override ${key}`, () =>
      expect(parseErpReadQuery({ ...base, [key]: {} })).toBeNull());
  }
  for (const model of [
    "ir.config_parameter",
    "ir.attachment",
    "res.users",
    "res.users.apikeys",
    "res.config.settings",
    "res.config",
    "base.automation",
    "mail.mail",
    "sale.order/../res.users",
    "sale%2eorder",
    "__proto__",
  ]) {
    it(`rejects technical or malformed model ${model}`, () => {
      expect(parseErpReadQuery({ ...base, model })).toBeNull();
      expect(isAllowedErpModel(model, [model])).toBe(false);
    });
  }
  it("requires an exact owner model allowlist including custom models", () => {
    expect(isAllowedErpModel("x_silkode.job", ["x_silkode.job"])).toBe(true);
    expect(isAllowedErpModel("sale.order.line", ["sale.order"])).toBe(false);
  });
  for (const field of [
    "password",
    "x_api_key",
    "access_token",
    "totp_secret",
    "oauth_access_token",
    "x_studio_password",
    "private_key",
    "__proto__",
    "constructor",
    "partner_id.password",
  ]) {
    it(`rejects secret or magic field ${field}`, () => {
      expect(isSafeErpField(field)).toBe(false);
      expect(parseErpReadQuery({ ...base, fields: [field] })).toBeNull();
      expect(parseErpReadQuery({ ...base, domain: [[field, "=", "x"]] })).toBeNull();
    });
  }
  for (const patch of [
    { limit: 0 },
    { limit: -1 },
    { limit: 1.5 },
    { limit: 101 },
    { limit: "10" },
    { fields: [] },
    { fields: ["name", "name"] },
    { order: "name; DROP TABLE sale_order" },
    { order: "name desc nulls middle" },
    { order: "random()" },
    { fields: ["name%00"] },
    { domain: "[]" },
    { domain: ["|"] },
    { domain: ["&", ["id", "=", 1]] },
    { domain: [["id", "in", 1]] },
    { domain: [["id", "any", [["id", "=", 1]]]] },
    { domain: [["name", "=", { context: {} }]] },
    { domain: [["id", "=", Number.NaN]] },
    { domain: [["name", "=", "x", "extra"]] },
    { groupBy: ["name"] },
    { method: "search_count", fields: ["name"] },
    { method: "read_group", fields: ["amount_total:evil"], groupBy: ["name"] },
  ]) {
    it(`rejects malformed query ${JSON.stringify(patch)}`, () =>
      expect(parseErpReadQuery({ ...base, ...patch })).toBeNull());
  }
  it("rejects non-JSON nested accessors and serialization overrides", () => {
    const domain = Object.assign([], { toJSON: () => [["password", "=", "x"]] });
    expect(parseErpReadQuery({ ...base, domain })).toBeNull();
    const tuple = ["name", "=", "safe"];
    Object.defineProperty(tuple, "2", { get: () => "secret" });
    expect(parseErpReadQuery({ ...base, domain: [tuple] })).toBeNull();
    const fields = ["name"];
    fields.length = 2;
    expect(parseErpReadQuery({ ...base, fields })).toBeNull();
  });
  it("rejects prototypes, cycles, excessive sizes, and returns a detached JSON query", () => {
    expect(
      parseErpReadQuery(
        JSON.parse('{"method":"search_read","model":"sale.order","domain":[],"__proto__":{}}'),
      ),
    ).toBeNull();
    expect(parseErpReadQuery(Object.create(base))).toBeNull();
    const cycle: unknown[] = [];
    cycle.push(cycle);
    expect(parseErpReadQuery({ ...base, domain: cycle })).toBeNull();
    expect(
      parseErpReadQuery({ ...base, domain: Array.from({ length: 101 }, () => ["id", "=", 1]) }),
    ).toBeNull();
    const input = { ...base, fields: ["name"], domain: [["name", "=", "before"]] };
    const parsed = parseErpReadQuery(input);
    input.fields[0] = "password";
    const predicate = input.domain[0];
    if (!predicate) throw new Error("Expected domain predicate");
    predicate[2] = "after";
    expect(parsed?.fields).toEqual(["name"]);
    expect(parsed?.domain).toEqual([["name", "=", "before"]]);
  });
});

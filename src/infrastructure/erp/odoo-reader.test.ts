import { describe, expect, it, spyOn } from "bun:test";
import { createServer } from "node:http";
import { once } from "node:events";
import type { ErpConnection } from "@enviria/contracts";
import type { ErpDomain, ErpReadQuery } from "../../domain/erp/erp-reader";
import { SafeErpError } from "../../domain/erp/erp-error";
import { createOdooClient } from "./odoo-reader";

const KEY = "backend-only-secret-DO-NOT-LEAK";
// SEC-001 reads an inline `password: "<literal>"` as a committed credential; the hazard here is the field name.
const CANARY = "never-surfaces";
const config = (): ErpConnection => ({
  id: "odoo",
  name: "Silkode",
  provider: "odoo",
  enabled: true,
  endpoint: "http://odoo:8069",
  database: "tenant_demo",
  host: "demo.silkode.it",
  companyIds: [2, 3],
  limit: 20,
  models: ["sale.order", "res.partner", "res.country", "x_silkode.job"],
  credentials: [],
});
const schema = {
  id: { string: "ID", type: "integer" },
  name: { string: "Name", type: "char" },
  amount_total: { string: "Total", type: "monetary" },
  date_order: { string: "Date", type: "datetime" },
  partner_id: { string: "Customer", type: "many2one", relation: "res.partner" },
  country_id: { string: "Country", type: "many2one", relation: "res.country" },
  code: { string: "Code", type: "char" },
  user_id: { string: "User", type: "many2one", relation: "res.users" },
  x_api_key: { string: "API Key", type: "char" },
};
type Call = { url: string; init: RequestInit; body: Record<string, unknown> };
function stub(reply: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetcher = (async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (!init) throw new Error("Expected request initialization");
    const call = {
      url: String(url),
      init,
      body: JSON.parse(String(init.body)) as Record<string, unknown>,
    };
    calls.push(call);
    return reply(call);
  }) as typeof fetch;
  return { calls, fetcher };
}
const json = (value: unknown) => Response.json(value);
const query = (patch: Record<string, unknown> = {}): ErpReadQuery =>
  ({
    method: "search_read",
    model: "sale.order",
    domain: [],
    fields: ["id", "name"],
    ...patch,
  }) as ErpReadQuery;
const metadata = (call: Call) => call.url.endsWith("/fields_get");

async function failure(action: Promise<unknown>): Promise<Error> {
  try {
    await action;
  } catch (error) {
    expect(error).toBeInstanceOf(Error);
    const safe = error as Error;
    expect(`${safe.message} ${safe.stack} ${JSON.stringify(safe)}`).not.toContain(KEY);
    expect(safe.message).not.toContain("Traceback");
    return safe;
  }
  throw new Error("Expected failure");
}

describe("Odoo native JSON2 read-only adapter", () => {
  it("uses the native transport with DNS, preserves authority, and never follows redirects", async () => {
    const seen: { url: string; headers: Headers; body: unknown }[] = [];
    let redirect = false;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        seen.push({ url: request.url, headers: request.headers, body: await request.json() });
        if (redirect)
          return new Response(null, { status: 302, headers: { location: "/never-follow" } });
        return request.url.endsWith("/fields_get")
          ? json(schema)
          : json([{ id: 1, name: "Local fixture" }]);
      },
    });
    try {
      const endpoint = `http://localhost:${server.port}`;
      const reader = createOdooClient({ ...config(), endpoint, host: "" }, KEY);
      expect(await reader.read(query())).toEqual({ records: [{ id: 1, name: "Local fixture" }] });
      expect(seen).toHaveLength(2);
      const first = seen[0];
      if (!first) throw new Error("Expected native request");
      expect(first.headers.get("host")).toBe(`localhost:${server.port}`);
      expect(first.headers.get("authorization")).toBe(`Bearer ${KEY}`);
      expect(first.headers.has("cookie")).toBe(false);
      redirect = true;
      await failure(reader.describe("sale.order"));
      expect(seen).toHaveLength(3);
      expect(seen.some((call) => call.url.endsWith("/never-follow"))).toBe(false);
    } finally {
      await server.stop(true);
    }
  });
  it("sends native POST bearer/database/Host with immutable scoped context and capped limits", async () => {
    const connection = config();
    const io = stub((call) => (metadata(call) ? json(schema) : json([{ id: 7, name: "Order" }])));
    const reader = createOdooClient(connection, KEY, io.fetcher);
    connection.endpoint = "http://evil";
    connection.database = "evil";
    connection.host = "evil";
    connection.companyIds.push(99);
    connection.models.push("ir.config_parameter");
    connection.limit = 100;
    expect(Object.keys(reader).sort()).toEqual(["describe", "identity", "read", "write"]);
    expect(await reader.read(query({ limit: 99 }))).toEqual({
      records: [{ id: 7, name: "Order" }],
    });
    for (const call of io.calls) {
      expect(call.url).toStartWith("http://odoo:8069/json/2/sale.order/");
      expect(call.init.method).toBe("POST");
      expect(call.init.redirect).toBe("error");
      expect(call.init.credentials).toBe("omit");
      const headers = new Headers(call.init.headers);
      expect(headers.get("Authorization")).toBe(`Bearer ${KEY}`);
      expect(headers.get("X-Odoo-Database")).toBe("tenant_demo");
      expect(headers.get("Host")).toBe("demo.silkode.it");
      expect(headers.has("Cookie")).toBe(false);
      expect(call.body.context).toEqual({ allowed_company_ids: [2, 3] });
      expect(call.body).not.toHaveProperty("params");
    }
    expect(io.calls[io.calls.length - 1]?.body.limit).toBe(20);
  });
  it("omits Host unless configured; never reads all fields by default", async () => {
    const io = stub((call) => (metadata(call) ? json(schema) : json([{ id: 7 }])));
    await createOdooClient({ ...config(), host: "" }, KEY, io.fetcher).read({
      method: "search_read",
      model: "sale.order",
      domain: [],
    });
    const first = io.calls[0];
    if (!first) throw new Error("Expected metadata request");
    expect(new Headers(first.init.headers).has("Host")).toBe(false);
    expect(io.calls[io.calls.length - 1]?.body.fields).toEqual(["id"]);
  });
  it("names the offending path when a dotted domain field is unknown", async () => {
    const io = stub((call) => (metadata(call) ? json(schema) : json([])));
    const reader = createOdooClient(config(), KEY, io.fetcher);
    const error = await failure(
      reader.read(query({ domain: [["partner_id.won_status", "=", "open"]] })),
    );
    expect(error).toBeInstanceOf(SafeErpError);
    expect((error as SafeErpError).code).toBe("invalid_query");
    expect(error.message).toContain('unknown field "won_status" on res.partner');
    expect(error.message).toContain("partner_id.won_status");
  });
  it("names the non-relational segment when a path traverses a scalar", async () => {
    const io = stub((call) => (metadata(call) ? json(schema) : json([])));
    const reader = createOdooClient(config(), KEY, io.fetcher);
    const error = await failure(reader.read(query({ domain: [["name.foo", "=", 1]] })));
    expect((error as SafeErpError).code).toBe("invalid_query");
    expect(error.message).toContain('"name" on sale.order is not a relational field');
    expect(error.message).toContain("name.foo");
  });
  it("filters secret and forbidden relational metadata, and permits custom model fields", async () => {
    const io = stub((call) => (metadata(call) ? json(schema) : json([{ name: "Custom" }])));
    const reader = createOdooClient(config(), KEY, io.fetcher);
    const fields = await reader.describe("x_silkode.job");
    expect(fields.name).toEqual({ label: "Name", type: "char" });
    expect(fields.partner_id).toEqual({
      label: "Customer",
      type: "many2one",
      relation: "res.partner",
    });
    expect(fields).not.toHaveProperty("x_api_key");
    expect(fields).not.toHaveProperty("user_id");
    expect(await reader.read(query({ model: "x_silkode.job", fields: ["name"] }))).toEqual({
      records: [{ name: "Custom" }],
    });
  });
  it("validates every relational segment against live metadata and the model allowlist", async () => {
    const io = stub((call) => (metadata(call) ? json(schema) : json([])));
    const reader = createOdooClient(config(), KEY, io.fetcher);
    await reader.read(
      query({ domain: [["partner_id.country_id.code", "=", "IT"]], order: "partner_id.name desc" }),
    );
    expect(io.calls.some((c) => c.url.endsWith("/res.partner/fields_get"))).toBe(true);
    expect(io.calls.some((c) => c.url.endsWith("/res.country/fields_get"))).toBe(true);
    for (const patch of [
      { fields: ["foreign"] },
      { order: "foreign desc" },
      { domain: [["partner_id.foreign", "=", 1]] },
      { domain: [["name.code", "=", 1]] },
      { domain: [["user_id.name", "=", "admin"]] },
      { fields: ["x_api_key"] },
      { domain: [["partner_id.password", "=", "x"]] },
    ]) {
      const previous = io.calls.filter((c) => !metadata(c)).length;
      await failure(reader.read(query(patch)));
      expect(io.calls.filter((c) => !metadata(c))).toHaveLength(previous);
    }
    const restricted = createOdooClient({ ...config(), models: ["sale.order"] }, KEY, io.fetcher);
    await failure(restricted.read(query({ domain: [["partner_id.name", "=", "x"]] })));
  });
  it("revalidates even typed calls: CRUD, foreign models and overrides never reach fetch", async () => {
    const io = stub(() => json(schema));
    const reader = createOdooClient(config(), KEY, io.fetcher);
    for (const patch of [
      { method: "write" },
      { method: "read", ids: [1] },
      { model: "res.users" },
      { model: "ir.config_parameter" },
      { model: "product.product" },
      { model: "sale.order%2fwrite" },
      { context: { allowed_company_ids: [99] } },
      { endpoint: "http://evil" },
    ])
      await failure(reader.read(query(patch)));
    await failure(reader.describe("res.users"));
    expect(io.calls).toHaveLength(0);
  });
  it("revalidates connection and headers before credentials are sent", () => {
    const io = stub(() => json([]));
    for (const patch of [
      { endpoint: "http://169.254.169.254" },
      { endpoint: "https://odoo/a/.." },
      { host: "good\r\nX-Evil: x" },
      { host: "user@evil" },
      { host: "a..b" },
      { database: "db\r\nX-Evil: x" },
      { companyIds: [] },
      { companyIds: [0] },
      { companyIds: [2, 2] },
      { limit: 101 },
      { enabled: false },
      { provider: "other" },
      { models: ["ir.config_parameter"] },
    ])
      expect(() =>
        createOdooClient({ ...config(), ...patch } as ErpConnection, KEY, io.fetcher),
      ).toThrow();
    expect(() => createOdooClient(config(), "bad\r\nkey", io.fetcher)).toThrow();
    expect(io.calls).toHaveLength(0);
  });
  it("returns numeric counts and preserves group aggregates, not metadata contexts", async () => {
    const groups = [
      {
        partner_id: [4, "Customer"],
        amount_total: 123.5,
        partner_id_count: 3,
        __count: 3,
        __domain: [["partner_id", "=", 4]],
        __context: { group_by: [] },
      },
    ];
    const io = stub((call) =>
      metadata(call) ? json(schema) : call.url.endsWith("/search_count") ? json(13) : json(groups),
    );
    const reader = createOdooClient(config(), KEY, io.fetcher);
    expect(await reader.read({ method: "search_count", model: "sale.order", domain: [] })).toEqual({
      records: [],
      count: 13,
    });
    const result = await reader.read({
      method: "read_group",
      model: "sale.order",
      domain: [],
      fields: ["amount_total:sum"],
      groupBy: ["partner_id"],
      order: "amount_total desc",
    });
    expect(result).toEqual({
      records: [
        { partner_id: [4, "Customer"], amount_total: 123.5, partner_id_count: 3, __count: 3 },
      ],
    });
    expect(io.calls[io.calls.length - 1]?.body).toMatchObject({
      fields: ["amount_total:sum"],
      groupby: ["partner_id"],
      lazy: false,
      orderby: "amount_total desc",
      limit: 20,
    });
    await failure(
      reader.read({
        method: "read_group",
        model: "sale.order",
        domain: [],
        fields: ["amount_total:sum"],
        groupBy: ["foreign"],
      }),
    );
    await failure(
      reader.read({
        method: "read_group",
        model: "sale.order",
        domain: [],
        fields: ["name:sum"],
        groupBy: ["name:month"],
      }),
    );
  });
  for (const requestedLimit of [undefined, 7, 100]) {
    it(`counts exactly whatever limit the query carries (${requestedLimit})`, async () => {
      const cap = Math.min(requestedLimit ?? 20, 20);
      for (const count of [0, cap - 1, cap, cap + 1, 148]) {
        const io = stub((call) => (metadata(call) ? json(schema) : json(count)));
        const result = await createOdooClient(config(), KEY, io.fetcher).read({
          method: "search_count",
          model: "sale.order",
          domain: [],
          ...(requestedLimit === undefined ? {} : { limit: requestedLimit }),
        });
        expect(result.count).toBe(count);
        // A count is a number, not a page of rows: the row cap does not bound
        // it, and Odoo truncates a count that carries a limit.
        expect(io.calls[io.calls.length - 1]?.body.limit).toBeUndefined();
      }
      const io = stub((call) => (metadata(call) ? json(schema) : json(1_000_000_001)));
      expect(
        (
          await failure(
            createOdooClient(config(), KEY, io.fetcher).read({
              method: "search_count",
              model: "sale.order",
              domain: [],
            }),
          )
        ).message,
      ).toBe("Invalid ERP response");
    });
  }
  it("counts the same domain once when a read reaches the cap, and never below it", async () => {
    const rows = Array.from({ length: 20 }, (_, index) => ({ id: index + 1, name: "Order" }));
    const domain: ErpDomain = [["name", "ilike", "acme"]];
    const io = stub((call) =>
      metadata(call) ? json(schema) : call.url.endsWith("/search_count") ? json(20) : json(rows),
    );
    const result = await createOdooClient(config(), KEY, io.fetcher).read(query({ domain }));
    expect(result.records).toHaveLength(20);
    expect(result.count).toBe(20);
    const counts = io.calls.filter((call) => call.url.endsWith("/search_count"));
    expect(counts).toHaveLength(1);
    expect(counts[0]!.body).toMatchObject({ domain });
    expect(counts[0]!.body.limit).toBeUndefined();

    const under = stub((call) => (metadata(call) ? json(schema) : json(rows.slice(0, 3))));
    const partial = await createOdooClient(config(), KEY, under.fetcher).read(query());
    expect(partial).toEqual({ records: rows.slice(0, 3) });
    expect(under.calls.some((call) => call.url.endsWith("/search_count"))).toBe(false);

    const bad = stub((call) =>
      metadata(call) ? json(schema) : call.url.endsWith("/search_count") ? json("20") : json(rows),
    );
    expect(
      (await failure(createOdooClient(config(), KEY, bad.fetcher).read(query()))).message,
    ).toBe("Invalid ERP response");
  });
  it("projects only requested safe result fields and refuses leaked credentials", async () => {
    const io = stub((call) =>
      metadata(call)
        ? json(schema)
        : json([
            {
              id: 1,
              name: "Good",
              password: CANARY,
              extra: "private",
              __context: { token: "x" },
            },
          ]),
    );
    expect(await createOdooClient(config(), KEY, io.fetcher).read(query())).toEqual({
      records: [{ id: 1, name: "Good" }],
    });
    const hostile = stub((call) =>
      metadata(call) ? json(schema) : json([{ id: 1, name: `Traceback ${KEY}` }]),
    );
    await failure(createOdooClient(config(), KEY, hostile.fetcher).read(query()));
  });
  for (const status of [301, 302, 307, 401, 403, 500]) {
    it(`sanitizes status ${status} without exposing remote body`, async () => {
      const io = stub(
        () => new Response(`Traceback ${KEY}`, { status, headers: { location: "http://evil" } }),
      );
      const error = await failure(createOdooClient(config(), KEY, io.fetcher).read(query()));
      if (status === 403) expect(error.message).toBe("ERP access denied");
      expect(io.calls).toHaveLength(1);
    });
  }
  it("logs the remote's reason for a refusal, without the key", async () => {
    const io = stub(
      () =>
        new Response(
          JSON.stringify({
            error: {
              code: 500,
              message: "Internal Server Error",
              data: {
                name: "psycopg2.errors.NotNullViolation",
                message: `null value in column "name" ${KEY}`,
                debug: "Traceback (most recent call last): ...",
              },
            },
          }),
          { status: 500 },
        ),
    );
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await failure(createOdooClient(config(), KEY, io.fetcher).read(query()));
      // The refusal is swallowed into a code, so the operator's log is the only
      // place the remote's own reason can still be read.
      const line = warn.mock.calls.map((call) => call.map(String).join(" ")).join("\n");
      expect(line).toContain("NotNullViolation");
      expect(line).toContain("null value in column");
      expect(line).not.toContain(KEY);
      expect(line).not.toContain("Traceback");
    } finally {
      warn.mockRestore();
    }
  });
  it("sanitizes fetch rejection, malformed JSON, JSON-RPC and malformed method shapes", async () => {
    for (const reply of [
      () => {
        throw new Error(`Traceback ${KEY}`);
      },
      () => new Response(`{bad ${KEY}`),
      () => json({ error: { data: { debug: `Traceback ${KEY}` } } }),
      () => json([]),
      () => json({ id: { type: 7, string: "ID" } }),
    ]) {
      const io = stub(reply);
      await failure(createOdooClient(config(), KEY, io.fetcher).describe("sale.order"));
    }
    for (const value of ["7", -1, 1.5, { count: 7 }, null]) {
      const io = stub((call) => (metadata(call) ? json(schema) : json(value)));
      await failure(
        createOdooClient(config(), KEY, io.fetcher).read({
          method: "search_count",
          model: "sale.order",
          domain: [],
        }),
      );
    }
    for (const value of [{ result: [] }, [null], [[1]], "records"]) {
      const io = stub((call) => (metadata(call) ? json(schema) : json(value)));
      await failure(createOdooClient(config(), KEY, io.fetcher).read(query()));
    }
  });
  it("rejects remote tracebacks even in otherwise valid records and metadata", async () => {
    const remote = "Traceback: confidential server filesystem and SQL";
    const record = stub((call) => (metadata(call) ? json(schema) : json([{ name: remote }])));
    await failure(createOdooClient(config(), KEY, record.fetcher).read(query()));
    const fields = stub(() => json({ name: { type: "char", string: remote } }));
    await failure(createOdooClient(config(), KEY, fields.fetcher).describe("sale.order"));
  });
  it("does not reuse metadata across ACL changes, caps result rows, and rejects redirected responses", async () => {
    let accessible = true;
    const io = stub((call) =>
      metadata(call) ? json(accessible ? schema : { id: schema.id }) : json([]),
    );
    const reader = createOdooClient(config(), KEY, io.fetcher);
    await reader.read(query());
    accessible = false;
    await failure(reader.read(query()));
    expect(io.calls.filter(metadata)).toHaveLength(2);
    const oversized = stub((call) =>
      metadata(call) ? json(schema) : json(Array.from({ length: 21 }, () => ({ id: 1 }))),
    );
    await failure(createOdooClient(config(), KEY, oversized.fetcher).read(query()));
    const response = json(schema);
    Object.defineProperty(response, "redirected", { value: true });
    const redirected = stub(() => response);
    await failure(createOdooClient(config(), KEY, redirected.fetcher).describe("sale.order"));
  });
  it("bounds response size with or without Content-Length", async () => {
    for (const headers of [new Headers({ "content-length": "2000000" }), new Headers()]) {
      let canceled = false;
      const io = stub(
        () =>
          new Response(
            new ReadableStream({
              pull(controller) {
                controller.enqueue(new Uint8Array(1_100_000));
              },
              cancel() {
                canceled = true;
              },
            }),
            { headers },
          ),
      );
      expect(
        (await failure(createOdooClient(config(), KEY, io.fetcher).describe("sale.order"))).message,
      ).toBe("ERP response too large");
      expect(canceled).toBe(true);
    }
  });
  it("times out both an uncooperative fetch and a stalled response stream", async () => {
    const hanging = stub(() => new Promise<Response>(() => {}));
    let canceled = false;
    const stream = stub(
      () =>
        new Response(
          new ReadableStream({
            cancel() {
              canceled = true;
            },
          }),
        ),
    );
    const errors = await Promise.all(
      [hanging, stream].map((io) =>
        failure(createOdooClient(config(), KEY, io.fetcher).describe("sale.order")),
      ),
    );
    expect(errors.map((e) => e.message)).toEqual([
      "ERP request timed out",
      "ERP request timed out",
    ]);
    expect(hanging.calls[0]?.init.signal?.aborted).toBe(true);
    expect(canceled).toBe(true);
  }, 7000);
});

describe("Odoo caller cancellation", () => {
  for (const method of ["describe", "read", "identity"] as const) {
    it(`rejects pre-aborted ${method} without contacting ERP`, async () => {
      const controller = new AbortController();
      controller.abort(new Error(`Traceback ${KEY}`));
      const io = stub((call) =>
        metadata(call) ? json(schema) : json({ uid: 7, allowed_company_ids: [2, 3] }),
      );
      const reader = createOdooClient(config(), KEY, io.fetcher);
      const action =
        method === "describe"
          ? reader.describe("sale.order", controller.signal)
          : method === "read"
            ? reader.read(query(), controller.signal)
            : reader.identity(controller.signal);
      expect((await failure(action)).message).toBe("ERP request cancelled");
      expect(io.calls).toHaveLength(0);
    });
  }

  for (const stage of ["describe", "read", "identity", "identity fallback", "metadata path"]) {
    it(`aborts uncooperative ${stage} headers promptly and cancels a late body`, async () => {
      const controller = new AbortController();
      const pending = Promise.withResolvers<Response>();
      const reached = Promise.withResolvers<void>();
      const cancelled = Promise.withResolvers<void>();
      const io = stub((call) => {
        if (stage === "read" && metadata(call)) return json(schema);
        if (stage === "metadata path" && call.url.includes("/sale.order/")) return json(schema);
        if (stage === "identity fallback" && call.url.endsWith("/context_get"))
          return json({ uid: 7 });
        reached.resolve();
        return pending.promise;
      });
      const reader = createOdooClient(config(), KEY, io.fetcher);
      const action = stage.startsWith("identity")
        ? reader.identity(controller.signal)
        : stage === "describe"
          ? reader.describe("sale.order", controller.signal)
          : reader.read(
              query(
                stage === "metadata path"
                  ? { domain: [["partner_id.country_id.code", "=", "IT"]] }
                  : {},
              ),
              controller.signal,
            );
      const error = failure(action);
      await reached.promise;
      const active = io.calls[io.calls.length - 1];
      expect(active?.init.signal?.aborted).toBe(false);
      controller.abort(new Error(`Traceback ${KEY}`));
      try {
        expect((await error).message).toBe("ERP request cancelled");
        expect(active?.init.signal?.aborted).toBe(true);
        expect(String(active?.init.signal?.reason)).not.toContain(KEY);
      } finally {
        pending.resolve(new Response(new ReadableStream({ cancel: () => cancelled.resolve() })));
      }
      await cancelled.promise;
      expect(io.calls).toHaveLength(stage === "describe" || stage === "identity" ? 1 : 2);
    }, 1000);
  }

  for (const stage of ["describe", "read", "metadata path"]) {
    it(`cancels the ${stage} response reader without waiting for stream cleanup`, async () => {
      const controller = new AbortController();
      const reading = Promise.withResolvers<void>();
      let cancellations = 0;
      const io = stub((call) => {
        if (stage === "read" && metadata(call)) return json(schema);
        if (stage === "metadata path" && call.url.includes("/sale.order/")) return json(schema);
        return new Response(
          new ReadableStream<Uint8Array>(
            {
              pull() {
                reading.resolve();
              },
              cancel() {
                cancellations++;
                return new Promise<void>(() => {});
              },
            },
            { highWaterMark: 0 },
          ),
        );
      });
      const reader = createOdooClient(config(), KEY, io.fetcher);
      const error = failure(
        stage === "describe"
          ? reader.describe("sale.order", controller.signal)
          : reader.read(
              query(
                stage === "metadata path"
                  ? { domain: [["partner_id.country_id.code", "=", "IT"]] }
                  : {},
              ),
              controller.signal,
            ),
      );
      await reading.promise;
      controller.abort(`Traceback ${KEY}`);
      expect((await error).message).toBe("ERP request cancelled");
      expect(cancellations).toBe(1);
      expect(io.calls).toHaveLength(stage === "describe" ? 1 : 2);
    }, 1000);
  }

  it("sanitizes transport AbortError without disclosing its reason", async () => {
    const io = stub(() => {
      throw new DOMException(`Traceback ${KEY}`, "AbortError");
    });
    const error = await failure(createOdooClient(config(), KEY, io.fetcher).identity());
    expect(error.name).toBe("AbortError");
    expect(error.message).toBe("ERP request cancelled");
  });

  for (const outcome of ["success", "failure", "abort", "timeout"]) {
    it(
      `removes caller listeners after ${outcome}`,
      async () => {
        const controller = new AbortController();
        const add = spyOn(controller.signal, "addEventListener");
        const remove = spyOn(controller.signal, "removeEventListener");
        const io = stub(() => {
          if (outcome === "abort" || outcome === "timeout") return new Promise<Response>(() => {});
          return outcome === "success" ? json(schema) : new Response(null, { status: 403 });
        });
        try {
          const action = createOdooClient(config(), KEY, io.fetcher).describe(
            "sale.order",
            controller.signal,
          );
          if (outcome === "abort") controller.abort(KEY);
          if (outcome === "success") await action;
          else
            expect((await failure(action)).message).toBe(
              outcome === "timeout"
                ? "ERP request timed out"
                : outcome === "abort"
                  ? "ERP request cancelled"
                  : "ERP access denied",
            );
          const listeners = add.mock.calls.filter(([type]) => type === "abort");
          expect(listeners.length).toBeGreaterThan(0);
          for (const [type, listener] of listeners)
            expect(remove).toHaveBeenCalledWith(type, listener);
          const signal = io.calls[io.calls.length - 1]?.init.signal;
          expect(signal?.aborted).toBe(outcome === "abort" || outcome === "timeout");
          controller.abort(KEY);
          expect(signal?.aborted).toBe(outcome === "abort" || outcome === "timeout");
        } finally {
          add.mockRestore();
          remove.mockRestore();
        }
      },
      outcome === "timeout" ? 7000 : 1000,
    );
  }

  for (const stage of ["headers", "body"]) {
    it(`closes native transport during ${stage} cancellation`, async () => {
      const received = Promise.withResolvers<void>();
      const closed = Promise.withResolvers<void>();
      const controller = new AbortController();
      const server = createServer((request, response) => {
        request.resume();
        response.on("close", () => closed.resolve());
        if (stage === "body") {
          response.writeHead(200, { "content-type": "application/json" });
          response.write('{"name":');
        }
        received.resolve();
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      try {
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("Expected listening address");
        const reader = createOdooClient(
          { ...config(), endpoint: `http://127.0.0.1:${address.port}`, host: "" },
          KEY,
        );
        const error = failure(reader.describe("sale.order", controller.signal));
        await received.promise;
        controller.abort(new Error(`Traceback ${KEY}`));
        expect((await error).message).toBe("ERP request cancelled");
        await closed.promise;
      } finally {
        server.closeAllConnections();
        server.close();
      }
    }, 1000);
  }
});

describe("Odoo identity is verified, never inferred from configured scope", () => {
  it("reads uid and allowed companies from unmodified user context, without injecting scope", async () => {
    const io = stub(() => json({ uid: 7, allowed_company_ids: [2, 3, 4], lang: "it_IT" }));
    expect(await createOdooClient(config(), KEY, io.fetcher).identity()).toEqual({
      userId: 7,
      companyIds: [2, 3, 4],
    });
    expect(io.calls[0]?.url).toEndWith("/res.users/context_get");
    expect(io.calls[0]?.body).toEqual({});
  });
  it("falls back only to reading the verified own uid when company context is missing", async () => {
    const io = stub((call) =>
      call.url.endsWith("/context_get")
        ? json({ uid: 7, lang: "it_IT" })
        : json([{ id: 7, company_ids: [2, 3], company_id: [2, "Main"] }]),
    );
    expect(await createOdooClient(config(), KEY, io.fetcher).identity()).toEqual({
      userId: 7,
      companyIds: [2, 3],
    });
    expect(io.calls[1]?.url).toEndWith("/res.users/read");
    expect(io.calls[1]?.body).toEqual({ ids: [7], fields: ["company_ids"] });
  });
  it("fails closed on missing identity, malformed context, foreign uid, or inaccessible company", async () => {
    for (const context of [
      {},
      { uid: "7" },
      { uid: 0 },
      { uid: 7, allowed_company_ids: [2, "3"] },
      { uid: 7, allowed_company_ids: [2] },
    ]) {
      const io = stub(() => json(context));
      await failure(createOdooClient(config(), KEY, io.fetcher).identity());
      expect(io.calls).toHaveLength(1);
    }
    for (const users of [
      [{ id: 8, company_ids: [2, 3] }],
      [],
      [{ id: 7, company_ids: [] }],
      [{ id: 7, company_ids: [2] }],
    ]) {
      const io = stub((call) =>
        call.url.endsWith("/context_get") ? json({ uid: 7 }) : json(users),
      );
      await failure(createOdooClient(config(), KEY, io.fetcher).identity());
    }
  });
});

describe("Odoo native JSON2 write adapter", () => {
  const writeConfig = (): ErpConnection => ({ ...config(), allowWrites: true });
  const writeSchema = {
    id: { string: "ID", type: "integer" },
    name: { string: "Name", type: "char" },
    active: { string: "Active", type: "boolean" },
    priority: { string: "Priority", type: "integer" },
    amount: { string: "Amount", type: "monetary" },
    partner_id: { string: "Customer", type: "many2one", relation: "res.partner" },
    tag_ids: { string: "Tags", type: "many2many", relation: "res.partner" },
    user_id: { string: "User", type: "many2one", relation: "res.users" },
    x_api_key: { string: "API Key", type: "char" },
  };
  const writeIo = (reply?: (call: Call) => Response, created: unknown = [136]) =>
    stub((call) => {
      if (reply) return reply(call);
      if (call.url.endsWith("/context_get")) return json({ uid: 17, allowed_company_ids: [2, 3] });
      if (call.url.endsWith("/fields_get")) return json(writeSchema);
      if (call.url.endsWith("/create")) return json(created);
      if (call.url.endsWith("/write")) return json(true);
      return json({});
    });
  const create = (vals: Record<string, unknown>) =>
    ({ method: "create", model: "sale.order", records: [vals] }) as never;

  it("creates with verified identity, scoped context and type-coerced values", async () => {
    const io = writeIo();
    const result = await createOdooClient(writeConfig(), KEY, io.fetcher).write(
      create({ name: "Job", partner_id: 12, tag_ids: [1, 2], active: true }),
    );
    expect(result).toEqual({ ids: [136] });
    expect(io.calls.map((call) => call.url.split("/").pop())).toEqual([
      "context_get",
      "fields_get",
      "create",
    ]);
    const sent = io.calls[2];
    expect(sent?.url).toBe("http://odoo:8069/json/2/sale.order/create");
    expect(sent?.body).toEqual({
      vals_list: [{ name: "Job", partner_id: 12, tag_ids: [6, 0, [1, 2]], active: true }],
      context: { allowed_company_ids: [2, 3] },
    });
  });

  it("creates a bulk of records in one call, so they land together", async () => {
    const io = writeIo(undefined, [136, 137]);
    const result = await createOdooClient(writeConfig(), KEY, io.fetcher).write({
      method: "create",
      model: "sale.order",
      records: [{ name: "First" }, { name: "Second", partner_id: 12 }],
    });
    expect(result).toEqual({ ids: [136, 137] });
    expect(io.calls.map((call) => call.url.split("/").pop())).toEqual([
      "context_get",
      "fields_get",
      "create",
    ]);
    expect(io.calls[2]?.body).toEqual({
      vals_list: [{ name: "First" }, { name: "Second", partner_id: 12 }],
      context: { allowed_company_ids: [2, 3] },
    });
  });

  it("updates records and returns the targeted ids", async () => {
    const io = writeIo();
    const result = await createOdooClient(writeConfig(), KEY, io.fetcher).write({
      method: "write",
      model: "sale.order",
      ids: [7, 8],
      vals: { name: "Renamed", partner_id: null, tag_ids: [] },
    });
    expect(result).toEqual({ ids: [7, 8] });
    expect(io.calls[2]?.body).toEqual({
      ids: [7, 8],
      vals: { name: "Renamed", partner_id: false, tag_ids: [6, 0, []] },
      context: { allowed_company_ids: [2, 3] },
    });
  });

  it("refuses writes without the owner opt-in, before any request", async () => {
    const io = writeIo();
    const error = await failure(
      createOdooClient(config(), KEY, io.fetcher).write(create({ name: "x" })),
    );
    expect(error.message).toBe("ERP writes are not enabled");
    expect(io.calls).toHaveLength(0);
  });

  it("refuses a model outside the allowlist before any request", async () => {
    const io = writeIo();
    await failure(
      createOdooClient(writeConfig(), KEY, io.fetcher).write({
        method: "create",
        model: "crm.lead",
        records: [{ name: "x" }],
      }),
    );
    expect(io.calls).toHaveLength(0);
  });

  for (const vals of [
    { unknown_field: "x" },
    { user_id: 5 },
    { name: [1, 2] },
    { partner_id: "abc" },
    { priority: 1.5 },
    { active: "yes" },
  ]) {
    it(`refuses unknown, non-allowlisted or mistyped values ${JSON.stringify(vals)}`, async () => {
      const io = writeIo();
      await failure(createOdooClient(writeConfig(), KEY, io.fetcher).write(create(vals)));
      expect(io.calls.some((call) => call.url.endsWith("/create"))).toBe(false);
    });
  }

  it("fails closed when the key owner cannot access the configured company", async () => {
    const io = writeIo((call) =>
      call.url.endsWith("/context_get")
        ? json({ uid: 17, allowed_company_ids: [1] })
        : json(writeSchema),
    );
    const error = await failure(
      createOdooClient(writeConfig(), KEY, io.fetcher).write(create({ name: "x" })),
    );
    expect(error.message).toBe("ERP company scope denied");
    expect(io.calls.some((call) => call.url.endsWith("/create"))).toBe(false);
  });

  it("redacts credentials and tracebacks from a write failure", async () => {
    const io = writeIo((call) => {
      if (call.url.endsWith("/context_get")) return json({ uid: 17, allowed_company_ids: [2, 3] });
      if (call.url.endsWith("/fields_get")) return json(writeSchema);
      return json({ error: KEY, trace: "Traceback" });
    });
    await failure(createOdooClient(writeConfig(), KEY, io.fetcher).write(create({ name: "x" })));
  });

  for (const [method, reply] of [
    ["create", json({})],
    ["create", json([0])],
    ["write", json(false)],
  ] as const) {
    it(`rejects a malformed ${method} response`, async () => {
      const io = writeIo((call) => {
        if (call.url.endsWith("/context_get"))
          return json({ uid: 17, allowed_company_ids: [2, 3] });
        if (call.url.endsWith("/fields_get")) return json(writeSchema);
        return reply;
      });
      const query =
        method === "create"
          ? create({ name: "x" })
          : { method: "write", model: "sale.order", ids: [7], vals: { name: "x" } };
      await failure(createOdooClient(writeConfig(), KEY, io.fetcher).write(query as never));
    });
  }
});

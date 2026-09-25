import { describe, expect, it } from "bun:test";
import { createBase } from "../../src/app/base";
import { createErpApprovalRoutes } from "../../src/presentation/routes/erp-approvals";
import { ErpApprovalService } from "../../src/application/erp/erp-approval-service";
import type { CallerScope, ScopeDeps } from "../../src/application/tenancy/caller-scope";
import type { ErpAccess } from "../../src/application/erp/erp-access";
import type { ErpReader } from "../../src/domain/erp/erp-reader";
import { SafeErpError } from "../../src/domain/erp/erp-error";
import type { ErpWriteQuery, ErpWriteResult, ErpWriter } from "../../src/domain/erp/erp-writer";
import type {
  ErpPendingWritePort,
  PendingWriteRecord,
} from "../../src/infrastructure/weaviate/erp-pending-write";

const caller = (patch: Partial<CallerScope> = {}): CallerScope => ({
  authenticated: true,
  guest: false,
  userId: "user-1",
  tenantId: "tenant-1",
  role: "MEMBER",
  status: "APPROVED",
  isOwner: false,
  actingForOther: false,
  ...patch,
});

const create: ErpWriteQuery = {
  method: "create",
  model: "project.task",
  records: [{ name: "Todo" }],
};
const reader = {} as ErpReader;

function fakeStore() {
  const rows = new Map<string, PendingWriteRecord>();
  const port: ErpPendingWritePort = {
    create: async (record) => {
      rows.set(record.id, { ...record });
    },
    find: async (id) => {
      const row = rows.get(id);
      return row ? { ...row } : null;
    },
    listPending: async (tenantId, userId, conversationId, queryId) =>
      [...rows.values()]
        .filter(
          (r) =>
            r.tenant_id === tenantId &&
            r.user_id === userId &&
            r.status === "pending" &&
            (conversationId === undefined || r.conversation_id === conversationId) &&
            (queryId === undefined || r.query_id === queryId),
        )
        .map((r) => ({ ...r })),
    listDecided: async (tenantId, userId, limit, conversationId, queryId) =>
      [...rows.values()]
        .filter(
          (r) =>
            r.tenant_id === tenantId &&
            r.user_id === userId &&
            r.decided_at !== null &&
            (r.status === "executed" || r.status === "failed" || r.status === "discarded") &&
            (conversationId === undefined || r.conversation_id === conversationId) &&
            (queryId === undefined || r.query_id === queryId),
        )
        .sort((a, b) => (b.decided_at ?? "").localeCompare(a.decided_at ?? ""))
        .slice(0, limit)
        .map((r) => ({ ...r })),
    setStatus: async (id, status, result) => {
      const row = rows.get(id);
      if (row)
        rows.set(id, {
          ...row,
          status,
          result: result !== undefined ? result : row.result,
          decided_at: new Date().toISOString(),
        });
    },
  };
  return { rows, port };
}

function access(writer: ErpWriter | undefined): ErpAccess {
  return {
    connections: [
      {
        id: "odoo",
        name: "Silkode",
        models: ["project.task"],
        limit: 20,
        reader,
        ...(writer ? { writer } : {}),
      },
    ],
    defaultConnectionId: "odoo",
  };
}

function harness(
  options: { role?: string; status?: string; tenantId?: string | null; disabled?: boolean } = {},
) {
  const tenantId = options.tenantId === undefined ? "tenant-1" : options.tenantId;
  const store = fakeStore();
  const calls: ErpWriteQuery[] = [];
  const writer: ErpWriter = {
    write: async (query) => {
      calls.push(query);
      return { ids: [136] } satisfies ErpWriteResult;
    },
  };
  const service = new ErpApprovalService({
    store: store.port,
    resolveAccess: async () => access(options.disabled ? undefined : writer),
  });
  const scope: ScopeDeps = {
    verify: async (token) =>
      token === "valid" ? { userId: "user-1", email: "u@example.test", role: "MEMBER" } : null,
    findUser: async () => ({
      id: "user-1",
      role: options.role ?? "MEMBER",
      status: options.status ?? "APPROVED",
      tenantId,
    }),
    resolveTenantForUser: async () => tenantId,
    showcaseTenantId: async () => "showcase",
  };
  const app = createBase(crypto.randomUUID(), true);
  createErpApprovalRoutes(app, { approvals: service, scope });
  const request = (method: string, path: string, authorization: string | null = "Bearer valid") =>
    app.handle(
      new Request(`http://local${path}`, {
        method,
        headers: authorization ? { authorization } : {},
      }),
    );
  const stage = (patch: Partial<CallerScope> = {}, conversationId?: string, queryId?: string) =>
    service.propose({
      scope: caller(patch),
      access: access(writer),
      connectionId: "odoo",
      queries: [create],
      summary: "Add a todo",
      conversationId,
      queryId,
    });
  return { request, store, calls, service, stage };
}

describe("ERP approval routes", () => {
  it("lists the caller's pending proposals with the query parsed", async () => {
    const h = harness();
    const record = await h.stage();
    const response = await h.request("GET", "/erp/writes");
    expect(response.status).toBe(200);
    const body = (await response.json()) as { writes: Record<string, unknown>[] };
    expect(body.writes).toHaveLength(1);
    expect(body.writes[0]).toMatchObject({
      id: record.id,
      connectionId: "odoo",
      model: "project.task",
      method: "create",
      summary: "Add a todo",
      status: "pending",
      queries: [create],
      result: null,
    });
  });

  it("returns recent decided proposals as a trace alongside the pending queue", async () => {
    const h = harness();
    const approved = await h.stage();
    const cancelled = await h.stage();
    const pending = await h.stage();
    await h.request("POST", `/erp/writes/${approved.id}/approve`);
    await h.request("POST", `/erp/writes/${cancelled.id}/cancel`);
    h.store.rows.get(approved.id)!.decided_at = "2026-11-15T10:00:00.000Z";
    h.store.rows.get(cancelled.id)!.decided_at = "2026-11-15T11:00:00.000Z";
    const response = await h.request("GET", "/erp/writes");
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      writes: Record<string, unknown>[];
      decided: Record<string, unknown>[];
    };
    expect(body.writes.map((w) => w.id)).toEqual([pending.id]);
    expect(body.decided.map((w) => w.id)).toEqual([cancelled.id, approved.id]);
    expect(body.decided[0]).toMatchObject({ status: "discarded" });
    expect(body.decided[1]).toMatchObject({ status: "executed", result: { ids: [136] } });
  });

  it("filters the queue and trace to the conversation named in the query", async () => {
    const h = harness();
    const pendingHere = await h.stage({}, "conv-1");
    const decidedHere = await h.stage({}, "conv-1");
    await h.stage({}, "conv-2");
    await h.stage(); // a legacy row with no conversation
    await h.request("POST", `/erp/writes/${decidedHere.id}/approve`);
    h.store.rows.get(decidedHere.id)!.decided_at = "2026-11-15T10:00:00.000Z";
    const response = await h.request("GET", "/erp/writes?conversation=conv-1");
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      writes: Record<string, unknown>[];
      decided: Record<string, unknown>[];
    };
    expect(body.writes.map((w) => w.id)).toEqual([pendingHere.id]);
    expect(body.decided.map((w) => w.id)).toEqual([decidedHere.id]);
  });

  it("filters the queue and trace to one turn within a conversation", async () => {
    const h = harness();
    const pendingHere = await h.stage({}, "conv-1", "q-1");
    const decidedHere = await h.stage({}, "conv-1", "q-1");
    await h.stage({}, "conv-1", "q-2"); // another turn of the same chat
    await h.request("POST", `/erp/writes/${decidedHere.id}/approve`);
    h.store.rows.get(decidedHere.id)!.decided_at = "2026-11-15T10:00:00.000Z";
    const response = await h.request("GET", "/erp/writes?conversation=conv-1&query=q-1");
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      writes: Record<string, unknown>[];
      decided: Record<string, unknown>[];
    };
    expect(body.writes.map((w) => w.id)).toEqual([pendingHere.id]);
    expect(body.decided.map((w) => w.id)).toEqual([decidedHere.id]);
  });

  it("approves a proposal, executing it once and returning the typed result", async () => {
    const h = harness();
    const record = await h.stage();
    const response = await h.request("POST", `/erp/writes/${record.id}/approve`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { write: Record<string, unknown> };
    expect(body.write).toMatchObject({ id: record.id, status: "executed", result: { ids: [136] } });
    expect(h.calls).toEqual([create]);
    expect(h.store.rows.get(record.id)?.status).toBe("executed");
  });

  it("replays an executed approval without writing again", async () => {
    const h = harness();
    const record = await h.stage();
    await h.request("POST", `/erp/writes/${record.id}/approve`);
    const again = await h.request("POST", `/erp/writes/${record.id}/approve`);
    expect(again.status).toBe(200);
    expect(((await again.json()) as { write: { status: string } }).write.status).toBe("executed");
    expect(h.calls).toHaveLength(1);
  });

  it("returns the read-back records on a fresh approval", async () => {
    const store = fakeStore();
    const reader: ErpReader = {
      describe: async () => ({}),
      identity: async () => ({ userId: 1, companyIds: [1] }),
      read: async () => ({ records: [{ id: 136, display_name: "Todo", name: "Todo" }] }),
    };
    const writer: ErpWriter = { write: async () => ({ ids: [136] }) };
    const service = new ErpApprovalService({
      store: store.port,
      resolveAccess: async () => ({
        connections: [
          { id: "odoo", name: "Silkode", models: ["project.task"], limit: 20, reader, writer },
        ],
        defaultConnectionId: "odoo",
      }),
    });
    const scope: ScopeDeps = {
      verify: async () => ({ userId: "user-1", email: "u@example.test", role: "MEMBER" }),
      findUser: async () => ({
        id: "user-1",
        role: "MEMBER",
        status: "APPROVED",
        tenantId: "tenant-1",
      }),
      resolveTenantForUser: async () => "tenant-1",
      showcaseTenantId: async () => "showcase",
    };
    const app = createBase(crypto.randomUUID(), true);
    createErpApprovalRoutes(app, { approvals: service, scope });
    const record = await service.propose({
      scope: caller(),
      access: access(writer),
      connectionId: "odoo",
      queries: [create],
      summary: "Add a todo",
    });
    const response = await app.handle(
      new Request(`http://local/erp/writes/${record.id}/approve`, {
        method: "POST",
        headers: { authorization: "Bearer valid" },
      }),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      write: { status: string; records: Record<string, unknown>[] };
    };
    expect(body.write.status).toBe("executed");
    expect(body.write.records).toEqual([{ id: 136, display_name: "Todo", name: "Todo" }]);
  });

  it("cancels a pending proposal", async () => {
    const h = harness();
    const record = await h.stage();
    const response = await h.request("POST", `/erp/writes/${record.id}/cancel`);
    expect(response.status).toBe(200);
    expect(((await response.json()) as { write: { status: string } }).write.status).toBe(
      "discarded",
    );
    expect(h.calls).toHaveLength(0);
    expect(h.store.rows.get(record.id)?.status).toBe("discarded");
  });

  it("stages a reverse through the undo endpoint without executing it", async () => {
    const store = fakeStore();
    const reader: ErpReader = {
      describe: async () => ({ active: { label: "Active", type: "boolean" } }),
      identity: async () => ({ userId: 1, companyIds: [1] }),
      read: async () => ({ records: [{ id: 64, display_name: "Todo" }] }),
    };
    const calls: ErpWriteQuery[] = [];
    const writer: ErpWriter = {
      write: async (query) => {
        calls.push(query);
        return { ids: [64] };
      },
    };
    const service = new ErpApprovalService({
      store: store.port,
      resolveAccess: async () => ({
        connections: [
          { id: "odoo", name: "Silkode", models: ["project.task"], limit: 20, reader, writer },
        ],
        defaultConnectionId: "odoo",
      }),
    });
    const scope: ScopeDeps = {
      verify: async () => ({ userId: "user-1", email: "u@example.test", role: "MEMBER" }),
      findUser: async () => ({
        id: "user-1",
        role: "MEMBER",
        status: "APPROVED",
        tenantId: "tenant-1",
      }),
      resolveTenantForUser: async () => "tenant-1",
      showcaseTenantId: async () => "showcase",
    };
    const app = createBase(crypto.randomUUID(), true);
    createErpApprovalRoutes(app, { approvals: service, scope });
    const record = await service.propose({
      scope: caller(),
      access: access(writer),
      connectionId: "odoo",
      queries: [create],
      summary: "Add a todo",
    });
    const handle = (path: string) =>
      app.handle(
        new Request(`http://local${path}`, {
          method: "POST",
          headers: { authorization: "Bearer valid" },
        }),
      );
    expect((await handle(`/erp/writes/${record.id}/approve`)).status).toBe(200);
    const response = await handle(`/erp/writes/${record.id}/undo`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { write: Record<string, unknown> };
    expect(body.write).toMatchObject({
      status: "pending",
      undoOf: record.id,
      queries: [{ method: "write", model: "project.task", ids: [64], vals: { active: false } }],
    });
    // The reverse is staged, not run: only the original create executed.
    expect(calls).toEqual([create]);
  });

  it("conflicts when undoing a proposal that has not executed", async () => {
    const h = harness();
    const record = await h.stage();
    expect((await h.request("POST", `/erp/writes/${record.id}/undo`)).status).toBe(409);
  });

  it("requires authentication for every decision", async () => {
    const h = harness();
    const record = await h.stage();
    const routes: [string, string][] = [
      ["GET", "/erp/writes"],
      ["POST", `/erp/writes/${record.id}/approve`],
      ["POST", `/erp/writes/${record.id}/cancel`],
      ["POST", `/erp/writes/${record.id}/undo`],
    ];
    for (const [method, path] of routes) {
      expect((await h.request(method, path, null)).status).toBe(401);
      expect((await h.request(method, path, "Bearer invalid")).status).toBe(401);
    }
    expect(h.calls).toHaveLength(0);
  });

  it("refuses an unapproved account and an unresolved tenant", async () => {
    const pending = harness({ status: "PENDING" });
    const record = await pending.stage();
    expect((await pending.request("GET", "/erp/writes")).status).toBe(403);
    expect((await pending.request("POST", `/erp/writes/${record.id}/approve`)).status).toBe(403);
    const noTenant = harness({ tenantId: null });
    expect((await noTenant.request("GET", "/erp/writes")).status).toBe(403);
    expect(pending.calls).toHaveLength(0);
  });

  it("will not decide another user's proposal", async () => {
    const h = harness();
    const theirs = await h.stage({ userId: "user-2" });
    expect((await h.request("POST", `/erp/writes/${theirs.id}/approve`)).status).toBe(404);
    expect((await h.request("POST", `/erp/writes/${theirs.id}/cancel`)).status).toBe(404);
    expect((await h.request("POST", `/erp/writes/${theirs.id}/undo`)).status).toBe(404);
    expect((await h.request("POST", "/erp/writes/missing-id/approve")).status).toBe(404);
    expect(h.calls).toHaveLength(0);
  });

  it("conflicts when cancelling an executed write", async () => {
    const h = harness();
    const record = await h.stage();
    await h.request("POST", `/erp/writes/${record.id}/approve`);
    expect((await h.request("POST", `/erp/writes/${record.id}/cancel`)).status).toBe(409);
  });

  it("refuses approval once the owner disabled writes", async () => {
    const h = harness({ disabled: true });
    const record = await h.stage();
    expect((await h.request("POST", `/erp/writes/${record.id}/approve`)).status).toBe(403);
    expect(h.calls).toHaveLength(0);
  });

  it("returns a failed write as a safe code, not a 500", async () => {
    const store = fakeStore();
    const writer: ErpWriter = {
      write: async () => {
        throw new SafeErpError("access_denied", "ERP model access denied");
      },
    };
    const service = new ErpApprovalService({
      store: store.port,
      resolveAccess: async () => access(writer),
    });
    const scope: ScopeDeps = {
      verify: async () => ({ userId: "user-1", email: "u@example.test", role: "MEMBER" }),
      findUser: async () => ({
        id: "user-1",
        role: "MEMBER",
        status: "APPROVED",
        tenantId: "tenant-1",
      }),
      resolveTenantForUser: async () => "tenant-1",
      showcaseTenantId: async () => "showcase",
    };
    const app = createBase(crypto.randomUUID(), true);
    createErpApprovalRoutes(app, { approvals: service, scope });
    const record = await service.propose({
      scope: caller(),
      access: access(writer),
      connectionId: "odoo",
      queries: [create],
      summary: "Add a todo",
    });
    const response = await app.handle(
      new Request(`http://local/erp/writes/${record.id}/approve`, {
        method: "POST",
        headers: { authorization: "Bearer valid" },
      }),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as { write: { status: string; result: string } };
    expect(body.write.status).toBe("failed");
    expect(body.write.result).toBe("access_denied");
  });
});

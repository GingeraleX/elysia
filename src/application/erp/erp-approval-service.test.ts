import { describe, expect, it } from "bun:test";
import type { CallerScope } from "../tenancy/caller-scope";
import type { ErpField, ErpReadQuery, ErpReader } from "../../domain/erp/erp-reader";
import type {
  ErpWriteBatch,
  ErpWriteQuery,
  ErpWriteResult,
  ErpWriter,
} from "../../domain/erp/erp-writer";
import { isAppError, type AppError, type ErrorCode } from "../../domain/errors";
import { SafeErpError } from "../../domain/erp/erp-error";
import { getMessages } from "../../domain/locales";
import type { ErpAccess } from "./erp-access";
import { ErpApprovalService } from "./erp-approval-service";
import type {
  ErpPendingWritePort,
  PendingWriteRecord,
  PendingWriteStatus,
} from "../../infrastructure/weaviate/erp-pending-write";

const scope = (patch: Partial<CallerScope> = {}): CallerScope => ({
  authenticated: true,
  guest: false,
  userId: "user-1",
  tenantId: "tenant-1",
  role: "OWNER",
  status: "APPROVED",
  isOwner: true,
  actingForOther: false,
  ...patch,
});

const create: ErpWriteQuery = {
  method: "create",
  model: "project.task",
  records: [{ name: "Todo" }],
};
const update: ErpWriteQuery = {
  method: "write",
  model: "project.task",
  ids: [136],
  vals: { name: "Done" },
};

const stubReader = {} as ErpReader;

/** A reader that records the queries it is asked and answers with fixed records. */
function fakeReader(
  records: Record<string, unknown>[],
  fail = false,
  fields: Record<string, ErpField> = {},
) {
  const reads: ErpReadQuery[] = [];
  const reader: ErpReader = {
    describe: async () => fields,
    identity: async () => ({ userId: 1, companyIds: [1] }),
    read: async (query) => {
      reads.push(query);
      if (fail) throw new Error("ERP read denied");
      return { records };
    },
  };
  return { reads, reader };
}

function fakeStore() {
  const rows = new Map<string, PendingWriteRecord>();
  const transitions: {
    id: string;
    status: PendingWriteStatus;
    result?: string | null;
    before?: string | null;
    records?: string | null;
  }[] = [];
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
    setStatus: async (id, status, result, before, records) => {
      transitions.push({ id, status, result, before, records });
      const row = rows.get(id);
      if (row)
        rows.set(id, {
          ...row,
          status,
          result: result !== undefined ? result : row.result,
          before: before !== undefined ? before : row.before,
          records: records !== undefined ? records : row.records,
          decided_at: new Date().toISOString(),
        });
    },
  };
  return { rows, transitions, port };
}

function fakeWriter(impl?: (query: ErpWriteQuery) => Promise<ErpWriteResult>) {
  const calls: ErpWriteQuery[] = [];
  const writer: ErpWriter = {
    write: async (query) => {
      calls.push(query);
      return impl ? impl(query) : { ids: [136] };
    },
  };
  return { calls, writer };
}

function access(
  writer: ErpWriter | undefined,
  models: string[] = ["project.task"],
  reader: ErpReader = stubReader,
): ErpAccess {
  return {
    connections: [
      { id: "odoo", name: "Silkode", models, limit: 20, reader, ...(writer ? { writer } : {}) },
    ],
    defaultConnectionId: "odoo",
  };
}

function setup(writer: ErpWriter | undefined = fakeWriter().writer, models?: string[]) {
  const store = fakeStore();
  const service = new ErpApprovalService({
    store: store.port,
    resolveAccess: async () => access(writer, models),
  });
  return { store, service };
}

async function denial(action: Promise<unknown>, code: ErrorCode): Promise<AppError> {
  try {
    await action;
  } catch (error) {
    expect(isAppError(error)).toBe(true);
    const safe = error as AppError;
    expect(safe.code).toBe(code);
    return safe;
  }
  throw new Error("Expected a denial");
}

describe("ERP approval service — propose", () => {
  it("stages a pending write bound to the caller, tenant and connection", async () => {
    const { store, service } = setup();
    const record = await service.propose({
      scope: scope(),
      access: access(fakeWriter().writer),
      connectionId: "odoo",
      queries: [create],
      summary: "Add a todo",
    });
    expect(record.status).toBe("pending");
    expect(record.tenant_id).toBe("tenant-1");
    expect(record.user_id).toBe("user-1");
    expect(record.connection_id).toBe("odoo");
    expect(record.model).toBe("project.task");
    expect(record.method).toBe("create");
    expect(record.result).toBeNull();
    expect(record.decided_at).toBeNull();
    expect(JSON.parse(record.payload)).toEqual([create]);
    expect(Date.parse(record.expires_at) - Date.parse(record.created_at)).toBe(24 * 60 * 60 * 1000);
    expect(store.rows.get(record.id)).toEqual(record);
  });

  it("binds the proposal to the conversation it was proposed in, defaulting to none", async () => {
    const { service } = setup();
    const base = {
      scope: scope(),
      access: access(fakeWriter().writer),
      connectionId: "odoo",
      queries: [create],
      summary: "x",
    };
    expect((await service.propose({ ...base, conversationId: "conv-1" })).conversation_id).toBe(
      "conv-1",
    );
    expect((await service.propose(base)).conversation_id).toBeNull();
    expect((await service.propose({ ...base, queryId: "q-1" })).query_id).toBe("q-1");
    expect((await service.propose(base)).query_id).toBeNull();
  });

  it("refuses a connection that has not opted into writes, storing nothing", async () => {
    const { store, service } = setup();
    await denial(
      service.propose({
        scope: scope(),
        access: access(undefined),
        connectionId: "odoo",
        queries: [create],
        summary: "x",
      }),
      "forbidden",
    );
    expect(store.rows.size).toBe(0);
  });

  it("refuses a model outside the connection allowlist", async () => {
    const { service } = setup();
    await denial(
      service.propose({
        scope: scope(),
        access: access(fakeWriter().writer, ["res.partner"]),
        connectionId: "odoo",
        queries: [create],
        summary: "x",
      }),
      "invalid_input",
    );
  });

  it("refuses an unknown connection and an invalid query", async () => {
    const { service } = setup();
    const base = { scope: scope(), access: access(fakeWriter().writer), summary: "x" };
    await denial(
      service.propose({ ...base, connectionId: "other", queries: [create] }),
      "forbidden",
    );
    await denial(
      service.propose({
        ...base,
        connectionId: "odoo",
        queries: [{ method: "create", model: "project.task", records: [] }] as ErpWriteBatch,
      }),
      "invalid_input",
    );
  });

  it("refuses a guest, an unauthenticated caller, and an unresolved tenant", async () => {
    const { service } = setup();
    const input = {
      access: access(fakeWriter().writer),
      connectionId: "odoo",
      queries: [create],
      summary: "x",
    };
    await denial(service.propose({ ...input, scope: scope({ guest: true }) }), "forbidden");
    await denial(
      service.propose({ ...input, scope: scope({ authenticated: false }) }),
      "forbidden",
    );
    await denial(service.propose({ ...input, scope: scope({ tenantId: null }) }), "forbidden");
  });

  it("defaults a blank summary and caps a long one", async () => {
    const { service } = setup();
    const base = {
      scope: scope(),
      access: access(fakeWriter().writer),
      connectionId: "odoo",
      queries: [create],
    };
    const blank = await service.propose({ ...base, summary: "   " });
    expect(blank.summary).toBe("create project.task");
    const long = await service.propose({ ...base, summary: "a".repeat(900) });
    expect(long.summary).toHaveLength(500);
  });
});

describe("ERP approval service — approve", () => {
  it("claims, executes once under the approver's writer, and stores the result", async () => {
    const writer = fakeWriter();
    const { store, service } = setup(writer.writer);
    const record = await service.propose({
      scope: scope(),
      access: access(writer.writer),
      connectionId: "odoo",
      queries: [update],
      summary: "Mark done",
    });
    const decided = await service.approve(scope(), record.id);
    expect(decided.status).toBe("executed");
    expect(JSON.parse(decided.result ?? "{}")).toEqual({ ids: [136] });
    expect(writer.calls).toEqual([update]);
    expect(store.transitions.map((t) => t.status)).toEqual(["executing", "executed"]);
    expect(store.rows.get(record.id)?.status).toBe("executed");
  });

  it("creates a bulk of records in one call, so they land together", async () => {
    const writer = fakeWriter(async () => ({ ids: [1, 2, 3] }));
    const { service } = setup(writer.writer);
    const bulk: ErpWriteQuery = {
      method: "create",
      model: "project.task",
      records: [{ name: "First" }, { name: "Second" }, { name: "Third" }],
    };
    const record = await service.propose({
      scope: scope(),
      access: access(writer.writer),
      connectionId: "odoo",
      queries: [bulk],
      summary: "Add three todos",
    });
    const decided = await service.approve(scope(), record.id);
    expect(decided.status).toBe("executed");
    expect(JSON.parse(decided.result ?? "{}")).toEqual({ ids: [1, 2, 3] });
    expect(writer.calls).toEqual([bulk]);
  });

  it("returns the stored result on a replayed approval without writing again", async () => {
    const writer = fakeWriter();
    const { service } = setup(writer.writer);
    const record = await service.propose({
      scope: scope(),
      access: access(writer.writer),
      connectionId: "odoo",
      queries: [create],
      summary: "x",
    });
    const first = await service.approve(scope(), record.id);
    const second = await service.approve(scope(), record.id);
    expect(second.status).toBe(first.status);
    expect(second.result).toBe(first.result);
    expect(writer.calls).toHaveLength(1);
  });

  it("reads back the touched records under the approver's credential", async () => {
    const writer = fakeWriter();
    const { reads, reader } = fakeReader([{ id: 136, display_name: "Done", name: "Done" }]);
    const store = fakeStore();
    const service = new ErpApprovalService({
      store: store.port,
      resolveAccess: async () => access(writer.writer, ["project.task"], reader),
    });
    const record = await service.propose({
      scope: scope(),
      access: access(writer.writer),
      connectionId: "odoo",
      queries: [update],
      summary: "Mark done",
    });
    const decided = await service.approve(scope(), record.id);
    expect(decided.status).toBe("executed");
    expect(decided.records).toEqual([{ id: 136, display_name: "Done", name: "Done" }]);
    expect(reads).toEqual([
      {
        method: "search_read",
        model: "project.task",
        domain: [["id", "in", [136]]],
        fields: ["name"],
        limit: 1,
      },
      {
        method: "search_read",
        model: "project.task",
        domain: [["id", "in", [136]]],
        fields: ["id", "display_name", "name"],
        limit: 1,
      },
    ]);
  });

  it("stores the read-back records so a later list still shows what changed", async () => {
    // The card refetches the queue after a decision or a reload; records that
    // lived only on the fresh approve response vanished from the trace.
    const writer = fakeWriter();
    const touched = [{ id: 136, display_name: "Done", name: "Done" }];
    const { reader } = fakeReader(touched);
    const store = fakeStore();
    const service = new ErpApprovalService({
      store: store.port,
      resolveAccess: async () => access(writer.writer, ["project.task"], reader),
    });
    const record = await service.propose({
      scope: scope(),
      access: access(writer.writer),
      connectionId: "odoo",
      queries: [update],
      summary: "Mark done",
    });
    await service.approve(scope(), record.id);
    expect(store.rows.get(record.id)?.records).toBe(JSON.stringify(touched));
    const [listed] = await service.listDecided(scope(), 10);
    expect(listed?.records).toEqual(touched);
  });

  it("returns the stored records on a replayed approval", async () => {
    const writer = fakeWriter();
    const touched = [{ id: 136, display_name: "Todo", name: "Todo" }];
    const { reader } = fakeReader(touched);
    const store = fakeStore();
    const service = new ErpApprovalService({
      store: store.port,
      resolveAccess: async () => access(writer.writer, ["project.task"], reader),
    });
    const record = await service.propose({
      scope: scope(),
      access: access(writer.writer),
      connectionId: "odoo",
      queries: [create],
      summary: "x",
    });
    await service.approve(scope(), record.id);
    const replayed = await service.approve(scope(), record.id);
    expect(replayed.records).toEqual(touched);
    expect(writer.calls).toHaveLength(1);
  });

  it("still reports an executed write when the read-back fails", async () => {
    const writer = fakeWriter();
    const { reader } = fakeReader([], true);
    const store = fakeStore();
    const service = new ErpApprovalService({
      store: store.port,
      resolveAccess: async () => access(writer.writer, ["project.task"], reader),
    });
    const record = await service.propose({
      scope: scope(),
      access: access(writer.writer),
      connectionId: "odoo",
      queries: [create],
      summary: "x",
    });
    const decided = await service.approve(scope(), record.id);
    expect(decided.status).toBe("executed");
    expect(decided.records).toEqual([]);
    expect(writer.calls).toHaveLength(1);
  });

  it("serializes concurrent approvals so the write runs once", async () => {
    const writer = fakeWriter();
    const { service } = setup(writer.writer);
    const record = await service.propose({
      scope: scope(),
      access: access(writer.writer),
      connectionId: "odoo",
      queries: [create],
      summary: "x",
    });
    const [a, b] = await Promise.all([
      service.approve(scope(), record.id),
      service.approve(scope(), record.id),
    ]);
    expect(a.status).toBe("executed");
    expect(b.status).toBe("executed");
    expect(writer.calls).toHaveLength(1);
  });

  it("refuses another user's or another tenant's proposal", async () => {
    const writer = fakeWriter();
    const { service } = setup(writer.writer);
    const record = await service.propose({
      scope: scope(),
      access: access(writer.writer),
      connectionId: "odoo",
      queries: [create],
      summary: "x",
    });
    await denial(service.approve(scope({ userId: "user-2" }), record.id), "not_found");
    await denial(service.approve(scope({ tenantId: "tenant-2" }), record.id), "not_found");
    await denial(service.approve(scope(), "missing-id"), "not_found");
    expect(writer.calls).toHaveLength(0);
  });

  it("refuses when the owner disabled writes after the proposal", async () => {
    const store = fakeStore();
    const writer = fakeWriter();
    const service = new ErpApprovalService({
      store: store.port,
      resolveAccess: async () => access(undefined),
    });
    const record = await service.propose({
      scope: scope(),
      access: access(writer.writer),
      connectionId: "odoo",
      queries: [create],
      summary: "x",
    });
    await denial(service.approve(scope(), record.id), "forbidden");
    expect(writer.calls).toHaveLength(0);
    expect(store.rows.get(record.id)?.status).toBe("pending");
  });

  it("refuses when the model is no longer allowlisted", async () => {
    const writer = fakeWriter();
    const { service } = setup(writer.writer, ["res.partner"]);
    const record = await service.propose({
      scope: scope(),
      access: access(writer.writer),
      connectionId: "odoo",
      queries: [create],
      summary: "x",
    });
    await denial(service.approve(scope(), record.id), "forbidden");
    expect(writer.calls).toHaveLength(0);
  });

  it("refuses an expired proposal and discards it", async () => {
    const writer = fakeWriter();
    const { store, service } = setup(writer.writer);
    const record = await service.propose({
      scope: scope(),
      access: access(writer.writer),
      connectionId: "odoo",
      queries: [create],
      summary: "x",
    });
    store.rows.get(record.id)!.expires_at = new Date(Date.now() - 1000).toISOString();
    await denial(service.approve(scope(), record.id), "conflict");
    expect(store.rows.get(record.id)?.status).toBe("discarded");
    expect(writer.calls).toHaveLength(0);
  });

  it("refuses a proposal that is no longer pending", async () => {
    const writer = fakeWriter();
    const { store, service } = setup(writer.writer);
    const record = await service.propose({
      scope: scope(),
      access: access(writer.writer),
      connectionId: "odoo",
      queries: [create],
      summary: "x",
    });
    for (const status of ["discarded", "failed", "executing"] as PendingWriteStatus[]) {
      store.rows.get(record.id)!.status = status;
      await denial(service.approve(scope(), record.id), "conflict");
    }
    expect(writer.calls).toHaveLength(0);
  });

  it("stores a failed record with the adapter's safe code, not its English message", async () => {
    const writer = fakeWriter(async () => {
      throw new SafeErpError("access_denied", "ERP model access denied");
    });
    const { store, service } = setup(writer.writer);
    const record = await service.propose({
      scope: scope(),
      access: access(writer.writer),
      connectionId: "odoo",
      queries: [create],
      summary: "x",
    });
    const decided = await service.approve(scope(), record.id);
    expect(decided.status).toBe("failed");
    expect(decided.result).toBe("access_denied");
    expect(store.transitions.map((t) => t.status)).toEqual(["executing", "failed"]);
  });

  it("stores a neutral code when the failure is not a safe ERP error", async () => {
    const writer = fakeWriter(async () => {
      throw new Error("socket hang up");
    });
    const { store, service } = setup(writer.writer);
    const record = await service.propose({
      scope: scope(),
      access: access(writer.writer),
      connectionId: "odoo",
      queries: [create],
      summary: "x",
    });
    const decided = await service.approve(scope(), record.id);
    expect(decided.status).toBe("failed");
    expect(decided.result).toBe("request_failed");
    expect(store.rows.get(record.id)?.result).toBe("request_failed");
  });

  it("refuses a corrupt or mismatched stored payload", async () => {
    const writer = fakeWriter();
    const { store, service } = setup(writer.writer);
    const record = await service.propose({
      scope: scope(),
      access: access(writer.writer),
      connectionId: "odoo",
      queries: [create],
      summary: "x",
    });
    store.rows.get(record.id)!.payload = "{not json";
    await denial(service.approve(scope(), record.id), "invalid_input");
    store.rows.get(record.id)!.payload = JSON.stringify([{ ...create, model: "res.partner" }]);
    await denial(service.approve(scope(), record.id), "invalid_input");
    expect(writer.calls).toHaveLength(0);
  });

  it("will not execute a proposal that was cancelled first", async () => {
    const writer = fakeWriter();
    const { service } = setup(writer.writer);
    const record = await service.propose({
      scope: scope(),
      access: access(writer.writer),
      connectionId: "odoo",
      queries: [create],
      summary: "x",
    });
    await service.cancel(scope(), record.id);
    await denial(service.approve(scope(), record.id), "conflict");
    expect(writer.calls).toHaveLength(0);
  });
});

describe("ERP approval service — cancel and list", () => {
  it("discards a pending proposal and is idempotent", async () => {
    const { store, service } = setup();
    const record = await service.propose({
      scope: scope(),
      access: access(fakeWriter().writer),
      connectionId: "odoo",
      queries: [create],
      summary: "x",
    });
    const cancelled = await service.cancel(scope(), record.id);
    expect(cancelled.status).toBe("discarded");
    expect(await service.cancel(scope(), record.id)).toEqual(cancelled);
    expect(store.rows.get(record.id)?.status).toBe("discarded");
  });

  it("refuses to cancel an executed write or another user's proposal", async () => {
    const writer = fakeWriter();
    const { service } = setup(writer.writer);
    const record = await service.propose({
      scope: scope(),
      access: access(writer.writer),
      connectionId: "odoo",
      queries: [create],
      summary: "x",
    });
    await service.approve(scope(), record.id);
    await denial(service.cancel(scope(), record.id), "conflict");
    await denial(service.cancel(scope({ userId: "user-2" }), record.id), "not_found");
  });

  it("lists only the caller's pending proposals in their tenant", async () => {
    const { service } = setup();
    const writer = fakeWriter().writer;
    const mine = await service.propose({
      scope: scope(),
      access: access(writer),
      connectionId: "odoo",
      queries: [create],
      summary: "mine",
    });
    await service.propose({
      scope: scope({ userId: "user-2" }),
      access: access(writer),
      connectionId: "odoo",
      queries: [create],
      summary: "theirs",
    });
    const executed = await service.propose({
      scope: scope(),
      access: access(writer),
      connectionId: "odoo",
      queries: [create],
      summary: "done",
    });
    await service.approve(scope(), executed.id);
    const listed = await service.list(scope());
    expect(listed.map((r) => r.id)).toEqual([mine.id]);
  });

  it("refuses a guest for approve, cancel and list", async () => {
    const { service } = setup();
    const guest = scope({ guest: true, authenticated: false, status: "GUEST" });
    await denial(service.approve(guest, "id"), "forbidden");
    await denial(service.cancel(guest, "id"), "forbidden");
    await denial(service.list(guest), "forbidden");
    await denial(service.listDecided(guest, 10), "forbidden");
  });

  it("lists the caller's decided proposals, newest decision first, up to the limit", async () => {
    const writer = fakeWriter().writer;
    const { store, service } = setup(writer);
    const base = {
      scope: scope(),
      access: access(writer),
      connectionId: "odoo",
      queries: [create],
    };
    const approved = await service.propose({ ...base, summary: "approved" });
    const cancelled = await service.propose({ ...base, summary: "cancelled" });
    await service.propose({ ...base, summary: "still pending" });
    await service.approve(scope(), approved.id);
    await service.cancel(scope(), cancelled.id);
    store.rows.get(approved.id)!.decided_at = "2026-11-15T10:00:00.000Z";
    store.rows.get(cancelled.id)!.decided_at = "2026-11-15T11:00:00.000Z";
    const decided = await service.listDecided(scope(), 10);
    expect(decided.map((r) => r.id)).toEqual([cancelled.id, approved.id]);
    expect((await service.listDecided(scope(), 1)).map((r) => r.id)).toEqual([cancelled.id]);
  });

  it("scopes the pending queue and decided trace to one conversation", async () => {
    const writer = fakeWriter().writer;
    const { store, service } = setup(writer);
    const base = {
      scope: scope(),
      access: access(writer),
      connectionId: "odoo",
      queries: [create],
    };
    const pendingHere = await service.propose({ ...base, summary: "here", conversationId: "c1" });
    const decidedHere = await service.propose({ ...base, summary: "done", conversationId: "c1" });
    await service.propose({ ...base, summary: "elsewhere", conversationId: "c2" });
    await service.propose({ ...base, summary: "legacy" });
    await service.approve(scope(), decidedHere.id);
    store.rows.get(decidedHere.id)!.decided_at = "2026-11-15T10:00:00.000Z";
    expect((await service.list(scope(), "c1")).map((r) => r.id)).toEqual([pendingHere.id]);
    expect((await service.listDecided(scope(), 10, "c1")).map((r) => r.id)).toEqual([
      decidedHere.id,
    ]);
  });

  it("scopes the pending queue and decided trace to one turn within a conversation", async () => {
    const writer = fakeWriter().writer;
    const { store, service } = setup(writer);
    const base = {
      scope: scope(),
      access: access(writer),
      connectionId: "odoo",
      queries: [create],
    };
    const pendingHere = await service.propose({
      ...base,
      summary: "here",
      conversationId: "c1",
      queryId: "q1",
    });
    const decidedHere = await service.propose({
      ...base,
      summary: "done",
      conversationId: "c1",
      queryId: "q1",
    });
    await service.propose({ ...base, summary: "other turn", conversationId: "c1", queryId: "q2" });
    await service.approve(scope(), decidedHere.id);
    store.rows.get(decidedHere.id)!.decided_at = "2026-11-15T10:00:00.000Z";
    expect((await service.list(scope(), "c1", "q1")).map((r) => r.id)).toEqual([pendingHere.id]);
    expect((await service.listDecided(scope(), 10, "c1", "q1")).map((r) => r.id)).toEqual([
      decidedHere.id,
    ]);
  });
});

describe("ERP approval service — undo", () => {
  /** A service whose connection reads a fixed before-image and field metadata. */
  function undoSetup(
    writer: ErpWriter,
    records: Record<string, unknown>[],
    fields: Record<string, ErpField>,
  ) {
    const store = fakeStore();
    const { reader } = fakeReader(records, false, fields);
    const service = new ErpApprovalService({
      store: store.port,
      resolveAccess: async () => access(writer, ["project.task"], reader),
    });
    return { store, service };
  }

  it("stages the before-image of an executed edit as a fresh pending reverse", async () => {
    const writer = fakeWriter();
    const { service } = undoSetup(writer.writer, [{ id: 136, name: "Old" }], {
      name: { label: "Name", type: "char" },
    });
    const record = await service.propose({
      scope: scope(),
      access: access(writer.writer),
      connectionId: "odoo",
      queries: [update],
      summary: "Mark done",
    });
    await service.approve(scope(), record.id);
    const reverse = await service.undo(scope(), record.id, getMessages("en"));
    expect(reverse.status).toBe("pending");
    expect(reverse.undo_of).toBe(record.id);
    expect(reverse.summary).toBe("Undo: Mark done");
    expect(JSON.parse(reverse.payload)).toEqual([
      {
        method: "write",
        model: "project.task",
        ids: [136],
        vals: { name: "Old" },
      },
    ]);
    // Undo only stages; it never executes the reverse itself.
    expect(writer.calls).toEqual([update]);
  });

  it("stages an archive of the records an executed create produced", async () => {
    const writer = fakeWriter(async () => ({ ids: [64] }));
    const { service } = undoSetup(writer.writer, [{ id: 64, display_name: "Todo" }], {
      active: { label: "Active", type: "boolean" },
    });
    const record = await service.propose({
      scope: scope(),
      access: access(writer.writer),
      connectionId: "odoo",
      queries: [create],
      summary: "Add a todo",
    });
    await service.approve(scope(), record.id);
    const reverse = await service.undo(scope(), record.id, getMessages("en"));
    expect(reverse.status).toBe("pending");
    expect(reverse.undo_of).toBe(record.id);
    expect(JSON.parse(reverse.payload)).toEqual([
      {
        method: "write",
        model: "project.task",
        ids: [64],
        vals: { active: false },
      },
    ]);
    expect(writer.calls).toEqual([create]);
  });

  it("reverses a bulk edit record by record, each with its own before-image", async () => {
    const writer = fakeWriter(async () => ({ ids: [136, 137] }));
    const { service } = undoSetup(
      writer.writer,
      [
        { id: 136, name: "First" },
        { id: 137, name: "Second" },
      ],
      { name: { label: "Name", type: "char" } },
    );
    const bulk: ErpWriteQuery = {
      method: "write",
      model: "project.task",
      ids: [136, 137],
      vals: { name: "Done" },
    };
    const record = await service.propose({
      scope: scope(),
      access: access(writer.writer),
      connectionId: "odoo",
      queries: [bulk],
      summary: "Mark both done",
    });
    await service.approve(scope(), record.id);
    const reverse = await service.undo(scope(), record.id, getMessages("en"));
    expect(reverse.status).toBe("pending");
    expect(JSON.parse(reverse.payload)).toEqual([
      { method: "write", model: "project.task", ids: [136], vals: { name: "First" } },
      { method: "write", model: "project.task", ids: [137], vals: { name: "Second" } },
    ]);
  });

  it("restores in one write the records that shared a before-image", async () => {
    const writer = fakeWriter(async () => ({ ids: [136, 137] }));
    const { service } = undoSetup(
      writer.writer,
      [
        { id: 136, name: "Same" },
        { id: 137, name: "Same" },
      ],
      { name: { label: "Name", type: "char" } },
    );
    const bulk: ErpWriteQuery = {
      method: "write",
      model: "project.task",
      ids: [136, 137],
      vals: { name: "Done" },
    };
    const record = await service.propose({
      scope: scope(),
      access: access(writer.writer),
      connectionId: "odoo",
      queries: [bulk],
      summary: "Mark both done",
    });
    await service.approve(scope(), record.id);
    const reverse = await service.undo(scope(), record.id, getMessages("en"));
    expect(JSON.parse(reverse.payload)).toEqual([
      { method: "write", model: "project.task", ids: [136, 137], vals: { name: "Same" } },
    ]);
  });

  it("binds the reverse to the conversation of the write it undoes", async () => {
    const writer = fakeWriter();
    const { service } = undoSetup(writer.writer, [{ id: 136, name: "Old" }], {
      name: { label: "Name", type: "char" },
    });
    const record = await service.propose({
      scope: scope(),
      access: access(writer.writer),
      connectionId: "odoo",
      queries: [update],
      summary: "Mark done",
      conversationId: "conv-1",
      queryId: "q-1",
    });
    await service.approve(scope(), record.id);
    const reverse = await service.undo(scope(), record.id, getMessages("en"));
    expect(reverse.conversation_id).toBe("conv-1");
    expect(reverse.query_id).toBe("q-1");
    expect(reverse.undo_of).toBe(record.id);
  });

  it("prefixes the reverse in the reader's language, not an English Undo", async () => {
    const writer = fakeWriter();
    const { service } = undoSetup(writer.writer, [{ id: 136, name: "Old" }], {
      name: { label: "Name", type: "char" },
    });
    const record = await service.propose({
      scope: scope(),
      access: access(writer.writer),
      connectionId: "odoo",
      queries: [update],
      summary: "Mark done",
    });
    await service.approve(scope(), record.id);
    const reverse = await service.undo(scope(), record.id, getMessages("it"));
    expect(reverse.summary).toBe("Ripristino: Mark done");
  });

  it("refuses to undo a proposal that has not executed", async () => {
    const writer = fakeWriter();
    const { service } = undoSetup(writer.writer, [], {});
    const record = await service.propose({
      scope: scope(),
      access: access(writer.writer),
      connectionId: "odoo",
      queries: [create],
      summary: "x",
    });
    await denial(service.undo(scope(), record.id, getMessages("en")), "conflict");
  });

  it("refuses to undo an edit whose before-image was never captured", async () => {
    const writer = fakeWriter();
    // The read-back fails, so approval stores no before-image.
    const store = fakeStore();
    const { reader } = fakeReader([], true);
    const service = new ErpApprovalService({
      store: store.port,
      resolveAccess: async () => access(writer.writer, ["project.task"], reader),
    });
    const record = await service.propose({
      scope: scope(),
      access: access(writer.writer),
      connectionId: "odoo",
      queries: [update],
      summary: "x",
    });
    await service.approve(scope(), record.id);
    await denial(service.undo(scope(), record.id, getMessages("en")), "conflict");
  });

  it("refuses to archive a create on a model with no active field", async () => {
    const writer = fakeWriter(async () => ({ ids: [64] }));
    const { service } = undoSetup(writer.writer, [{ id: 64 }], {
      name: { label: "Name", type: "char" },
    });
    const record = await service.propose({
      scope: scope(),
      access: access(writer.writer),
      connectionId: "odoo",
      queries: [create],
      summary: "x",
    });
    await service.approve(scope(), record.id);
    await denial(service.undo(scope(), record.id, getMessages("en")), "conflict");
  });

  it("refuses to undo an undo, and refuses a second undo while one is pending", async () => {
    const writer = fakeWriter();
    const { store, service } = undoSetup(writer.writer, [{ id: 136, name: "Old" }], {
      name: { label: "Name", type: "char" },
    });
    const record = await service.propose({
      scope: scope(),
      access: access(writer.writer),
      connectionId: "odoo",
      queries: [update],
      summary: "x",
    });
    await service.approve(scope(), record.id);
    const reverse = await service.undo(scope(), record.id, getMessages("en"));
    await denial(service.undo(scope(), record.id, getMessages("en")), "conflict");
    store.rows.get(reverse.id)!.status = "executed";
    await denial(service.undo(scope(), reverse.id, getMessages("en")), "conflict");
  });

  it("refuses another user's or another tenant's executed write", async () => {
    const writer = fakeWriter();
    const { service } = undoSetup(writer.writer, [{ id: 136, name: "Old" }], {
      name: { label: "Name", type: "char" },
    });
    const record = await service.propose({
      scope: scope(),
      access: access(writer.writer),
      connectionId: "odoo",
      queries: [update],
      summary: "x",
    });
    await service.approve(scope(), record.id);
    await denial(
      service.undo(scope({ userId: "user-2" }), record.id, getMessages("en")),
      "not_found",
    );
    await denial(
      service.undo(scope({ tenantId: "tenant-2" }), record.id, getMessages("en")),
      "not_found",
    );
  });

  it("refuses a guest", async () => {
    const { service } = setup();
    await denial(
      service.undo(
        scope({ guest: true, authenticated: false, status: "GUEST" }),
        "id",
        getMessages("en"),
      ),
      "forbidden",
    );
  });
});

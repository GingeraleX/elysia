import { describe, expect, it } from "bun:test";
import type { WeaviateClient as V3Client } from "weaviate-client";
import type { ErpWriteBatch } from "../../domain/erp/erp-writer";
import { ErpPendingWriteStore, type PendingWriteRecord } from "./erp-pending-write";

const create: ErpWriteBatch = [
  { method: "create", model: "project.task", records: [{ name: "Todo" }] },
];

const record = (patch: Partial<PendingWriteRecord> = {}): PendingWriteRecord => ({
  id: "11111111-1111-4111-8111-111111111111",
  tenant_id: "tenant-1",
  user_id: "user-1",
  connection_id: "odoo",
  model: "project.task",
  method: "create",
  payload: JSON.stringify(create),
  summary: "Add a todo",
  status: "pending",
  result: null,
  before: null,
  records: null,
  undo_of: null,
  conversation_id: null,
  query_id: null,
  created_at: "2026-11-15T10:00:00.000Z",
  expires_at: "2026-11-16T10:00:00.000Z",
  decided_at: null,
  ...patch,
});

type Stored = { uuid: string; properties: Record<string, unknown> };

function matches(properties: Record<string, unknown>, filter: unknown): boolean {
  if (filter && typeof filter === "object" && "operator" in filter) {
    const and = filter as { operator: string; filters: unknown[] };
    if (and.operator === "And") return and.filters.every((f) => matches(properties, f));
  }
  const eq = (filter as { __eq?: [string, unknown] } | null)?.__eq;
  return eq ? properties[eq[0]] === eq[1] : true;
}

function fakeClient() {
  const objects = new Map<string, Stored>();
  const inserts: { id?: string; properties: Record<string, unknown> }[] = [];
  const updates: { id: string; properties: Record<string, unknown> }[] = [];
  const names: string[] = [];
  const collection = {
    filter: {
      byProperty: (name: string) => ({ equal: (value: unknown) => ({ __eq: [name, value] }) }),
    },
    data: {
      insert: async ({ id, properties }: { id?: string; properties: Record<string, unknown> }) => {
        inserts.push({ id, properties });
        const uuid = id ?? String(properties.uuid);
        objects.set(uuid, { uuid, properties: { ...properties } });
      },
      update: async ({ id, properties }: { id: string; properties: Record<string, unknown> }) => {
        updates.push({ id, properties });
        const existing = objects.get(id);
        if (existing) existing.properties = { ...existing.properties, ...properties };
      },
    },
    query: {
      fetchObjects: async ({ filters, limit }: { filters?: unknown; limit?: number }) => {
        const all = [...objects.values()].filter((o) => matches(o.properties, filters));
        return { objects: all.slice(0, limit ?? all.length) };
      },
    },
  };
  const client = {
    collections: {
      get: (name: string) => {
        names.push(name);
        return collection;
      },
    },
  };
  const port = {
    v3: async () => client as unknown as V3Client,
    retry: async <T>(fn: () => Promise<T>) => fn(),
  };
  return { objects, inserts, updates, names, store: new ErpPendingWriteStore(port) };
}

describe("ErpPendingWriteStore", () => {
  it("inserts into the ErpPendingWrite class with the proposal id as the object id", async () => {
    const { store, inserts, names } = fakeClient();
    const row = record();
    await store.create(row);
    expect(names).toContain("ErpPendingWrite");
    expect(inserts[0]?.id).toBe(row.id);
    expect(inserts[0]?.properties).toEqual({
      uuid: row.id,
      tenant_id: "tenant-1",
      user_id: "user-1",
      connection_id: "odoo",
      model: "project.task",
      method: "create",
      payload: JSON.stringify(create),
      summary: "Add a todo",
      status: "pending",
      result: "",
      before: "",
      records: "",
      undo_of: "",
      conversation_id: "",
      query_id: "",
      created_at: row.created_at,
      expires_at: row.expires_at,
    });
  });

  it("omits decided_at on a pending proposal: a date property rejects an empty string", async () => {
    // Weaviate validates decided_at as RFC3339; "" is a 422, so an undecided
    // proposal must leave the property absent rather than blank.
    const { store, inserts } = fakeClient();
    await store.create(record());
    expect(inserts[0]?.properties).not.toHaveProperty("decided_at");
  });

  it("round-trips a pending proposal, reading absent result and decided_at as null", async () => {
    const { store } = fakeClient();
    const row = record();
    await store.create(row);
    expect(await store.find(row.id)).toEqual(row);
  });

  it("round-trips an executed proposal with its result and decision time", async () => {
    const { store } = fakeClient();
    const row = record({
      status: "executed",
      result: JSON.stringify({ ids: [136] }),
      decided_at: "2026-11-15T11:00:00.000Z",
    });
    await store.create(row);
    expect(await store.find(row.id)).toEqual(row);
  });

  it("stores a before-image on completion and round-trips an undo link", async () => {
    const { store } = fakeClient();
    const row = record({
      status: "executed",
      result: JSON.stringify({ ids: [136] }),
      decided_at: "2026-11-15T11:00:00.000Z",
    });
    await store.create(row);
    const before = JSON.stringify({ name: "Old" });
    await store.setStatus(row.id, "executed", row.result, before);
    expect((await store.find(row.id))?.before).toBe(before);
    const reverse = record({ id: "22222222-2222-4222-8222-222222222222", undo_of: row.id });
    await store.create(reverse);
    expect((await store.find(reverse.id))?.undo_of).toBe(row.id);
  });

  it("persists the read-back records at approval, so a later read still shows them", async () => {
    // The card re-reads the queue after a reload; records returned only on the
    // fresh approve response left the executed trace without its table.
    const { store } = fakeClient();
    const row = record();
    await store.create(row);
    const records = JSON.stringify([{ id: 136, display_name: "Todo", name: "Todo" }]);
    await store.setStatus(row.id, "executed", JSON.stringify({ ids: [136] }), null, records);
    expect((await store.find(row.id))?.records).toBe(records);
    expect((await store.listDecided("tenant-1", "user-1", 10))[0]?.records).toBe(records);
  });

  it("leaves stored records untouched when a transition carries none", async () => {
    const { store } = fakeClient();
    const records = JSON.stringify([{ id: 136, display_name: "Todo" }]);
    const row = record({
      status: "executed",
      result: JSON.stringify({ ids: [136] }),
      records,
      decided_at: "2026-11-15T11:00:00.000Z",
    });
    await store.create(row);
    await store.setStatus(row.id, "executed", row.result);
    expect((await store.find(row.id))?.records).toBe(records);
  });

  it("returns null for a missing id or a row missing an essential field", async () => {
    const { store, objects } = fakeClient();
    expect(await store.find("missing")).toBeNull();
    await store.create(record());
    objects.get(record().id)!.properties.status = "bogus";
    expect(await store.find(record().id)).toBeNull();
    objects.get(record().id)!.properties.status = "pending";
    objects.get(record().id)!.properties.method = "unlink";
    expect(await store.find(record().id)).toBeNull();
  });

  it("lists only the proposer's pending rows in their tenant, newest first", async () => {
    const { store } = fakeClient();
    const older = record({
      id: "22222222-2222-4222-8222-222222222222",
      created_at: "2026-11-15T09:00:00.000Z",
    });
    const newer = record({
      id: "33333333-3333-4333-8333-333333333333",
      created_at: "2026-11-15T12:00:00.000Z",
    });
    await store.create(older);
    await store.create(newer);
    await store.create(record({ id: "44444444-4444-4444-8444-444444444444", user_id: "user-2" }));
    await store.create(
      record({ id: "55555555-5555-4555-8555-555555555555", tenant_id: "tenant-2" }),
    );
    await store.create(record({ id: "66666666-6666-4666-8666-666666666666", status: "executed" }));
    const listed = await store.listPending("tenant-1", "user-1");
    expect(listed.map((r) => r.id)).toEqual([newer.id, older.id]);
  });

  it("lists the proposer's decided rows, newest decision first, up to the limit", async () => {
    const { store } = fakeClient();
    const executed = record({
      id: "22222222-2222-4222-8222-222222222222",
      status: "executed",
      result: JSON.stringify({ ids: [136] }),
      decided_at: "2026-11-15T11:00:00.000Z",
    });
    const discarded = record({
      id: "33333333-3333-4333-8333-333333333333",
      status: "discarded",
      decided_at: "2026-11-15T12:00:00.000Z",
    });
    const failed = record({
      id: "44444444-4444-4444-8444-444444444444",
      status: "failed",
      result: "access_denied",
      decided_at: "2026-11-15T10:00:00.000Z",
    });
    await store.create(executed);
    await store.create(discarded);
    await store.create(failed);
    await store.create(record({ id: "55555555-5555-4555-8555-555555555555" }));
    await store.create(
      record({
        id: "66666666-6666-4666-8666-666666666666",
        status: "executed",
        user_id: "user-2",
        decided_at: "2026-11-15T13:00:00.000Z",
      }),
    );
    await store.create(
      record({
        id: "77777777-7777-4777-8777-777777777777",
        status: "discarded",
        tenant_id: "tenant-2",
        decided_at: "2026-11-15T13:00:00.000Z",
      }),
    );
    const listed = await store.listDecided("tenant-1", "user-1", 10);
    expect(listed.map((r) => r.id)).toEqual([discarded.id, executed.id, failed.id]);
    expect((await store.listDecided("tenant-1", "user-1", 2)).map((r) => r.id)).toEqual([
      discarded.id,
      executed.id,
    ]);
  });

  it("stores the conversation a write was proposed in and round-trips it", async () => {
    const { store, inserts } = fakeClient();
    const row = record({ conversation_id: "conv-1" });
    await store.create(row);
    expect(inserts[0]?.properties.conversation_id).toBe("conv-1");
    expect((await store.find(row.id))?.conversation_id).toBe("conv-1");
  });

  it("scopes pending and decided lists to one conversation, dropping unscoped rows", async () => {
    const { store } = fakeClient();
    const pendingHere = record({
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      conversation_id: "conv-1",
    });
    const pendingElsewhere = record({
      id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      conversation_id: "conv-2",
    });
    const legacy = record({ id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", conversation_id: null });
    const decidedHere = record({
      id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
      conversation_id: "conv-1",
      status: "executed",
      result: JSON.stringify({ ids: [136] }),
      decided_at: "2026-11-15T11:00:00.000Z",
    });
    const decidedElsewhere = record({
      id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
      conversation_id: "conv-2",
      status: "discarded",
      decided_at: "2026-11-15T12:00:00.000Z",
    });
    for (const row of [pendingHere, pendingElsewhere, legacy, decidedHere, decidedElsewhere])
      await store.create(row);
    expect((await store.listPending("tenant-1", "user-1", "conv-1")).map((r) => r.id)).toEqual([
      pendingHere.id,
    ]);
    expect((await store.listDecided("tenant-1", "user-1", 10, "conv-1")).map((r) => r.id)).toEqual([
      decidedHere.id,
    ]);
    // No conversation filter keeps every row for the user, including legacy ones.
    expect((await store.listPending("tenant-1", "user-1")).map((r) => r.id)).toContain(legacy.id);
  });

  it("scopes pending and decided lists to one turn within a conversation", async () => {
    // Two writes staged in the same chat but different turns: each card reads
    // only its own turn, so a later proposal never pollutes an earlier turn.
    const { store, inserts } = fakeClient();
    const here = record({
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      conversation_id: "conv-1",
      query_id: "q-1",
    });
    const otherTurn = record({
      id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      conversation_id: "conv-1",
      query_id: "q-2",
    });
    const decidedHere = record({
      id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      conversation_id: "conv-1",
      query_id: "q-1",
      status: "executed",
      result: JSON.stringify({ ids: [136] }),
      decided_at: "2026-11-15T11:00:00.000Z",
    });
    const decidedOtherTurn = record({
      id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
      conversation_id: "conv-1",
      query_id: "q-2",
      status: "discarded",
      decided_at: "2026-11-15T12:00:00.000Z",
    });
    for (const row of [here, otherTurn, decidedHere, decidedOtherTurn]) await store.create(row);
    expect(inserts[0]?.properties.query_id).toBe("q-1");
    expect(
      (await store.listPending("tenant-1", "user-1", "conv-1", "q-1")).map((r) => r.id),
    ).toEqual([here.id]);
    expect(
      (await store.listDecided("tenant-1", "user-1", 10, "conv-1", "q-1")).map((r) => r.id),
    ).toEqual([decidedHere.id]);
    // The conversation alone still returns both turns' rows.
    expect((await store.listPending("tenant-1", "user-1", "conv-1")).map((r) => r.id)).toEqual([
      here.id,
      otherTurn.id,
    ]);
  });

  it("claims and completes by updating status, result and decided_at without clobbering the payload", async () => {
    const { store, updates, objects } = fakeClient();
    const row = record();
    await store.create(row);
    await store.setStatus(row.id, "executing");
    expect(updates[0]?.id).toBe(row.id);
    expect(updates[0]?.properties.status).toBe("executing");
    expect(typeof updates[0]?.properties.decided_at).toBe("string");
    expect(updates[0]?.properties.result).toBeUndefined();

    await store.setStatus(row.id, "executed", JSON.stringify({ ids: [136] }));
    expect(updates[1]?.properties.result).toBe(JSON.stringify({ ids: [136] }));
    const stored = objects.get(row.id)!;
    expect(stored.properties.payload).toBe(JSON.stringify(create));
    expect(stored.properties.status).toBe("executed");
    expect((await store.find(row.id))?.result).toBe(JSON.stringify({ ids: [136] }));
  });
});

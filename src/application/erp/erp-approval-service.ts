import type { CallerScope } from "../tenancy/caller-scope";
import {
  parseErpWriteQuery,
  type ErpWriteQuery,
  type ErpWriteValue,
} from "../../domain/erp/erp-writer";
import { beforeImage, compensatingWrite, type UndoEvidence } from "../../domain/erp/erp-undo";
import { SafeErpError } from "../../domain/erp/erp-error";
import { erpUndoSummary } from "../../domain/erp/erp-summary";
import type { Messages } from "../../domain/locales";
import { conflict, forbidden, invalidInput, notFound } from "../../domain/errors";
import { resolveErpAccess, type ErpAccess, type ErpConnectionAccess } from "./erp-access";
import type {
  ErpPendingWritePort,
  PendingWriteRecord,
} from "../../infrastructure/weaviate/erp-pending-write";
import type { WeaviateService } from "../../infrastructure/weaviate/service";

/**
 * Staging a business write, then running it only once a human confirms.
 *
 * The model never executes a write: it proposes one, which is persisted here as
 * `pending`. An approved caller — the same person who asked, acting through a
 * REST endpoint the model cannot reach — confirms it. Approval re-resolves the
 * caller's ERP access from live settings, so a connection the owner disabled
 * after the proposal was made can no longer run, and the write executes under
 * the approver's own assigned credential and its Odoo ACLs.
 *
 * Execution is at-most-once. A proposal is claimed (`pending → executing`)
 * before the adapter is called, and a second approval of an already-executed
 * proposal returns the stored result instead of writing again. Approvals and
 * cancellations of one proposal are serialized in-process, so a double-click
 * cannot race two executions; a proposal left `executing` by a crash is never
 * retried.
 */

/** A proposal is actionable for a day; after that approval refuses it. */
const PROPOSAL_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * A decided write with the records it touched, read back at approval and stored
 * with the outcome, so the card shows what changed on every read of the queue —
 * not only on the fresh approve response. A failure or a refused read-back
 * carries none.
 */
export type DecidedWrite = Omit<PendingWriteRecord, "records"> & {
  records?: Record<string, unknown>[];
};

/** A stored row as the card reads it, with its persisted read-back decoded. */
function withRecords(row: PendingWriteRecord): DecidedWrite {
  const { records, ...rest } = row;
  if (!records) return rest;
  try {
    const parsed: unknown = JSON.parse(records);
    if (Array.isArray(parsed))
      return {
        ...rest,
        records: parsed.filter(
          (item: unknown): item is Record<string, unknown> =>
            item !== null && typeof item === "object" && !Array.isArray(item),
        ),
      };
  } catch {
    // A corrupt read-back leaves the ids alone, like a read-back that failed.
  }
  return rest;
}

/** Re-resolves a caller's ERP access from the tenant's live settings. */
export type ErpAccessResolver = (
  scope: CallerScope,
  tenantId: string,
) => Promise<ErpAccess | undefined>;

export interface ErpApprovalDeps {
  store: ErpPendingWritePort;
  resolveAccess: ErpAccessResolver;
}

export interface ProposeWriteInput {
  scope: CallerScope;
  access: ErpAccess;
  connectionId: string;
  query: ErpWriteQuery;
  summary: string;
  /** Set when this proposal reverses an executed write; null for an original. */
  undoOf?: string | null;
  /** The conversation the turn proposed this in; null when none is bound. */
  conversationId?: string | null;
}

function summarize(summary: string, query: ErpWriteQuery): string {
  const text = summary.trim().slice(0, 500);
  return text || `${query.method} ${query.model}`;
}

/**
 * Read the records a write just touched, under the approver's own credential,
 * so the card can show what changed rather than only the ids. Best-effort: a
 * read the ACLs refuse or a transient error leaves the ids alone — it never
 * jeopardizes the write, which has already been stored as executed.
 */
async function readBackRecords(
  connection: ErpConnectionAccess,
  query: ErpWriteQuery,
  ids: number[],
): Promise<Record<string, unknown>[]> {
  if (ids.length === 0) return [];
  const fields = [...new Set(["id", "display_name", ...Object.keys(query.vals)])];
  try {
    const result = await connection.reader.read({
      method: "search_read",
      model: query.model,
      domain: [["id", "in", ids]],
      fields,
      limit: ids.length,
    });
    return result.records;
  } catch {
    return [];
  }
}

/**
 * Read the values a single-record edit is about to overwrite, so a later undo
 * can restore them. Best-effort: a read the ACLs refuse leaves no before-image,
 * which simply means the edit cannot be undone — it never blocks the write.
 */
async function captureBeforeImage(
  connection: ErpConnectionAccess,
  query: ErpWriteQuery,
): Promise<Record<string, ErpWriteValue> | null> {
  if (query.method !== "write" || query.ids.length !== 1) return null;
  const id = query.ids[0];
  if (id === undefined) return null;
  const fields = Object.keys(query.vals);
  try {
    const description = await connection.reader.describe(query.model);
    const types: Record<string, string> = {};
    for (const [name, field] of Object.entries(description)) types[name] = field.type;
    const result = await connection.reader.read({
      method: "search_read",
      model: query.model,
      domain: [["id", "=", id]],
      fields,
      limit: 1,
    });
    const record = result.records[0];
    return record ? beforeImage(types, record, fields) : null;
  } catch {
    return null;
  }
}

export class ErpApprovalService {
  /** One in-flight decision per proposal: approvals and cancels queue behind it. */
  private readonly locks = new Map<string, Promise<unknown>>();

  constructor(private readonly deps: ErpApprovalDeps) {}

  async propose(input: ProposeWriteInput): Promise<PendingWriteRecord> {
    const { scope, access, connectionId, summary } = input;
    const tenantId = this.assertActor(scope);
    const connection = access.connections.find((candidate) => candidate.id === connectionId);
    if (!connection?.writer) throw forbidden("ERP writes are not enabled for this connection");
    const query = parseErpWriteQuery(input.query);
    if (!query || !connection.models.includes(query.model))
      throw invalidInput("The ERP write is not permitted");

    const now = new Date();
    const record: PendingWriteRecord = {
      id: crypto.randomUUID(),
      tenant_id: tenantId,
      user_id: scope.userId,
      connection_id: connection.id,
      model: query.model,
      method: query.method,
      payload: JSON.stringify(query),
      summary: summarize(summary, query),
      status: "pending",
      result: null,
      before: null,
      records: null,
      undo_of: input.undoOf ?? null,
      conversation_id: input.conversationId ?? null,
      created_at: now.toISOString(),
      expires_at: new Date(now.getTime() + PROPOSAL_TTL_MS).toISOString(),
      decided_at: null,
    };
    await this.deps.store.create(record);
    return record;
  }

  async approve(scope: CallerScope, id: string): Promise<DecidedWrite> {
    const tenantId = this.assertActor(scope);
    return this.serialize<DecidedWrite>(id, async () => {
      const row = await this.owned(id, scope, tenantId);
      // A replayed approval returns what the first one did; it never writes twice.
      if (row.status === "executed") return withRecords(row);
      if (row.status !== "pending") throw conflict(`This write is already ${row.status}`);
      if (Date.parse(row.expires_at) <= Date.now()) {
        await this.deps.store.setStatus(id, "discarded");
        throw conflict("This write proposal expired");
      }

      const access = await this.deps.resolveAccess(scope, tenantId);
      const connection = access?.connections.find(
        (candidate) => candidate.id === row.connection_id,
      );
      if (!connection?.writer)
        throw forbidden("ERP writes are no longer enabled for this connection");
      const query = this.payload(row);
      if (!connection.models.includes(query.model)) throw forbidden("ERP model access denied");

      // Claim before executing: a crash here leaves `executing`, never `pending`.
      await this.deps.store.setStatus(id, "executing");
      const decidedAt = new Date().toISOString();
      try {
        // Capture the before-image while the record still holds its old values.
        const before = await captureBeforeImage(connection, query);
        const beforeEncoded = before ? JSON.stringify(before) : null;
        const result = await connection.writer.write(query);
        const encoded = JSON.stringify(result);
        // Read back before storing the outcome, so the records the card shows
        // are persisted with it and survive every later read of the queue.
        const records = await readBackRecords(connection, query, result.ids);
        const recordsEncoded = records.length > 0 ? JSON.stringify(records) : null;
        await this.deps.store.setStatus(id, "executed", encoded, beforeEncoded, recordsEncoded);
        return {
          ...row,
          status: "executed",
          result: encoded,
          before: beforeEncoded,
          decided_at: decidedAt,
          records,
        };
      } catch (error) {
        // Store the language-neutral code, never the adapter's English: the
        // card translates it in the reader's language. Anything that is not a
        // safe ERP error collapses to the generic failure code.
        const code = error instanceof SafeErpError ? error.code : "request_failed";
        await this.deps.store.setStatus(id, "failed", code);
        return withRecords({ ...row, status: "failed", result: code, decided_at: decidedAt });
      }
    });
  }

  async cancel(scope: CallerScope, id: string): Promise<DecidedWrite> {
    const tenantId = this.assertActor(scope);
    return this.serialize<DecidedWrite>(id, async () => {
      const row = await this.owned(id, scope, tenantId);
      if (row.status === "discarded") return withRecords(row);
      if (row.status !== "pending") throw conflict(`This write is already ${row.status}`);
      await this.deps.store.setStatus(id, "discarded");
      return withRecords({ ...row, status: "discarded", decided_at: new Date().toISOString() });
    });
  }

  /**
   * Stage the reverse of an executed write as a fresh proposal, for the same
   * human approval any write needs. An edit restores its before-image; a create
   * archives the records it produced. The reverse is itself a write, so it never
   * runs here — it is proposed, and the caller approves it through the card.
   */
  async undo(scope: CallerScope, id: string, messages: Messages): Promise<DecidedWrite> {
    const tenantId = this.assertActor(scope);
    return this.serialize<DecidedWrite>(id, async () => {
      const row = await this.owned(id, scope, tenantId);
      if (row.status !== "executed") throw conflict("Only an executed write can be undone");
      if (row.undo_of) throw conflict("An undo cannot itself be undone");
      const pending = await this.deps.store.listPending(tenantId, scope.userId);
      if (pending.some((proposal) => proposal.undo_of === row.id))
        throw conflict("An undo is already awaiting approval");

      const access = await this.deps.resolveAccess(scope, tenantId);
      if (!access) throw forbidden("ERP access is no longer available");
      const connection = access.connections.find((candidate) => candidate.id === row.connection_id);
      if (!connection?.writer)
        throw forbidden("ERP writes are no longer enabled for this connection");
      const query = this.payload(row);
      if (!connection.models.includes(query.model)) throw forbidden("ERP model access denied");

      const evidence = await this.undoEvidence(connection, row, query);
      const plan = compensatingWrite(query, evidence);
      if (plan.kind === "unavailable")
        throw conflict(`This write cannot be undone: ${plan.reason}`);
      return withRecords(
        await this.propose({
          scope,
          access,
          connectionId: connection.id,
          query: plan.query,
          summary: erpUndoSummary(row.summary, messages),
          undoOf: row.id,
          conversationId: row.conversation_id,
        }),
      );
    });
  }

  async list(scope: CallerScope, conversationId?: string): Promise<DecidedWrite[]> {
    const tenantId = this.assertActor(scope);
    const rows = await this.deps.store.listPending(tenantId, scope.userId, conversationId);
    return rows.map(withRecords);
  }

  async listDecided(
    scope: CallerScope,
    limit: number,
    conversationId?: string,
  ): Promise<DecidedWrite[]> {
    const tenantId = this.assertActor(scope);
    const rows = await this.deps.store.listDecided(tenantId, scope.userId, limit, conversationId);
    return rows.map(withRecords);
  }

  /** The caller must be an approved account with a resolved tenant. */
  private assertActor(scope: CallerScope): string {
    if (!scope.authenticated || scope.guest || !scope.tenantId)
      throw forbidden("An approved account is required to decide ERP writes");
    return scope.tenantId;
  }

  /** A proposal is the proposer's own, in their tenant — never another user's. */
  private async owned(
    id: string,
    scope: CallerScope,
    tenantId: string,
  ): Promise<PendingWriteRecord> {
    const row = await this.deps.store.find(id);
    if (!row || row.tenant_id !== tenantId || row.user_id !== scope.userId)
      throw notFound("Pending write not found");
    return row;
  }

  /** The stored query, re-validated against the row it was staged with. */
  private payload(row: PendingWriteRecord): ErpWriteQuery {
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.payload);
    } catch {
      throw invalidInput("Stored write is invalid");
    }
    const query = parseErpWriteQuery(parsed);
    if (!query || query.model !== row.model || query.method !== row.method)
      throw invalidInput("Stored write is invalid");
    return query;
  }

  /** What the reverse needs: an edit's stored before-image, or a create's ids + active field. */
  private async undoEvidence(
    connection: ErpConnectionAccess,
    row: PendingWriteRecord,
    query: ErpWriteQuery,
  ): Promise<UndoEvidence> {
    if (query.method === "write") {
      const before = row.before ? (JSON.parse(row.before) as Record<string, ErpWriteValue>) : null;
      return { createdIds: [], before, hasActiveField: false };
    }
    const hasActiveField = await connection.reader
      .describe(query.model)
      .then((description) => description.active?.type === "boolean")
      .catch(() => false);
    return { createdIds: this.executedIds(row), before: null, hasActiveField };
  }

  /** The ids an executed create produced, read from its stored {ids} result. */
  private executedIds(row: PendingWriteRecord): number[] {
    if (!row.result) return [];
    try {
      const parsed: unknown = JSON.parse(row.result);
      if (parsed && typeof parsed === "object" && "ids" in parsed && Array.isArray(parsed.ids))
        return parsed.ids.filter((id): id is number => typeof id === "number");
    } catch {
      return [];
    }
    return [];
  }

  /** Run one decision at a time per proposal, then release the slot. */
  private serialize<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(id) ?? Promise.resolve();
    const run = previous.then(fn, fn);
    const tail = run.then(
      () => {},
      () => {},
    );
    this.locks.set(id, tail);
    void tail.then(() => {
      if (this.locks.get(id) === tail) this.locks.delete(id);
    });
    return run;
  }
}

/**
 * The slice a chat turn depends on: staging a write, nothing more.
 *
 * A turn proposes; it never decides. Approval, cancellation and listing belong
 * to the REST routes, which bind the full service — so the turn's port is narrowed
 * to `propose` and a turn cannot reach a decision it has no business making.
 */
export type ErpProposePort = Pick<ErpApprovalService, "propose">;

/**
 * The slice the REST routes depend on: deciding proposals, never staging them.
 *
 * One instance is shared across requests so its per-proposal lock serializes a
 * double-click; the routes take the port, not the class, so a test can hand in a
 * double without impersonating the proposer it never calls.
 */
export type ErpDecisionPort = Pick<
  ErpApprovalService,
  "approve" | "cancel" | "undo" | "list" | "listDecided"
>;

/** The facade slice the approval service needs: staged writes and tenant config. */
export type ErpApprovalServicePort = Pick<
  WeaviateService,
  | "getTenantConfigs"
  | "getTenantConfigFor"
  | "createPendingWrite"
  | "findPendingWrite"
  | "listPendingWrites"
  | "listDecidedWrites"
  | "setPendingWriteStatus"
>;

/**
 * Bind the approval service to the Weaviate facade.
 *
 * Approval re-resolves access from the tenant's live default config, so a
 * connection the owner disabled after a proposal was made can no longer run.
 * Both the chat turn (to propose) and the REST routes (to decide) build it here.
 */
export function createErpApprovalService(service: ErpApprovalServicePort): ErpApprovalService {
  const store: ErpPendingWritePort = {
    create: (record) => service.createPendingWrite(record),
    find: (id) => service.findPendingWrite(id),
    listPending: (tenantId, userId, conversationId) =>
      service.listPendingWrites(tenantId, userId, conversationId),
    listDecided: (tenantId, userId, limit, conversationId) =>
      service.listDecidedWrites(tenantId, userId, limit, conversationId),
    setStatus: (id, status, result, before, records) =>
      service.setPendingWriteStatus(id, status, result, before, records),
  };
  const resolveAccess: ErpAccessResolver = async (scope, tenantId) => {
    const configs = await service.getTenantConfigs(tenantId);
    const metadata = configs.find((row) => row.is_default) ?? configs[0];
    if (!metadata?.uuid) return undefined;
    const loaded = await service.getTenantConfigFor(tenantId, metadata.uuid);
    return resolveErpAccess(loaded?.backend.settings.ERP, scope, tenantId);
  };
  return new ErpApprovalService({ store, resolveAccess });
}

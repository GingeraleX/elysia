import { Filters } from "weaviate-client";
import type { WeaviateClient as V3Client, WeaviateField } from "weaviate-client";
import { asIsoString, asString } from "./graphql-result";
import type { GraphQLRow } from "./graphql-result";

/**
 * ERP writes awaiting a human decision.
 *
 * The model proposes a business write; it is staged here, never executed, until
 * an approved caller confirms it through the approval service. This is the
 * UploadSession lifecycle (stage → confirm / discard) with a real state machine
 * behind it: `pending → executing → executed | failed`, or `pending → discarded`.
 * The claim to `executing` is what makes a write run at most once.
 *
 * `expires_at` is enforced when the write is approved, not merely stored, so a
 * proposal left sitting past its window can never reach the ERP.
 */

/** Where a proposal is in its lifecycle. */
export type PendingWriteStatus = "pending" | "executing" | "executed" | "failed" | "discarded";

const STATUSES: readonly PendingWriteStatus[] = [
  "pending",
  "executing",
  "executed",
  "failed",
  "discarded",
];

function isStatus(value: unknown): value is PendingWriteStatus {
  return typeof value === "string" && (STATUSES as readonly string[]).includes(value);
}

/** The statuses a proposal reaches once a human has decided it. */
const DECIDED_STATUSES: readonly PendingWriteStatus[] = ["executed", "failed", "discarded"];

/** One staged write, as the approval service reads and writes it. */
export interface PendingWriteRecord {
  id: string;
  tenant_id: string;
  user_id: string;
  connection_id: string;
  model: string;
  method: "create" | "write";
  /** The validated ErpWriteBatch, as JSON text. Re-parsed before it is executed. */
  payload: string;
  summary: string;
  status: PendingWriteStatus;
  /** JSON {ids} on success, or a safe message on failure; null until decided. */
  result: string | null;
  /** JSON before-image of an edit, captured at approval; null otherwise. */
  before: string | null;
  /** JSON read-back of the touched records, captured at approval; null otherwise. */
  records: string | null;
  /** The executed proposal this one reverses; null for an original write. */
  undo_of: string | null;
  /** The conversation this write was proposed in; null for a legacy row. */
  conversation_id: string | null;
  /** The turn (query) this write was proposed in; null for a legacy row. */
  query_id: string | null;
  created_at: string;
  expires_at: string;
  decided_at: string | null;
}

/** What the approval service needs from the staged-write store. */
export interface ErpPendingWritePort {
  create(record: PendingWriteRecord): Promise<void>;
  find(id: string): Promise<PendingWriteRecord | null>;
  /** The proposer's still-actionable proposals, newest first. */
  listPending(
    tenantId: string,
    userId: string,
    conversationId?: string,
    queryId?: string,
  ): Promise<PendingWriteRecord[]>;
  /** The proposer's decided proposals, newest decision first, up to `limit`. */
  listDecided(
    tenantId: string,
    userId: string,
    limit: number,
    conversationId?: string,
    queryId?: string,
  ): Promise<PendingWriteRecord[]>;
  setStatus(
    id: string,
    status: PendingWriteStatus,
    result?: string | null,
    before?: string | null,
    records?: string | null,
  ): Promise<void>;
}

export interface ErpPendingWriteStorePort {
  v3(): Promise<V3Client>;
  retry<T>(fn: () => Promise<T>): Promise<T>;
}

/** Fields are read through coercions; see graphql-result. */
type Row = Record<string, WeaviateField>;

const PROPERTIES = [
  "uuid",
  "tenant_id",
  "user_id",
  "connection_id",
  "model",
  "method",
  "payload",
  "summary",
  "status",
  "result",
  "before",
  "records",
  "undo_of",
  "conversation_id",
  "query_id",
  "created_at",
  "expires_at",
  "decided_at",
] as const;

/** A row read back from Weaviate, or null when an essential field is missing. */
function toRecord(row: GraphQLRow): PendingWriteRecord | null {
  const id = asString(row, "uuid");
  const tenant_id = asString(row, "tenant_id");
  const user_id = asString(row, "user_id");
  const connection_id = asString(row, "connection_id");
  const model = asString(row, "model");
  const method = asString(row, "method");
  const payload = asString(row, "payload");
  const status = asString(row, "status");
  const created_at = asIsoString(row, "created_at");
  const expires_at = asIsoString(row, "expires_at");
  if (
    !id ||
    !tenant_id ||
    !user_id ||
    !connection_id ||
    !model ||
    !payload ||
    !created_at ||
    !expires_at ||
    (method !== "create" && method !== "write") ||
    !isStatus(status)
  )
    return null;
  return {
    id,
    tenant_id,
    user_id,
    connection_id,
    model,
    method,
    payload,
    summary: asString(row, "summary") ?? "",
    status,
    // Absent text is stored as ""; read it back as null, not an empty string.
    result: asString(row, "result") || null,
    before: asString(row, "before") || null,
    records: asString(row, "records") || null,
    undo_of: asString(row, "undo_of") || null,
    conversation_id: asString(row, "conversation_id") || null,
    query_id: asString(row, "query_id") || null,
    created_at,
    expires_at,
    decided_at: asIsoString(row, "decided_at") || null,
  };
}

export class ErpPendingWriteStore implements ErpPendingWritePort {
  constructor(private readonly port: ErpPendingWriteStorePort) {}

  private async collection() {
    return (await this.port.v3()).collections.get<Row>("ErpPendingWrite");
  }

  async create(record: PendingWriteRecord): Promise<void> {
    const collection = await this.collection();
    // The proposal id is the object id too, so a claim updates it directly.
    await collection.data.insert({
      id: record.id,
      properties: {
        uuid: record.id,
        tenant_id: record.tenant_id,
        user_id: record.user_id,
        connection_id: record.connection_id,
        model: record.model,
        method: record.method,
        payload: record.payload,
        summary: record.summary,
        status: record.status,
        result: record.result ?? "",
        before: record.before ?? "",
        records: record.records ?? "",
        undo_of: record.undo_of ?? "",
        conversation_id: record.conversation_id ?? "",
        query_id: record.query_id ?? "",
        created_at: record.created_at,
        expires_at: record.expires_at,
        // A date property rejects ""; an undecided proposal leaves it absent.
        ...(record.decided_at ? { decided_at: record.decided_at } : {}),
      },
    });
  }

  async find(id: string): Promise<PendingWriteRecord | null> {
    return this.port.retry(async () => {
      const collection = await this.collection();
      const { objects } = await collection.query.fetchObjects({
        filters: collection.filter.byProperty("uuid").equal(id),
        limit: 1,
        returnProperties: [...PROPERTIES],
      });
      const found = objects[0];
      return found ? toRecord(found.properties) : null;
    });
  }

  async listPending(
    tenantId: string,
    userId: string,
    conversationId?: string,
    queryId?: string,
  ): Promise<PendingWriteRecord[]> {
    return this.port.retry(async () => {
      const collection = await this.collection();
      const { objects } = await collection.query.fetchObjects({
        filters: Filters.and(
          collection.filter.byProperty("tenant_id").equal(tenantId),
          collection.filter.byProperty("user_id").equal(userId),
          collection.filter.byProperty("status").equal("pending"),
          ...(conversationId
            ? [collection.filter.byProperty("conversation_id").equal(conversationId)]
            : []),
          ...(queryId ? [collection.filter.byProperty("query_id").equal(queryId)] : []),
        ),
        limit: 100,
        returnProperties: [...PROPERTIES],
      });
      const records = objects
        .map((object) => toRecord(object.properties))
        .filter((record): record is PendingWriteRecord => record !== null);
      records.sort((a, b) => b.created_at.localeCompare(a.created_at));
      return records;
    });
  }

  async listDecided(
    tenantId: string,
    userId: string,
    limit: number,
    conversationId?: string,
    queryId?: string,
  ): Promise<PendingWriteRecord[]> {
    return this.port.retry(async () => {
      const collection = await this.collection();
      const { objects } = await collection.query.fetchObjects({
        filters: Filters.and(
          collection.filter.byProperty("tenant_id").equal(tenantId),
          collection.filter.byProperty("user_id").equal(userId),
          ...(conversationId
            ? [collection.filter.byProperty("conversation_id").equal(conversationId)]
            : []),
          ...(queryId ? [collection.filter.byProperty("query_id").equal(queryId)] : []),
        ),
        limit: 100,
        returnProperties: [...PROPERTIES],
      });
      const records = objects
        .map((object) => toRecord(object.properties))
        .filter(
          (record): record is PendingWriteRecord =>
            record !== null &&
            (DECIDED_STATUSES as readonly string[]).includes(record.status) &&
            record.decided_at !== null,
        );
      records.sort((a, b) => (b.decided_at ?? "").localeCompare(a.decided_at ?? ""));
      return records.slice(0, limit);
    });
  }

  async setStatus(
    id: string,
    status: PendingWriteStatus,
    result?: string | null,
    before?: string | null,
    records?: string | null,
  ): Promise<void> {
    const collection = await this.collection();
    await collection.data.update({
      id,
      properties: {
        status,
        decided_at: new Date().toISOString(),
        ...(result !== undefined ? { result: result ?? "" } : {}),
        ...(before !== undefined ? { before: before ?? "" } : {}),
        ...(records !== undefined ? { records: records ?? "" } : {}),
      },
    });
  }
}

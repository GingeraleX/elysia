/**
 * Raw turn audit — ephemeral, opt-in, never persisted.
 *
 * Semantic reasoning (the localized trace lines the reasoning view reads) is
 * available to everyone. This module covers the other thing: the verbatim wire
 * traffic of every model call a turn made — the request body that went out and
 * the response that came back. That is disabled per tenant unless the tenant's
 * settings turn it on (`RAW_AUDIT_ENABLED`), is only served to authenticated
 * approved members of that same tenant, and lives in a bounded in-memory buffer
 * with a TTL — it is never written to the conversation, the transcript, or
 * Weaviate.
 *
 * A turn is buffered as the ordered list of its calls, not as one prompt and
 * one answer: a turn routes before it retrieves and answers before it is
 * titled, and the operator asking "what did this turn actually send?" needs
 * all of it.
 *
 * Two rules the callers must not re-implement:
 *   1. `authorizeRawAudit` is the only place that decides who may read it.
 *      A guest, an unapproved account, a caller-supplied socket `user_id` and a
 *      cross-tenant request all fail there, before any data is touched.
 *   2. `redactSecrets` runs when a record is stored, so a credential cannot sit
 *      in the buffer even if this process is later read by something else.
 */

import { RAW_AUDIT_TTL_BOUNDS, RAW_AUDIT_TTL_DEFAULT_MINUTES } from "@enviria/contracts";
import type { RawCall } from "../../domain/trace";

/** How long a turn stays auditable when the tenant configured no retention. */
export const RAW_AUDIT_TTL_MS = RAW_AUDIT_TTL_DEFAULT_MINUTES * 60 * 1000;

/**
 * Resolve a tenant's configured retention to milliseconds.
 *
 * The settings blob is untyped JSON, so the stored value is a boundary: only a
 * finite number inside the contract's bounds is honoured, and anything else
 * falls back to the default rather than expiring every turn instantly or
 * buffering it forever.
 */
export function resolveRawAuditTtlMs(minutes: unknown): number {
  if (
    typeof minutes === "number" &&
    Number.isFinite(minutes) &&
    minutes >= RAW_AUDIT_TTL_BOUNDS.minimum &&
    minutes <= RAW_AUDIT_TTL_BOUNDS.maximum
  ) {
    return minutes * 60 * 1000;
  }
  return RAW_AUDIT_TTL_MS;
}

/** Hard cap on buffered turns, independent of the TTL. */
export const RAW_AUDIT_MAX_ENTRIES = 200;

/** Which turn a buffered call belongs to. */
export interface RawAuditScope {
  tenantId: string;
  userId: string;
  conversationId: string;
  queryId: string;
}

/** One buffered turn: the calls it made, in the order they were made. */
export interface RawAuditRecord {
  scope: RawAuditScope;
  calls: RawCall[];
  createdAt: number;
  /** The retention this turn was recorded with; a later settings change never rewrites it. */
  ttlMs: number;
}

/** The viewer, as read from PostgreSQL — never from the request. */
export interface RawAuditViewer {
  userId: string | null;
  role: string | null;
  status: string | null;
  tenantId: string | null;
}

export type RawAuditDenialReason =
  "unauthenticated" | "not_approved" | "no_tenant" | "tenant_mismatch" | "disabled";

export type RawAuditDecision =
  { allowed: true; tenantId: string } | { allowed: false; reason: RawAuditDenialReason };

/**
 * Decide whether this viewer may read raw audit for a tenant.
 *
 * `capabilityEnabled` is resolved by the caller for the *effective* tenant, so
 * an OWNER reaching into another tenant still needs that tenant's flag on.
 */
export function authorizeRawAudit(input: {
  viewer: RawAuditViewer | null;
  /** Explicit tenant the caller asked for; OWNER-only cross-tenant access. */
  requestedTenantId?: string | null;
  capabilityEnabled: boolean;
}): RawAuditDecision {
  const { viewer, requestedTenantId, capabilityEnabled } = input;

  if (!viewer?.userId) return { allowed: false, reason: "unauthenticated" };
  if (String(viewer.status || "").toUpperCase() !== "APPROVED") {
    return { allowed: false, reason: "not_approved" };
  }

  const isOwner = String(viewer.role || "").toUpperCase() === "OWNER";
  const target = (requestedTenantId || "").trim();

  if (isOwner) {
    // An OWNER must name the tenant they are reaching into, or fall back to
    // their own — never "any tenant" implicitly.
    const tenantId = target || viewer.tenantId || "";
    if (!tenantId) return { allowed: false, reason: "no_tenant" };
    if (!capabilityEnabled) return { allowed: false, reason: "disabled" };
    return { allowed: true, tenantId };
  }

  // Everyone else is pinned to their own tenant, whether or not they asked.
  if (!viewer.tenantId) return { allowed: false, reason: "no_tenant" };
  if (target && target !== viewer.tenantId) {
    return { allowed: false, reason: "tenant_mismatch" };
  }
  if (!capabilityEnabled) return { allowed: false, reason: "disabled" };
  return { allowed: true, tenantId: viewer.tenantId };
}

/**
 * Strip credentials from free text before it is buffered.
 *
 * Deliberately pattern-based and conservative: a false positive costs a few
 * characters of an audit line, a false negative puts a live key in memory.
 */
export function redactSecrets(text: string): string {
  if (!text) return "";
  return (
    text
      // OpenAI/Anthropic-style prefixed keys, and Google/Anthropic long tokens.
      .replace(/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{8,}/g, "[redacted-key]")
      .replace(/\bsk-ant-[A-Za-z0-9_-]{8,}/g, "[redacted-key]")
      .replace(/\bAIza[0-9A-Za-z_-]{20,}/g, "[redacted-key]")
      // AWS access key ids.
      .replace(/\bAKIA[0-9A-Z]{16}\b/g, "[redacted-key]")
      // Bearer tokens in any header the prompt may quote.
      .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [redacted]")
      // `api_key: "…"`, `apiKey=…`, `password: "…"`, `secret=…`
      .replace(
        /\b(api[_-]?key|apikey|password|passwd|secret|token)(["']?\s*[:=]\s*["']?)[^\s"',}]{4,}/gi,
        "$1$2[redacted]",
      )
      // Credentials embedded in a URL.
      .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s:@/]+:[^\s@/]+@/gi, "$1[redacted]@")
  );
}

/**
 * Redact a value of any shape.
 *
 * A call's request and response are JSON documents, not prose, so the text
 * patterns have to be applied to every string they contain — including the
 * keys, which may themselves be a secret.
 */
export function redactValue(value: unknown): unknown {
  if (typeof value === "string") return redactSecrets(value);
  if (Array.isArray(value)) return value.map(redactValue);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[redactSecrets(key)] = redactValue(item);
    }
    return out;
  }
  return value;
}

const buffer = new Map<string, RawAuditRecord>();

const keyOf = (tenantId: string, queryId: string) => `${tenantId}::${queryId}`;

/** Drop every expired entry. Cheap enough to run on each access. */
function sweep(now: number): void {
  for (const [key, record] of buffer) {
    if (now - record.createdAt > record.ttlMs) buffer.delete(key);
  }
}

/**
 * Buffer one model call of a turn. Never throws into the caller: an audit that
 * cannot be recorded must not break the answer that produced it.
 *
 * A call is keyed by its id, so the second record of a streaming call — the one
 * that carries the answer — replaces the first rather than joining it.
 */
export function recordRawCall(
  scope: RawAuditScope,
  call: RawCall,
  ttlMs: number = RAW_AUDIT_TTL_MS,
): void {
  try {
    if (!scope.tenantId || !scope.queryId) return;
    const now = Date.now();
    sweep(now);

    // Map preserves insertion order, so the first key is the oldest.
    while (
      buffer.size >= RAW_AUDIT_MAX_ENTRIES &&
      !buffer.has(keyOf(scope.tenantId, scope.queryId))
    ) {
      const oldest = buffer.keys().next();
      if (oldest.done) break;
      buffer.delete(oldest.value);
    }

    const key = keyOf(scope.tenantId, scope.queryId);
    const existing = buffer.get(key);
    const calls = existing ? [...existing.calls] : [];
    const index = calls.findIndex((entry) => entry.id === call.id);
    const redacted = redactCall(call);
    if (index >= 0) calls[index] = redacted;
    else calls.push(redacted);

    buffer.set(key, {
      scope: { ...scope },
      calls,
      createdAt: existing?.createdAt ?? now,
      // The turn keeps the retention it started with: a settings change mid-turn
      // must not extend or shorten what the reader was already promised.
      ttlMs: existing?.ttlMs ?? ttlMs,
    });
  } catch {
    // Recording is best-effort by design.
  }
}

/** The stored form of a call: every string in it has been redacted. */
function redactCall(call: RawCall): RawCall {
  return {
    ...call,
    url: redactSecrets(call.url),
    request: redactValue(call.request),
    ...(call.response !== undefined ? { response: redactValue(call.response) } : {}),
    ...(call.error !== undefined ? { error: redactSecrets(call.error) } : {}),
  };
}

/**
 * Read the calls of a buffered turn. Tenant-scoped: a caller authorized for
 * tenant A cannot reach tenant B's record even with the right query id, and an
 * expired record reads the same as one that never existed.
 */
export function getRawAuditRecord(
  tenantId: string,
  queryId: string,
  now: number = Date.now(),
): RawAuditRecord | null {
  if (!tenantId || !queryId) return null;
  const key = keyOf(tenantId, queryId);
  const record = buffer.get(key);
  if (!record) return null;
  if (now - record.createdAt > record.ttlMs) {
    buffer.delete(key);
    return null;
  }
  return record;
}

/**
 * Drop every buffered turn of a conversation.
 *
 * Deleting a conversation has to delete what the audit holds about it. The
 * buffer lives in this process, so it does not die with the Weaviate object the
 * way the transcript does: without this, a deleted conversation's prompt and
 * response stayed readable for the rest of the TTL. A conversation id is not a
 * secret, and the audit is exactly the data a deletion is supposed to remove.
 *
 * Returns how many turns were dropped, so a caller can log it.
 */
export function purgeRawAuditForConversation(conversationId: string): number {
  if (!conversationId) return 0;
  let removed = 0;
  for (const [key, record] of buffer) {
    if (record.scope.conversationId === conversationId) {
      buffer.delete(key);
      removed += 1;
    }
  }
  return removed;
}

/** Test and diagnostics surface. */
export function rawAuditStats(): { size: number } {
  return { size: buffer.size };
}

export function resetRawAuditBuffer(): void {
  buffer.clear();
}

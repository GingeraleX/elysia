/**
 * Raw turn audit — ephemeral, opt-in, never persisted.
 *
 * Semantic reasoning (the localized trace lines the reasoning view reads) is
 * available to everyone. This module covers the other thing: the raw prompt
 * that was sent to the model, the provider/model that answered it, and the raw
 * response text. That is disabled per tenant unless the tenant's settings turn
 * it on (`RAW_AUDIT_ENABLED`), is only served to authenticated approved members
 * of that same tenant, and lives in a bounded in-memory buffer with a TTL — it
 * is never written to the conversation, the transcript, or Weaviate.
 *
 * Two rules the callers must not re-implement:
 *   1. `authorizeRawAudit` is the only place that decides who may read it.
 *      A guest, an unapproved account, a caller-supplied socket `user_id` and a
 *      cross-tenant request all fail there, before any data is touched.
 *   2. `redactSecrets` runs when a record is stored, so a credential cannot sit
 *      in the buffer even if this process is later read by something else.
 */

/** How long a turn stays auditable. Old raw audits are gone, not archived. */
export const RAW_AUDIT_TTL_MS = 30 * 60 * 1000;

/** Hard cap on buffered turns, independent of the TTL. */
export const RAW_AUDIT_MAX_ENTRIES = 200;

/** One buffered turn. Everything here is ephemeral. */
export interface RawAuditRecord {
  tenantId: string;
  userId: string;
  conversationId: string;
  queryId: string;
  /** Which tool branch answered, for correlating with the graph edges. */
  tool: string;
  provider: string;
  model: string;
  /** The system prompt as sent, after secret redaction. */
  prompt: string;
  /** The raw answer text, after secret redaction. */
  response: string;
  contextRecords: number;
  contextChars: number;
  createdAt: number;
}

/** The viewer, as read from PostgreSQL — never from the request. */
export interface RawAuditViewer {
  userId: string | null;
  role: string | null;
  status: string | null;
  tenantId: string | null;
}

export type RawAuditDenialReason =
  | "unauthenticated"
  | "not_approved"
  | "no_tenant"
  | "tenant_mismatch"
  | "disabled";

export type RawAuditDecision =
  | { allowed: true; tenantId: string }
  | { allowed: false; reason: RawAuditDenialReason };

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
        "$1$2[redacted]"
      )
      // Credentials embedded in a URL.
      .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s:@/]+:[^\s@/]+@/gi, "$1[redacted]@")
  );
}

const buffer = new Map<string, RawAuditRecord>();

const keyOf = (tenantId: string, queryId: string) => `${tenantId}::${queryId}`;

/** Drop every expired entry. Cheap enough to run on each access. */
function sweep(now: number): void {
  for (const [key, record] of buffer) {
    if (now - record.createdAt > RAW_AUDIT_TTL_MS) buffer.delete(key);
  }
}

export type RawAuditInput = Omit<RawAuditRecord, "prompt" | "response" | "createdAt"> & {
  prompt: string;
  response: string;
  createdAt?: number;
};

/**
 * Buffer one turn for later audit. Never throws into the caller: an audit that
 * cannot be recorded must not break the answer that produced it.
 */
export function recordRawAudit(input: RawAuditInput): void {
  try {
    if (!input.tenantId || !input.queryId) return;
    const now = input.createdAt ?? Date.now();
    sweep(now);

    // Map preserves insertion order, so the first key is the oldest.
    while (buffer.size >= RAW_AUDIT_MAX_ENTRIES) {
      const oldest = buffer.keys().next();
      if (oldest.done) break;
      buffer.delete(oldest.value);
    }

    buffer.set(keyOf(input.tenantId, input.queryId), {
      ...input,
      prompt: redactSecrets(input.prompt),
      response: redactSecrets(input.response),
      createdAt: now,
    });
  } catch {
    // Recording is best-effort by design.
  }
}

/**
 * Read a buffered turn. Tenant-scoped: a caller authorized for tenant A cannot
 * reach tenant B's record even with the right query id, and an expired record
 * reads the same as one that never existed.
 */
export function getRawAudit(
  tenantId: string,
  queryId: string,
  now: number = Date.now()
): RawAuditRecord | null {
  if (!tenantId || !queryId) return null;
  const key = keyOf(tenantId, queryId);
  const record = buffer.get(key);
  if (!record) return null;
  if (now - record.createdAt > RAW_AUDIT_TTL_MS) {
    buffer.delete(key);
    return null;
  }
  return record;
}

/** Test and diagnostics surface. */
export function rawAuditStats(): { size: number } {
  return { size: buffer.size };
}

export function resetRawAuditBuffer(): void {
  buffer.clear();
}

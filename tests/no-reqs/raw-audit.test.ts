/**
 * rawAudit.test.ts — ephemeral raw-turn audit.
 *
 * Offline: the authorization decision, the redaction pass and the TTL/cap
 * buffer are pure functions over plain data, so the whole access matrix is
 * assertable without Postgres, Weaviate or a model.
 */

import { describe, it, expect, beforeEach, setSystemTime } from "bun:test";
import { RAW_AUDIT_TTL_BOUNDS, RAW_AUDIT_TTL_DEFAULT_MINUTES } from "@enviria/contracts";
import {
  authorizeRawAudit,
  redactSecrets,
  redactValue,
  recordRawCall,
  getRawAuditRecord,
  purgeRawAuditForConversation,
  rawAuditStats,
  resetRawAuditBuffer,
  resolveRawAuditTtlMs,
  RAW_AUDIT_MAX_ENTRIES,
  RAW_AUDIT_TTL_MS,
  type RawAuditScope,
  type RawAuditViewer,
} from "../../src/application/chat/raw-audit";
import type { RawCall } from "../../src/domain/trace";

const approved = (over: Partial<RawAuditViewer> = {}): RawAuditViewer => ({
  userId: "u-1",
  role: "USER",
  status: "APPROVED",
  tenantId: "tenant-a",
  ...over,
});

const scope = (over: Partial<RawAuditScope> = {}): RawAuditScope => ({
  tenantId: "tenant-a",
  userId: "u-1",
  conversationId: "conv-1",
  queryId: "q-1",
  ...over,
});

const call = (over: Partial<RawCall> = {}): RawCall => ({
  id: "answer-1",
  kind: "answer",
  model: "test-model",
  provider: "local",
  url: "http://localhost:8081/v1/chat/completions",
  request: { model: "test-model", messages: [{ role: "user", content: "hi" }] },
  response: { text: "the answer" },
  started_at: 1_000,
  duration_ms: 12,
  ...over,
});

describe("authorizeRawAudit — the access matrix", () => {
  it("refuses an unauthenticated viewer (guest, or a caller-supplied user_id)", () => {
    expect(authorizeRawAudit({ viewer: null, capabilityEnabled: true })).toEqual({
      allowed: false,
      reason: "unauthenticated",
    });
    expect(
      authorizeRawAudit({
        viewer: { userId: null, role: "OWNER", status: "APPROVED", tenantId: "t" },
        capabilityEnabled: true,
      }),
    ).toEqual({ allowed: false, reason: "unauthenticated" });
  });

  it("refuses an account that is not APPROVED, whatever its role", () => {
    for (const status of ["PENDING", "REJECTED", "", null]) {
      expect(
        authorizeRawAudit({
          viewer: approved({ role: "ADMIN", status }),
          capabilityEnabled: true,
        }),
      ).toEqual({ allowed: false, reason: "not_approved" });
    }
  });

  it("allows an approved member of the same tenant when the capability is on", () => {
    expect(authorizeRawAudit({ viewer: approved(), capabilityEnabled: true })).toEqual({
      allowed: true,
      tenantId: "tenant-a",
    });
  });

  it("allows a member to name their own tenant explicitly", () => {
    expect(
      authorizeRawAudit({
        viewer: approved(),
        requestedTenantId: "tenant-a",
        capabilityEnabled: true,
      }),
    ).toEqual({ allowed: true, tenantId: "tenant-a" });
  });

  it("refuses a member reaching into another tenant", () => {
    expect(
      authorizeRawAudit({
        viewer: approved({ role: "ADMIN" }),
        requestedTenantId: "tenant-b",
        capabilityEnabled: true,
      }),
    ).toEqual({ allowed: false, reason: "tenant_mismatch" });
  });

  it("refuses an approved member whose tenant is unset", () => {
    expect(
      authorizeRawAudit({
        viewer: approved({ tenantId: null }),
        capabilityEnabled: true,
      }),
    ).toEqual({ allowed: false, reason: "no_tenant" });
  });

  it("refuses everyone when the tenant has not enabled raw audit", () => {
    for (const role of ["USER", "ADMIN", "OWNER"]) {
      expect(
        authorizeRawAudit({
          viewer: approved({ role }),
          capabilityEnabled: false,
        }),
      ).toEqual({ allowed: false, reason: "disabled" });
    }
  });

  it("lets an OWNER target another tenant explicitly, but only with that tenant's flag on", () => {
    expect(
      authorizeRawAudit({
        viewer: approved({ role: "OWNER", tenantId: "tenant-owner" }),
        requestedTenantId: "tenant-b",
        capabilityEnabled: true,
      }),
    ).toEqual({ allowed: true, tenantId: "tenant-b" });

    expect(
      authorizeRawAudit({
        viewer: approved({ role: "OWNER", tenantId: "tenant-owner" }),
        requestedTenantId: "tenant-b",
        capabilityEnabled: false,
      }),
    ).toEqual({ allowed: false, reason: "disabled" });
  });

  it("makes an OWNER with no tenant at all name one explicitly", () => {
    expect(
      authorizeRawAudit({
        viewer: approved({ role: "OWNER", tenantId: null }),
        capabilityEnabled: true,
      }),
    ).toEqual({ allowed: false, reason: "no_tenant" });
  });
});

describe("redactSecrets", () => {
  it("strips provider API keys", () => {
    for (const key of [
      "sk-abcdefgh12345678",
      "sk-ant-api03-abcdefgh1234",
      "AIzaSyABCDEFGHIJKLMNOPQRSTUVWX12345",
      "AKIAIOSFODNN7EXAMPLE",
    ]) {
      const out = redactSecrets(`key=${key} done`);
      expect(out).not.toContain(key);
      expect(out).toContain("[redacted");
    }
  });

  it("strips bearer tokens and api_key assignments", () => {
    const out = redactSecrets(
      'Authorization: Bearer abcdef123456.xyz\napi_key: "supersecretvalue"\npassword=hunter2hunter2',
    );
    expect(out).not.toContain("abcdef123456");
    expect(out).not.toContain("supersecretvalue");
    expect(out).not.toContain("hunter2hunter2");
  });

  it("strips credentials embedded in a URL but keeps the host", () => {
    const out = redactSecrets("postgres://enviria:s3cr3tpass@db.internal:5432/enviria");
    expect(out).not.toContain("s3cr3tpass");
    expect(out).toContain("db.internal");
  });

  it("leaves ordinary prose untouched", () => {
    const text = "Retrieved 12 records about orders and shipped them to the model.";
    expect(redactSecrets(text)).toBe(text);
  });

  it("returns an empty string for empty input", () => {
    expect(redactSecrets("")).toBe("");
  });
});

describe("redactValue — the JSON a call carries", () => {
  it("redacts a secret nested in an object", () => {
    const redacted = redactValue({
      messages: [{ content: "use key sk-livesecret1234567" }],
    }) as { messages: { content: string }[] };
    expect(redacted.messages[0]?.content).not.toContain("sk-livesecret1234567");
  });

  it("redacts a secret nested in an array", () => {
    const redacted = redactValue(["sk-livesecret1234567"]) as string[];
    expect(redacted[0]).not.toContain("sk-livesecret1234567");
  });

  it("leaves numbers and booleans alone", () => {
    expect(redactValue({ max_tokens: 40, stream: true })).toEqual({ max_tokens: 40, stream: true });
  });
});

describe("resolveRawAuditTtlMs — the tenant's configured retention", () => {
  it("falls back to the default when nothing is configured", () => {
    expect(resolveRawAuditTtlMs(undefined)).toBe(RAW_AUDIT_TTL_MS);
    expect(RAW_AUDIT_TTL_MS).toBe(RAW_AUDIT_TTL_DEFAULT_MINUTES * 60 * 1000);
  });

  it("honours a value inside the contract's bounds", () => {
    expect(resolveRawAuditTtlMs(RAW_AUDIT_TTL_BOUNDS.minimum)).toBe(60 * 1000);
    expect(resolveRawAuditTtlMs(60)).toBe(60 * 60 * 1000);
    expect(resolveRawAuditTtlMs(RAW_AUDIT_TTL_BOUNDS.maximum)).toBe(24 * 60 * 60 * 1000);
  });

  it("refuses junk from the untyped settings blob instead of honouring it", () => {
    // A zero would expire every turn instantly; a negative or huge number would
    // do the opposite. The stored blob is JSON, so all of these can arrive.
    for (const value of [0, -5, NaN, Infinity, RAW_AUDIT_TTL_BOUNDS.maximum + 1, "30", null, {}]) {
      expect({ value, ms: resolveRawAuditTtlMs(value) }).toEqual({ value, ms: RAW_AUDIT_TTL_MS });
    }
  });
});

describe("raw audit buffer", () => {
  beforeEach(() => resetRawAuditBuffer());

  it("keeps the calls of a turn in the order they were made", () => {
    recordRawCall(scope(), call({ id: "route-1", kind: "route" }));
    recordRawCall(scope(), call({ id: "answer-1", kind: "answer" }));
    const stored = getRawAuditRecord("tenant-a", "q-1");
    expect(stored?.calls.map((entry) => entry.id)).toEqual(["route-1", "answer-1"]);
  });

  it("redacts a call at store time", () => {
    recordRawCall(
      scope(),
      call({
        request: { messages: [{ content: "use key sk-livesecret1234567" }] },
        response: { text: "done sk-livesecret1234567" },
      }),
    );
    const stored = getRawAuditRecord("tenant-a", "q-1");
    const request = stored?.calls[0]?.request as { messages: { content: string }[] };
    expect(request.messages[0]?.content).not.toContain("sk-livesecret1234567");
    const response = stored?.calls[0]?.response as { text: string };
    expect(response.text).not.toContain("sk-livesecret1234567");
  });

  it("replaces the first record of a call when the call completes", () => {
    recordRawCall(scope(), call({ response: undefined }));
    recordRawCall(scope(), call({ response: { text: "the answer" }, duration_ms: 900 }));
    const stored = getRawAuditRecord("tenant-a", "q-1");
    expect(stored?.calls).toHaveLength(1);
    expect(stored?.calls[0]?.duration_ms).toBe(900);
    expect(stored?.calls[0]?.response).toEqual({ text: "the answer" });
  });

  it("is tenant-scoped: another tenant reads nothing", () => {
    recordRawCall(scope(), call());
    expect(getRawAuditRecord("tenant-a", "q-1")).not.toBeNull();
    expect(getRawAuditRecord("tenant-b", "q-1")).toBeNull();
  });

  it("expires after the TTL", () => {
    const now = new Date(1_000_000);
    setSystemTime(now);
    try {
      recordRawCall(scope(), call());
      expect(getRawAuditRecord("tenant-a", "q-1")).not.toBeNull();
      setSystemTime(new Date(now.getTime() + RAW_AUDIT_TTL_MS + 1));
      expect(getRawAuditRecord("tenant-a", "q-1")).toBeNull();
    } finally {
      setSystemTime();
    }
  });

  it("expires a turn after the retention it was recorded with, not the default", () => {
    const now = new Date(1_000_000);
    setSystemTime(now);
    try {
      const twoMinutes = 2 * 60 * 1000;
      recordRawCall(scope(), call(), twoMinutes);
      setSystemTime(new Date(now.getTime() + twoMinutes - 1));
      expect(getRawAuditRecord("tenant-a", "q-1")).not.toBeNull();
      setSystemTime(new Date(now.getTime() + twoMinutes + 1));
      expect(getRawAuditRecord("tenant-a", "q-1")).toBeNull();
    } finally {
      setSystemTime();
    }
  });

  it("keeps the retention a turn started with when a later call carries another", () => {
    // A settings change mid-turn must not extend or shorten what the reader was
    // already promised: the streaming completion of a call re-records the turn.
    const now = new Date(1_000_000);
    setSystemTime(now);
    try {
      const twoMinutes = 2 * 60 * 1000;
      recordRawCall(scope(), call({ response: undefined }), twoMinutes);
      recordRawCall(scope(), call(), RAW_AUDIT_TTL_MS);
      const stored = getRawAuditRecord("tenant-a", "q-1");
      expect(stored?.ttlMs).toBe(twoMinutes);
      setSystemTime(new Date(now.getTime() + twoMinutes + 1));
      expect(getRawAuditRecord("tenant-a", "q-1")).toBeNull();
    } finally {
      setSystemTime();
    }
  });

  it("sweeps each record against its own retention", () => {
    const now = new Date(1_000_000);
    setSystemTime(now);
    try {
      recordRawCall(scope({ queryId: "q-short" }), call(), 60 * 1000);
      recordRawCall(scope({ queryId: "q-long" }), call(), 60 * 60 * 1000);
      setSystemTime(new Date(now.getTime() + 2 * 60 * 1000));
      // Recording a third turn runs the sweep: the short one is gone, the long
      // one survives even though both are older than the short retention.
      recordRawCall(scope({ queryId: "q-new" }), call());
      expect(getRawAuditRecord("tenant-a", "q-short")).toBeNull();
      expect(getRawAuditRecord("tenant-a", "q-long")).not.toBeNull();
      expect(getRawAuditRecord("tenant-a", "q-new")).not.toBeNull();
    } finally {
      setSystemTime();
    }
  });

  it("caps the buffer and evicts the oldest turn first", () => {
    for (let i = 0; i < RAW_AUDIT_MAX_ENTRIES + 5; i++) {
      recordRawCall(scope({ queryId: `q-${i}` }), call());
    }
    expect(rawAuditStats().size).toBe(RAW_AUDIT_MAX_ENTRIES);
    expect(getRawAuditRecord("tenant-a", "q-0")).toBeNull();
    expect(getRawAuditRecord("tenant-a", `q-${RAW_AUDIT_MAX_ENTRIES + 4}`)).not.toBeNull();
  });

  it("ignores an incomplete scope instead of throwing", () => {
    recordRawCall(scope({ tenantId: "" }), call());
    recordRawCall(scope({ queryId: "" }), call());
    expect(rawAuditStats().size).toBe(0);
  });

  it("drops every buffered turn of a deleted conversation", () => {
    // The buffer is in this process, so deleting the conversation in Weaviate
    // does not touch it: without an explicit purge, the deleted conversation's
    // prompt and answer stayed readable for the rest of the TTL.
    recordRawCall(scope({ queryId: "q-1", conversationId: "conv-1" }), call());
    recordRawCall(scope({ queryId: "q-2", conversationId: "conv-1" }), call());
    recordRawCall(scope({ queryId: "q-3", conversationId: "conv-2" }), call());

    expect(purgeRawAuditForConversation("conv-1")).toBe(2);
    expect(getRawAuditRecord("tenant-a", "q-1")).toBeNull();
    expect(getRawAuditRecord("tenant-a", "q-2")).toBeNull();
    // Another conversation is not collateral damage.
    expect(getRawAuditRecord("tenant-a", "q-3")).not.toBeNull();
  });

  it("purges nothing for an empty conversation id", () => {
    recordRawCall(scope(), call());
    expect(purgeRawAuditForConversation("")).toBe(0);
    expect(rawAuditStats().size).toBe(1);
  });
});

/**
 * rawAudit.test.ts — ephemeral raw-turn audit.
 *
 * Offline: the authorization decision, the redaction pass and the TTL/cap
 * buffer are pure functions over plain data, so the whole access matrix is
 * assertable without Postgres, Weaviate or a model.
 */

import { describe, it, expect, beforeEach } from "bun:test";
import {
  authorizeRawAudit,
  redactSecrets,
  recordRawAudit,
  getRawAudit,
  rawAuditStats,
  resetRawAuditBuffer,
  RAW_AUDIT_MAX_ENTRIES,
  RAW_AUDIT_TTL_MS,
  type RawAuditViewer,
  type RawAuditInput,
} from "../../src/application/chat/raw-audit";

const approved = (over: Partial<RawAuditViewer> = {}): RawAuditViewer => ({
  userId: "u-1",
  role: "USER",
  status: "APPROVED",
  tenantId: "tenant-a",
  ...over,
});

const record = (over: Partial<RawAuditInput> = {}): RawAuditInput => ({
  tenantId: "tenant-a",
  userId: "u-1",
  conversationId: "conv-1",
  queryId: "q-1",
  tool: "query",
  provider: "local",
  model: "test-model",
  prompt: "system prompt",
  response: "the answer",
  contextRecords: 3,
  contextChars: 120,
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

describe("raw audit buffer", () => {
  beforeEach(() => resetRawAuditBuffer());

  it("round-trips a turn and redacts it at store time", () => {
    recordRawAudit(
      record({ prompt: "use key sk-livesecret1234567", response: "done sk-livesecret1234567" }),
    );
    const stored = getRawAudit("tenant-a", "q-1");
    expect(stored).not.toBeNull();
    expect(stored?.prompt).not.toContain("sk-livesecret1234567");
    expect(stored?.response).not.toContain("sk-livesecret1234567");
    expect(stored?.tool).toBe("query");
    expect(stored?.contextRecords).toBe(3);
  });

  it("is tenant-scoped: another tenant reads nothing", () => {
    recordRawAudit(record());
    expect(getRawAudit("tenant-a", "q-1")).not.toBeNull();
    expect(getRawAudit("tenant-b", "q-1")).toBeNull();
  });

  it("expires after the TTL", () => {
    const now = 1_000_000;
    recordRawAudit(record({ createdAt: now }));
    expect(getRawAudit("tenant-a", "q-1", now + RAW_AUDIT_TTL_MS)).not.toBeNull();
    expect(getRawAudit("tenant-a", "q-1", now + RAW_AUDIT_TTL_MS + 1)).toBeNull();
  });

  it("caps the buffer and evicts the oldest turn first", () => {
    for (let i = 0; i < RAW_AUDIT_MAX_ENTRIES + 5; i++) {
      recordRawAudit(record({ queryId: `q-${i}` }));
    }
    expect(rawAuditStats().size).toBe(RAW_AUDIT_MAX_ENTRIES);
    expect(getRawAudit("tenant-a", "q-0")).toBeNull();
    expect(getRawAudit("tenant-a", `q-${RAW_AUDIT_MAX_ENTRIES + 4}`)).not.toBeNull();
  });

  it("ignores an incomplete record instead of throwing", () => {
    recordRawAudit(record({ tenantId: "" }));
    recordRawAudit(record({ queryId: "" }));
    expect(rawAuditStats().size).toBe(0);
  });
});

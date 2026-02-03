/**
 * presetAuth.test.ts — the role × tenant access matrix for presets.
 *
 * Every cell the routes can reach is asserted here: guest, unapproved, member,
 * same-tenant ADMIN, OWNER reaching across tenants, and the denials that must
 * be indistinguishable in shape (403 with a reason code) from a missing tenant.
 */

import { describe, it, expect } from "bun:test";
import {
  authorizePresetAction,
  filterForScope,
  type PresetAction,
  type PresetViewer,
} from "../../src/services/preset-auth";

const guest = (): PresetViewer => ({
  userId: null,
  role: null,
  status: null,
  tenantId: null,
});

const member = (over: Partial<PresetViewer> = {}): PresetViewer => ({
  userId: "user-1",
  role: "USER",
  status: "APPROVED",
  tenantId: "tenant-a",
  ...over,
});

const admin = (over: Partial<PresetViewer> = {}): PresetViewer => member({ role: "ADMIN", ...over });

const owner = (over: Partial<PresetViewer> = {}): PresetViewer =>
  member({ role: "OWNER", tenantId: "tenant-owner", ...over });

const WRITES: PresetAction[] = ["create", "update", "delete", "setDefault"];

const reason = (decision: ReturnType<typeof authorizePresetAction>) =>
  decision.allowed ? "allowed" : decision.reason;

describe("guests", () => {
  it("may list the default preset of the showcase tenant", () => {
    const decision = authorizePresetAction({
      viewer: guest(),
      action: "list",
      guestTenantId: "tenant-showcase",
    });
    expect(decision).toEqual({
      allowed: true,
      tenantId: "tenant-showcase",
      scope: "default-only",
    });
  });

  it("may select the default preset", () => {
    const decision = authorizePresetAction({
      viewer: guest(),
      action: "select",
      guestTenantId: "tenant-showcase",
      presetIsDefault: true,
    });
    expect(decision.allowed).toBe(true);
  });

  it("may not select an authored, non-default preset", () => {
    expect(
      reason(
        authorizePresetAction({
          viewer: guest(),
          action: "select",
          guestTenantId: "tenant-showcase",
          presetIsDefault: false,
        })
      )
    ).toBe("default_only");
  });

  it("may not write anything", () => {
    for (const action of WRITES) {
      expect(
        reason(
          authorizePresetAction({ viewer: guest(), action, guestTenantId: "tenant-showcase" })
        )
      ).toBe("unauthenticated");
    }
  });

  it("has no tenant when no showcase tenant exists", () => {
    expect(reason(authorizePresetAction({ viewer: guest(), action: "list" }))).toBe("no_tenant");
    expect(
      reason(
        authorizePresetAction({ viewer: guest(), action: "list", guestTenantId: "   " })
      )
    ).toBe("no_tenant");
  });

  it("is treated as a guest when the viewer is null", () => {
    expect(
      reason(
        authorizePresetAction({
          viewer: null,
          action: "list",
          guestTenantId: "tenant-showcase",
        })
      )
    ).toBe("allowed");
  });
});

describe("unapproved accounts", () => {
  it("may not read or write", () => {
    for (const status of ["PENDING", "REJECTED", "", "approved-ish"]) {
      for (const action of ["list", "select", ...WRITES] as PresetAction[]) {
        expect(
          reason(authorizePresetAction({ viewer: member({ status }), action }))
        ).toBe("not_approved");
      }
    }
  });

  it("is approved regardless of case and surrounding whitespace", () => {
    expect(
      reason(authorizePresetAction({ viewer: member({ status: " approved " }), action: "list" }))
    ).toBe("allowed");
  });
});

describe("approved members", () => {
  it("may list and select within their own tenant", () => {
    for (const action of ["list", "select"] as PresetAction[]) {
      const decision = authorizePresetAction({ viewer: member(), action });
      expect(decision).toEqual({ allowed: true, tenantId: "tenant-a", scope: "full" });
    }
  });

  it("may not write", () => {
    for (const action of WRITES) {
      expect(reason(authorizePresetAction({ viewer: member(), action }))).toBe("forbidden_role");
    }
  });

  it("may not act on another tenant's presets", () => {
    for (const action of ["list", "select", ...WRITES] as PresetAction[]) {
      expect(
        reason(
          authorizePresetAction({ viewer: member(), action, requestedTenantId: "tenant-b" })
        )
      ).toBe("tenant_mismatch");
    }
  });

  it("may name its own tenant explicitly", () => {
    expect(
      reason(
        authorizePresetAction({ viewer: member(), action: "list", requestedTenantId: "tenant-a" })
      )
    ).toBe("allowed");
  });

  it("is refused when it belongs to no tenant", () => {
    expect(
      reason(authorizePresetAction({ viewer: member({ tenantId: null }), action: "list" }))
    ).toBe("no_tenant");
  });
});

describe("same-tenant ADMIN", () => {
  it("may write within its own tenant", () => {
    for (const action of WRITES) {
      const decision = authorizePresetAction({ viewer: admin(), action });
      expect(decision).toEqual({ allowed: true, tenantId: "tenant-a", scope: "full" });
    }
  });

  it("may still only read its own tenant", () => {
    expect(
      reason(authorizePresetAction({ viewer: admin(), action: "list", requestedTenantId: "tenant-b" }))
    ).toBe("tenant_mismatch");
  });

  it("may not write into another tenant", () => {
    expect(
      reason(
        authorizePresetAction({
          viewer: admin(),
          action: "create",
          requestedTenantId: "tenant-b",
        })
      )
    ).toBe("tenant_mismatch");
  });

  it("is refused when it belongs to no tenant", () => {
    expect(
      reason(
        authorizePresetAction({ viewer: admin({ tenantId: "" }), action: "create" })
      )
    ).toBe("no_tenant");
  });
});

describe("OWNER", () => {
  it("may write any tenant it names", () => {
    for (const action of WRITES) {
      const decision = authorizePresetAction({
        viewer: owner(),
        action,
        requestedTenantId: "tenant-b",
      });
      expect(decision).toEqual({ allowed: true, tenantId: "tenant-b", scope: "full" });
    }
  });

  it("falls back to its own tenant when none is named", () => {
    const decision = authorizePresetAction({ viewer: owner(), action: "create" });
    expect(decision).toEqual({ allowed: true, tenantId: "tenant-owner", scope: "full" });
  });

  it("is refused when neither a request nor an own tenant exists", () => {
    expect(
      reason(
        authorizePresetAction({ viewer: owner({ tenantId: null }), action: "list" })
      )
    ).toBe("no_tenant");
  });

  it("must still be approved", () => {
    expect(
      reason(authorizePresetAction({ viewer: owner({ status: "PENDING" }), action: "create" }))
    ).toBe("not_approved");
  });

  it("ignores the guest default-only scope", () => {
    const decision = authorizePresetAction({
      viewer: owner(),
      action: "select",
      presetIsDefault: false,
    });
    expect(decision.allowed && decision.scope).toBe("full");
  });
});

describe("filterForScope", () => {
  const presets = [
    { id: "canonical", is_default: false },
    { id: "authored", is_default: true },
    { id: "other", is_default: false },
  ];

  it("returns everything for a full-scope viewer", () => {
    expect(filterForScope(presets, "full")).toHaveLength(3);
  });

  it("returns only the default for a guest", () => {
    expect(filterForScope(presets, "default-only").map((p) => p.id)).toEqual(["authored"]);
  });

  it("falls back to the first entry when no default is marked", () => {
    const none = presets.map((p) => ({ ...p, is_default: false }));
    expect(filterForScope(none, "default-only").map((p) => p.id)).toEqual(["canonical"]);
  });
});

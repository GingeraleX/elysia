import { describe, expect, it } from "bun:test";
import type { ErpSettings } from "@enviria/contracts";
import type { CallerScope } from "../../src/application/tenancy/caller-scope";
import { resolveErpAccess } from "../../src/application/erp/erp-access";
import { registeredToolNames } from "../../src/domain/graph/tool-registry";

const caller: CallerScope = {
  authenticated: true,
  guest: false,
  userId: "sales-reader",
  tenantId: "tenant-a",
  role: "MEMBER",
  status: "APPROVED",
  isOwner: false,
  actingForOther: false,
};
const erp: ErpSettings = {
  defaultConnectionId: "demo",
  connections: [
    {
      id: "demo",
      name: "Demo",
      enabled: true,
      provider: "odoo",
      endpoint: "https://demo.silkode.it",
      database: "tenant_demo",
      host: "",
      companyIds: [1],
      limit: 20,
      models: ["crm.lead"],
      credentials: [
        { id: "sales", name: "Sales", apiKey: "sales-test-key", userIds: ["sales-reader"] },
        { id: "full-access", name: "All apps", apiKey: "owner-test-key", userIds: ["owner"] },
      ],
    },
  ],
};

function readerFactory() {
  const keys: string[] = [];
  return {
    keys,
    create: (_connection: unknown, apiKey: string) => {
      keys.push(apiKey);
      return {
        describe: async () => ({}),
        identity: async () => ({ userId: 8, companyIds: [1] }),
        read: async () => ({ records: [] }),
      };
    },
  };
}

describe("ERP caller binding", () => {
  it("uses only the explicitly assigned credential", () => {
    const factory = readerFactory();
    const access = resolveErpAccess(erp, caller, "tenant-a", factory.create);
    expect(access?.connections.map((c) => c.id)).toEqual(["demo"]);
    expect(factory.keys).toEqual(["sales-test-key"]);
    expect(JSON.stringify(access)).not.toContain("test-key");
  });

  it("has no full-access fallback for unmapped users or Enviria administrators", () => {
    for (const viewer of [
      undefined,
      { ...caller, userId: "stranger" },
      { ...caller, userId: "unmapped-owner", isOwner: true, role: "OWNER" },
      { ...caller, authenticated: false, guest: true },
      { ...caller, status: "PENDING" },
    ]) {
      const factory = readerFactory();
      expect(resolveErpAccess(erp, viewer, "tenant-a", factory.create)).toBeUndefined();
      expect(factory.keys).toEqual([]);
    }
  });

  it("rejects a different tenant even for an assigned identity", () => {
    expect(resolveErpAccess(erp, caller, "tenant-b", readerFactory().create)).toBeUndefined();
  });

  it("refuses disabled connections, missing keys and ambiguous credential bindings", () => {
    const connection = erp.connections[0];
    if (!connection) throw new Error("fixture connection missing");
    for (const replacement of [
      { ...connection, enabled: false },
      {
        ...connection,
        credentials: [{ id: "sales", name: "Sales", apiKey: "", userIds: [caller.userId] }],
      },
      {
        ...connection,
        credentials: connection.credentials.map((credential) => ({
          ...credential,
          userIds: [caller.userId],
        })),
      },
    ]) {
      expect(
        resolveErpAccess(
          { ...erp, connections: [replacement] },
          caller,
          "tenant-a",
          readerFactory().create,
        ),
      ).toBeUndefined();
    }
  });

  it("withholds the tool unless a verified ERP binding is available", () => {
    expect(registeredToolNames({ hasCollections: true, webSearch: true })).not.toContain("silkode");
    expect(registeredToolNames({ hasCollections: false, webSearch: false, erp: true })).toContain(
      "silkode",
    );
  });
});

import { describe, expect, it } from "bun:test";
import type { ErpConnection, ErpSettings } from "@enviria/contracts";
import type { ErpReader } from "../../domain/erp/erp-reader";
import type { ErpWriter } from "../../domain/erp/erp-writer";
import type { CallerScope } from "../tenancy/caller-scope";
import { resolveErpAccess, type ErpReaderFactory, type ErpWriterFactory } from "./erp-access";

const scope = (patch: Partial<CallerScope> = {}): CallerScope => ({
  authenticated: true,
  guest: false,
  userId: "user-sales",
  tenantId: "tenant-1",
  role: "MEMBER",
  status: "APPROVED",
  isOwner: false,
  actingForOther: false,
  ...patch,
});

const connection = (patch: Partial<ErpConnection> = {}): ErpConnection => ({
  id: "conn-1",
  name: "Demo",
  provider: "odoo",
  enabled: true,
  endpoint: "http://erp.example",
  database: "demo",
  host: "",
  companyIds: [1],
  limit: 50,
  models: ["res.partner"],
  credentials: [
    { id: "full", name: "Full", apiKey: "full-key", userIds: ["user-full"] },
    { id: "sales", name: "Sales", apiKey: "sales-key", userIds: ["user-sales"] },
  ],
  ...patch,
});

const settings = (conn: ErpConnection): ErpSettings => ({
  connections: [conn],
  defaultConnectionId: conn.id,
});

// The factories tag the client with the key it was handed, so a test can assert
// exactly which credential the caller resolved to without any network call.
const tagged = (apiKey: string) => ({ apiKey }) as unknown as ErpReader;
const readerFactory: ErpReaderFactory = (_connection, apiKey) => tagged(apiKey);
const writerFactory: ErpWriterFactory = (_connection, apiKey) =>
  ({ apiKey }) as unknown as ErpWriter;
const keyOf = (client: ErpReader | ErpWriter | undefined) =>
  (client as unknown as { apiKey?: string } | undefined)?.apiKey;

function resolve(conn: ErpConnection, caller: CallerScope | undefined, tenantId = "tenant-1") {
  return resolveErpAccess(settings(conn), caller, tenantId, readerFactory, writerFactory);
}

describe("resolveErpAccess", () => {
  it("maps the caller to their own assigned credential, not the full-access one", () => {
    const access = resolve(connection(), scope({ userId: "user-sales" }));
    expect(access?.connections).toHaveLength(1);
    expect(keyOf(access?.connections[0]?.reader)).toBe("sales-key");
  });

  it("gives an unassigned user no access even when a full-access credential exists", () => {
    expect(resolve(connection(), scope({ userId: "user-nobody" }))).toBeUndefined();
  });

  it("skips a connection when the caller is assigned to more than one credential", () => {
    const conn = connection({
      credentials: [
        { id: "full", name: "Full", apiKey: "full-key", userIds: ["user-both"] },
        { id: "sales", name: "Sales", apiKey: "sales-key", userIds: ["user-both"] },
      ],
    });
    expect(resolve(conn, scope({ userId: "user-both" }))).toBeUndefined();
  });

  it("skips a credential whose key is still masked", () => {
    const conn = connection({
      credentials: [{ id: "sales", name: "Sales", apiKey: "****abcd", userIds: ["user-sales"] }],
    });
    expect(resolve(conn, scope())).toBeUndefined();
  });

  it("skips a disabled connection", () => {
    expect(resolve(connection({ enabled: false }), scope())).toBeUndefined();
  });

  it("carries the default connection id and the connection's model allowlist", () => {
    const access = resolve(connection(), scope());
    expect(access?.defaultConnectionId).toBe("conn-1");
    expect(access?.connections[0]?.models).toEqual(["res.partner"]);
    expect(access?.connections[0]?.limit).toBe(50);
  });

  it("exposes a writer only when the owner opted the connection into writes", () => {
    expect(resolve(connection(), scope())?.connections[0]?.writer).toBeUndefined();
    expect(
      resolve(connection({ allowWrites: false }), scope())?.connections[0]?.writer,
    ).toBeUndefined();
    const optedIn = resolve(connection({ allowWrites: true }), scope());
    expect(keyOf(optedIn?.connections[0]?.writer)).toBe("sales-key");
  });

  it.each([
    ["guest", scope({ guest: true })],
    ["unauthenticated", scope({ authenticated: false })],
    ["pending", scope({ status: "PENDING" })],
    ["tenant mismatch", scope({ tenantId: "tenant-2" })],
    ["no tenant", scope({ tenantId: null })],
    ["no caller", undefined],
  ])("denies a %s caller", (_label, caller) => {
    expect(resolve(connection(), caller)).toBeUndefined();
  });

  it("denies when the settings are not a valid ERP shape", () => {
    expect(
      resolveErpAccess(null, scope(), "tenant-1", readerFactory, writerFactory),
    ).toBeUndefined();
    expect(
      resolveErpAccess({ connections: [] }, scope(), "tenant-1", readerFactory, writerFactory),
    ).toBeUndefined();
  });
});

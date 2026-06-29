import { isErpSettings, type ErpConnection } from "@enviria/contracts";
import type { ErpReader } from "../../domain/erp/erp-reader";
import type { ErpWriter } from "../../domain/erp/erp-writer";
import { createOdooClient } from "../../infrastructure/erp/odoo-reader";
import type { CallerScope } from "../tenancy/caller-scope";

export interface ErpConnectionAccess {
  id: string;
  name: string;
  models: readonly string[];
  limit: number;
  reader: ErpReader;
  /** Present only when the owner opted this connection into writes. */
  writer?: ErpWriter;
}

export interface ErpAccess {
  connections: readonly ErpConnectionAccess[];
  defaultConnectionId: string;
}

export type ErpReaderFactory = (connection: ErpConnection, apiKey: string) => ErpReader;
export type ErpWriterFactory = (connection: ErpConnection, apiKey: string) => ErpWriter;

export function resolveErpAccess(
  settings: unknown,
  caller: CallerScope | undefined,
  tenantId: string | null,
  createReader: ErpReaderFactory = createOdooClient,
  createWriter: ErpWriterFactory = createOdooClient,
): ErpAccess | undefined {
  if (
    !caller?.authenticated ||
    caller.guest ||
    caller.status !== "APPROVED" ||
    !tenantId ||
    caller.tenantId !== tenantId ||
    !isErpSettings(settings)
  )
    return;
  const connections: ErpConnectionAccess[] = [];
  for (const connection of settings.connections) {
    if (!connection.enabled) continue;
    const assigned = connection.credentials.filter((credential) =>
      credential.userIds.includes(caller.userId),
    );
    const credential = assigned[0];
    if (assigned.length !== 1 || !credential?.apiKey || credential.apiKey.startsWith("****"))
      continue;
    connections.push({
      id: connection.id,
      name: connection.name,
      models: connection.models,
      limit: connection.limit,
      reader: createReader(connection, credential.apiKey),
      ...(connection.allowWrites === true
        ? { writer: createWriter(connection, credential.apiKey) }
        : {}),
    });
  }
  if (connections.length === 0) return;
  return { connections, defaultConnectionId: settings.defaultConnectionId };
}

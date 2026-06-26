import type { ErpSettings, Settings } from "@enviria/contracts";

export function withoutErpSettings(settings: Settings): Settings {
  const result = { ...settings };
  delete result.ERP;
  return result;
}

type SecretTransform = (
  value: string,
  connection: Record<string, unknown>,
  credential: Record<string, unknown>,
) => string;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function mapErpApiKeys(erp: ErpSettings, transform: SecretTransform): ErpSettings;
export function mapErpApiKeys(erp: unknown, transform: SecretTransform): unknown;
export function mapErpApiKeys(erp: unknown, transform: SecretTransform): unknown {
  if (!isRecord(erp) || !Array.isArray(erp.connections)) return erp;
  return {
    ...erp,
    connections: erp.connections.map((connection: unknown) => {
      if (!isRecord(connection) || !Array.isArray(connection.credentials)) return connection;
      return {
        ...connection,
        credentials: connection.credentials.map((credential: unknown) => {
          if (!isRecord(credential) || typeof credential.apiKey !== "string") return credential;
          return { ...credential, apiKey: transform(credential.apiKey, connection, credential) };
        }),
      };
    }),
  };
}

export function matchingErpApiKey(
  stored: ErpSettings | undefined,
  connection: Record<string, unknown>,
  credential: Record<string, unknown>,
): string {
  const matches = stored?.connections.filter((entry) => entry.id === connection.id) ?? [];
  const original = matches[0];
  if (
    matches.length !== 1 ||
    !original ||
    original.endpoint !== connection.endpoint ||
    original.database !== connection.database ||
    original.host !== connection.host
  )
    return "";
  const credentials = original.credentials.filter((entry) => entry.id === credential.id);
  return credentials.length === 1 ? (credentials[0]?.apiKey ?? "") : "";
}

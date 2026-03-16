/**
 * weaviate-client v3 connection layer (Phase 4f, step 1 of 4).
 *
 * The v2 client (`weaviate-ts-client`) speaks HTTP/GraphQL only; v3 speaks the
 * same HTTP for schema and GraphQL but sends all object CRUD and queries over
 * gRPC. That is the one genuinely new piece of configuration: `WEAVIATE_URL`
 * describes the HTTP side, and the gRPC side defaults to the same host on 50051.
 *
 * During the migration both clients stay connected — v2 keeps serving the call
 * sites that have not moved yet — so this module owns the v3 side only and does
 * not replace anything.
 */
import weaviate, { type WeaviateClient } from "weaviate-client";

export const DEFAULT_WEAVIATE_HTTP_PORT = 8080;
export const DEFAULT_WEAVIATE_GRPC_PORT = 50051;

/** Everything needed to open both channels of a v3 client. */
export interface WeaviateEndpoints {
  httpHost: string;
  httpPort: number;
  httpSecure: boolean;
  grpcHost: string;
  grpcPort: number;
  grpcSecure: boolean;
  apiKey?: string;
}

type Env = Record<string, string | undefined>;

function parsePort(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined || value.trim() === "") return fallback;
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${name} must be a port number between 1 and 65535, got "${value}"`);
  }
  return port;
}

/**
 * Resolve the HTTP and gRPC endpoints from the environment.
 *
 * Mirrors the v2 fallback chain in WeaviateService so both clients always point
 * at the same server: WEAVIATE_URL, then WEAVIATE_HOST/WEAVIATE_PORT, then
 * localhost:8080. The gRPC side defaults to the same host on 50051 and can be
 * overridden with WEAVIATE_GRPC_HOST / WEAVIATE_GRPC_PORT.
 */
export function resolveWeaviateEndpoints(env: Env = process.env): WeaviateEndpoints {
  const url =
    env.WEAVIATE_URL ??
    (env.WEAVIATE_HOST
      ? `http://${env.WEAVIATE_HOST}:${env.WEAVIATE_PORT ?? String(DEFAULT_WEAVIATE_HTTP_PORT)}`
      : `http://localhost:${DEFAULT_WEAVIATE_HTTP_PORT}`);

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`WEAVIATE_URL is not a valid URL: "${url}"`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`WEAVIATE_URL must be http or https, got "${parsed.protocol}"`);
  }

  const httpSecure = parsed.protocol === "https:";
  const apiKey = env.WEAVIATE_API_KEY?.trim();

  return {
    httpHost: parsed.hostname,
    // An explicit URL port wins; without one, Weaviate still listens on 8080.
    httpPort: parsed.port
      ? parsePort(parsed.port, DEFAULT_WEAVIATE_HTTP_PORT, "WEAVIATE_URL port")
      : DEFAULT_WEAVIATE_HTTP_PORT,
    httpSecure,
    grpcHost: env.WEAVIATE_GRPC_HOST?.trim() || parsed.hostname,
    grpcPort: parsePort(env.WEAVIATE_GRPC_PORT, DEFAULT_WEAVIATE_GRPC_PORT, "WEAVIATE_GRPC_PORT"),
    // gRPC follows the HTTP scheme unless said otherwise: a TLS deployment almost
    // never exposes a plaintext gRPC port.
    grpcSecure: env.WEAVIATE_GRPC_SECURE === "true" ? true : httpSecure,
    ...(apiKey ? { apiKey } : {}),
  };
}

export async function connectWeaviateV3(env: Env = process.env): Promise<WeaviateClient> {
  const endpoints = resolveWeaviateEndpoints(env);
  return weaviate.connectToCustom({
    httpHost: endpoints.httpHost,
    httpPort: endpoints.httpPort,
    httpSecure: endpoints.httpSecure,
    grpcHost: endpoints.grpcHost,
    grpcPort: endpoints.grpcPort,
    grpcSecure: endpoints.grpcSecure,
    ...(endpoints.apiKey ? { authCredentials: new weaviate.ApiKey(endpoints.apiKey) } : {}),
  });
}

export interface GrpcProbe {
  ready: boolean;
  error?: string;
}

/** A collection that is never created: any answer about it still proves the channel works. */
const PROBE_COLLECTION = "__v3_grpc_probe__";

/** gRPC transport failures, as opposed to the server answering on a working channel. */
function isTransportFailure(message: string): boolean {
  const text = message.toLowerCase();
  return (
    text.includes("unavailable") ||
    text.includes("econnrefused") ||
    text.includes("connection refused") ||
    text.includes("no such host") ||
    text.includes("deadline") ||
    text.includes("channel") ||
    text.includes("socket")
  );
}

/**
 * Open a v3 client, round-trip one query over gRPC and close it again.
 *
 * A missing class is a successful probe: the server answered over gRPC, which is
 * what the data layer needs. Only transport failures count as "not ready". The
 * caller logs the outcome — during step 1 nothing depends on gRPC yet, so this
 * must not decide whether the process starts.
 */
export async function probeWeaviateGrpc(env: Env = process.env): Promise<GrpcProbe> {
  let client: WeaviateClient | null = null;
  try {
    client = await connectWeaviateV3(env);
    await client.collections.use(PROBE_COLLECTION).query.fetchObjects({ limit: 1 });
    return { ready: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ready: !isTransportFailure(message), error: message };
  } finally {
    if (client) await client.close();
  }
}

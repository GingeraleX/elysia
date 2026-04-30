/**
 * The Weaviate connection: how the url is resolved, the one client this process
 * opens, and when the data layer is allowed to use it.
 *
 * All three used to live inside `WeaviateService`, where the rules below could
 * only be exercised by pointing the app at a dead Weaviate. They are the
 * process's transport policy, not collection bookkeeping, so they are their own
 * module with the transport injected.
 */
import type { WeaviateClient as V3Client } from "weaviate-client";
import { connectWeaviateV3, probeWeaviateGrpc } from "./client-v3";
import { logInfo } from "../../shared/pipeline-logger";

/** Explicit arg, then WEAVIATE_URL, then host/port, then the dev default. */
export function resolveWeaviateUrl(
  explicit?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (explicit !== undefined) return explicit;
  if (env.WEAVIATE_URL) return env.WEAVIATE_URL;
  if (env.WEAVIATE_HOST) {
    return `http://${env.WEAVIATE_HOST}:${env.WEAVIATE_PORT ?? "8080"}`;
  }
  return "http://localhost:8080";
}

/**
 * One connection per process, opened on first use.
 *
 * Construction stays synchronous because the app builds the service at module
 * scope, so the promise is cached rather than the client: two concurrent first
 * callers cannot open two connections, and a rejected attempt clears the cache
 * so the next call retries instead of inheriting the failure forever.
 */
export function cachedConnector<T>(connect: () => Promise<T>): () => Promise<T> {
  let pending: Promise<T> | null = null;
  return () => {
    pending ??= connect().catch((error: unknown) => {
      pending = null;
      throw error;
    });
    return pending;
  };
}

/** Everything `waitForReady` needs from the outside world. */
export interface ReadinessProbe {
  /** Is the HTTP endpoint answering? A throw counts as "not yet". */
  httpReady(): Promise<boolean>;
  /** Is the gRPC channel usable? This one is not retried. */
  grpcReady(): Promise<{ ready: boolean; error?: string }>;
  sleep(ms: number): Promise<void>;
}

function fetchProbe(url: string): ReadinessProbe {
  return {
    async httpReady() {
      try {
        const response = await fetch(`${url}/v1/.well-known/ready`);
        return response.ok;
      } catch {
        return false;
      }
    },
    grpcReady: () => probeWeaviateGrpc(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  };
}

export interface WeaviateConnectionOptions {
  url: string;
  connect?: () => Promise<V3Client>;
  probe?: ReadinessProbe;
  log?: (message: string) => void;
}

export class WeaviateConnection {
  readonly url: string;
  private readonly open: () => Promise<V3Client>;
  private readonly probe: ReadinessProbe;
  private readonly log: (message: string) => void;

  constructor(options: WeaviateConnectionOptions) {
    this.url = options.url;
    this.open = cachedConnector(options.connect ?? connectWeaviateV3);
    this.probe = options.probe ?? fetchProbe(options.url);
    this.log = options.log ?? logInfo;
  }

  /** The v3 client, for callers that manage their own objects. */
  client(): Promise<V3Client> {
    return this.open();
  }

  /**
   * Wait for Weaviate to be healthy and responsive, then for its gRPC channel.
   *
   * HTTP readiness is the retryable condition; gRPC reachability is not. The
   * probe sits OUTSIDE the retry, or its failure is swallowed as "not ready
   * yet" and retried for the full minute before reporting a timeout that names
   * the wrong cause. A closed 50051 is a total data-layer outage — every call
   * goes through gRPC — so it has to fail at once and name the fix.
   */
  async waitForReady(maxAttempts: number = 30, delayMs: number = 1000): Promise<void> {
    this.log("🔄 Waiting for Weaviate to be ready...");

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (await this.probe.httpReady()) {
        this.log(`✅ Weaviate is ready (attempt ${attempt}/${maxAttempts})`);
        const grpc = await this.probe.grpcReady();
        if (!grpc.ready) {
          throw new Error(
            `Weaviate gRPC is unreachable at ${this.url} (${grpc.error ?? "unknown error"}). ` +
              `Every data path uses gRPC: expose the port (default 50051) or set ` +
              `WEAVIATE_GRPC_HOST / WEAVIATE_GRPC_PORT / WEAVIATE_GRPC_SECURE.`,
          );
        }
        this.log("✅ Weaviate gRPC reachable");
        return;
      }

      if (attempt % 5 === 0) {
        this.log(`⏳ Still waiting for Weaviate... (${attempt}/${maxAttempts})`);
      }
      await this.probe.sleep(delayMs);
    }

    throw new Error(
      `Weaviate did not become ready after ${maxAttempts} attempts (${maxAttempts * delayMs}ms)`,
    );
  }
}

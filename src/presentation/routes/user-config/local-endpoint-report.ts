/**
 * The local endpoint a set of settings resolves to, in the shape the wire uses.
 *
 * The settings screen has to show the endpoint that is actually in force, and
 * where it came from. A tenant that configured nothing sees the environment's
 * endpoint, and the panel has to say so — an empty field next to a working
 * model reads as "nothing is configured", which is exactly the silent
 * substitution this report exists to make visible.
 *
 * The credential is deliberately absent: this payload travels to a browser, and
 * "where the key came from" is the only thing the panel needs to say about it.
 */
import {
  resolveLocalEndpoint,
  type EndpointSource,
} from "../../../domain/inference/model-registry";

/** The endpoint in force for a tenant, and the provenance of both halves. */
export interface LocalEndpointReport {
  /** The normalised `/v1` base every local call is made at. */
  base: string;
  /** The chat-completions URL every local call is made at. */
  url: string;
  /** Whether the base came from the tenant, the environment, or the default. */
  source: EndpointSource;
  /** Whether the credential came from the tenant, the environment, or the default. */
  key_source: EndpointSource;
}

/**
 * The endpoint these settings resolve to.
 *
 * The rule itself lives in the domain (`resolveLocalEndpoint`); this only
 * restates it for the wire and drops the secret.
 */
export function localEndpointReport(settings?: Record<string, unknown>): LocalEndpointReport {
  const endpoint = resolveLocalEndpoint(settings);
  return {
    base: endpoint.base,
    url: endpoint.url,
    source: endpoint.source,
    key_source: endpoint.keySource,
  };
}

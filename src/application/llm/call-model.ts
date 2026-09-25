/**
 * call-model.ts — the one place a chat turn talks to a model endpoint.
 *
 * Three call sites used to hand-roll their own `fetch`: the router
 * (`decideIntent`), the answer stage and the title stage. Each of them
 * repeated the same four things — the `Content-Type`/`Authorization` headers,
 * the JSON body, the abort signal, and the mapping of a refusal or a dead
 * socket to an error. They had drifted: one sent an empty bearer token, one
 * swallowed the status, one lost the body.
 *
 * This module owns the transport and nothing else. It does not know what a
 * trace is: it forwards what it learns to an injected `TraceRecorder`, so
 * tracing stays a separate concern that a caller can leave out.
 */

import type { ModelEndpoint } from "../../domain/inference/model-registry";
import type { ModelCallKind, RawCall, TraceRecorder } from "../../domain/trace";
import { peekApiTimeout } from "../../presentation/routes/system-config-seed";

/**
 * Why a call produced no answer.
 *
 * - `refused` — the server answered, and the answer was not a success;
 * - `transport` — the request never reached a server;
 * - `malformed` — the server answered with a body that could not be read.
 *
 * The three need different answers from a caller: a refusal is fixed with a
 * key or a wait, a transport failure with a running server, and a malformed
 * body with a provider that speaks the protocol.
 */
export type ModelCallFailure = "refused" | "transport" | "malformed";

/**
 * A model call that produced no answer.
 *
 * One error type for the three ways a call can fail — a refusal with a
 * status, a body that is not JSON, and a request that never reached a
 * server — so a caller reads one shape instead of three.
 */
export class ModelCallError extends Error {
  /** Which kind of failure it was. */
  readonly failure: ModelCallFailure;
  /** The HTTP status, or null when the request never reached a server. */
  readonly status: number | null;
  /** The response body, when the server sent one. */
  readonly body: string;
  /** The response headers, when the server answered. */
  readonly headers: Headers;
  /** True when the request was aborted — a timeout, or an explicit abort. */
  readonly aborted: boolean;
  /** What the runtime reported, kept for the endpoint classifier. */
  override readonly cause: unknown;

  constructor(
    message: string,
    options: {
      failure: ModelCallFailure;
      status?: number | null;
      body?: string;
      headers?: Headers;
      aborted?: boolean;
      cause?: unknown;
    },
  ) {
    super(message);
    this.name = "ModelCallError";
    this.failure = options.failure;
    this.status = options.status ?? null;
    this.body = options.body ?? "";
    this.headers = options.headers ?? new Headers();
    this.aborted = options.aborted ?? false;
    this.cause = options.cause;
  }
}

/** What one call needs to know about itself. */
export interface ModelCallOptions {
  /** What the call is for — the trace step and the raw call carry it. */
  kind: ModelCallKind;
  /** Where the call goes, and with whose credentials. */
  endpoint: ModelEndpoint;
  /** The request body. Serialised as JSON. */
  body: Record<string, unknown>;
  /** Extra headers, merged over the defaults. */
  headers?: Record<string, string>;
  /** Abort the request after this many milliseconds. */
  timeoutMs?: number;
  /**
   * The signal that aborts the request.
   *
   * Composes with `timeoutMs` rather than replacing it: a caller that manages
   * its own deadline — the answer stage, which re-arms its timer between
   * chunks — passes the signal it already owns, and a turn that can be
   * cancelled passes the turn's. Whichever fires first wins, and its reason
   * survives, so the caller can tell a stop from a timeout.
   */
  signal?: AbortSignal;
  /** Read the response as a stream instead of a JSON document. */
  stream?: boolean;
  /** Where the call is recorded. Absent: the call is not recorded. */
  recorder?: TraceRecorder;
}

/** What a call leaves behind when its answer is a JSON document. */
export interface JsonCallResult {
  kind: "json";
  status: number;
  /** The parsed body of the response. */
  json: unknown;
  duration_ms: number;
  /** The id the call was recorded under, so a caller can complete it. */
  call_id: string;
}

/** What a call leaves behind when its answer is a stream of bytes. */
export interface StreamCallResult {
  kind: "stream";
  status: number;
  /** The response body, untouched. Null when the server sent none. */
  stream: ReadableStream<Uint8Array> | null;
  duration_ms: number;
  /** The id the call was recorded under, so a caller can complete it. */
  call_id: string;
}

/** A call whose answer is a JSON document. */
export interface JsonCallOptions extends ModelCallOptions {
  stream?: false;
}

/** A call whose answer is a stream of bytes. */
export interface StreamCallOptions extends ModelCallOptions {
  stream: true;
}

let callCounter = 0;

/** An id that identifies one call, and never two. */
function nextCallId(kind: ModelCallKind): string {
  callCounter += 1;
  return `${kind}-${Date.now()}-${callCounter}`;
}

/**
 * The headers a call goes out with.
 *
 * The bearer token is sent only when the endpoint has one: an empty
 * `Authorization` header is a credential that is not there, and some
 * providers answer it differently from no header at all.
 */
function buildHeaders(
  endpoint: ModelEndpoint,
  extra?: Record<string, string>,
): Record<string, string> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (endpoint.apiKey) headers["Authorization"] = `Bearer ${endpoint.apiKey}`;
  return { ...headers, ...(extra ?? {}) };
}

/** The error of a request that never reached a server. */
function transportError(err: unknown, signal: AbortSignal | undefined): ModelCallError {
  const message = err instanceof Error ? err.message : String(err);
  const name = err instanceof Error ? err.name : "";
  return new ModelCallError(message, {
    failure: "transport",
    cause: err,
    // The signal is the authority: a reader's stop aborts with the turn's own
    // reason, which is named neither AbortError nor TimeoutError. The runtime's
    // name still counts, for a deadline it armed itself.
    aborted: signal?.aborted === true || name === "TimeoutError" || name === "AbortError",
  });
}

/** The body of a refusal, read defensively: a broken body is not a reason to lose the status. */
async function readBody(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch {
    return "";
  }
}

/**
 * The deadline one call runs under.
 *
 * A caller's signal and a per-call timeout are not alternatives: a turn that
 * can be cancelled still needs its own deadline. With only one of them there is
 * nothing to compose, and the caller's own signal is handed over untouched —
 * the answer stage re-arms it between chunks and reads it afterwards.
 *
 * The deployment's `apiTimeout` is the fallback for a call that brought neither.
 * It is never an override: a caller with its own `timeoutMs` keeps it, and a
 * caller that owns its signal owns its deadline policy too. Composing the
 * fallback onto the answer stage's signal would be a wall-clock cap on the whole
 * answer — the bug this transport already fixed once.
 */
function callSignal(
  signal: AbortSignal | undefined,
  timeoutMs: number | undefined,
): AbortSignal | undefined {
  const ms = timeoutMs ?? (signal ? undefined : peekApiTimeout());
  const deadline = ms === undefined ? undefined : AbortSignal.timeout(ms);
  if (!signal) return deadline;
  if (!deadline) return signal;
  return AbortSignal.any([signal, deadline]);
}

/**
 * Record one call, if anybody is listening.
 *
 * Recording is best-effort: an audit that cannot be written must never break
 * the answer that produced it.
 */
function record(recorder: TraceRecorder | undefined, call: RawCall): void {
  if (!recorder) return;
  try {
    recorder.recordCall(call);
  } catch {
    // A recorder that fails is not the caller's problem.
  }
}

/**
 * Call a model endpoint.
 *
 * The transport is the whole contract: the headers, the JSON body, the
 * deadline and the failure mapping. What the caller does with the answer —
 * parse it, stream it, give up on it — stays with the caller.
 *
 * A refusal, a body that is not JSON and a dead socket all raise
 * `ModelCallError`, so no caller has to know which of the three happened.
 */
export function callModel(options: StreamCallOptions): Promise<StreamCallResult>;
export function callModel(options: JsonCallOptions): Promise<JsonCallResult>;
export async function callModel(
  options: ModelCallOptions,
): Promise<JsonCallResult | StreamCallResult> {
  const { kind, endpoint, body, headers, timeoutMs, signal, stream, recorder } = options;

  const callId = nextCallId(kind);
  const startedAt = Date.now();
  const abortSignal = callSignal(signal, timeoutMs);

  let response: Response;
  try {
    response = await fetch(endpoint.url, {
      method: "POST",
      headers: buildHeaders(endpoint, headers),
      body: JSON.stringify(body),
      ...(abortSignal ? { signal: abortSignal } : {}),
    });
  } catch (err) {
    const failure = transportError(err, abortSignal);
    record(recorder, {
      id: callId,
      kind,
      model: endpoint.model,
      provider: endpoint.provider,
      url: endpoint.url,
      request: body,
      started_at: startedAt,
      duration_ms: Date.now() - startedAt,
      error: failure.message,
    });
    throw failure;
  }

  const duration = () => Date.now() - startedAt;

  if (!response.ok) {
    const text = await readBody(response);
    const failure = new ModelCallError(`HTTP ${response.status}`, {
      failure: "refused",
      status: response.status,
      body: text,
      headers: response.headers,
    });
    record(recorder, {
      id: callId,
      kind,
      model: endpoint.model,
      provider: endpoint.provider,
      url: endpoint.url,
      request: body,
      started_at: startedAt,
      duration_ms: duration(),
      error: failure.message,
    });
    throw failure;
  }

  if (stream) {
    record(recorder, {
      id: callId,
      kind,
      model: endpoint.model,
      provider: endpoint.provider,
      url: endpoint.url,
      request: body,
      started_at: startedAt,
      duration_ms: duration(),
    });
    return {
      kind: "stream",
      status: response.status,
      stream: response.body,
      duration_ms: duration(),
      call_id: callId,
    };
  }

  let json: unknown;
  try {
    json = await response.json();
  } catch (err) {
    const failure = new ModelCallError(
      err instanceof Error ? err.message : "the response was not JSON",
      { failure: "malformed", status: response.status, headers: response.headers, cause: err },
    );
    record(recorder, {
      id: callId,
      kind,
      model: endpoint.model,
      provider: endpoint.provider,
      url: endpoint.url,
      request: body,
      started_at: startedAt,
      duration_ms: duration(),
      error: failure.message,
    });
    throw failure;
  }

  record(recorder, {
    id: callId,
    kind,
    model: endpoint.model,
    provider: endpoint.provider,
    url: endpoint.url,
    request: body,
    response: json,
    started_at: startedAt,
    duration_ms: duration(),
  });
  return { kind: "json", status: response.status, json, duration_ms: duration(), call_id: callId };
}

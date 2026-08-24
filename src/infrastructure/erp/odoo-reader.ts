import type { ErpConnection } from "@enviria/contracts";
import { lookup } from "node:dns/promises";
import { request as httpRequest, type RequestOptions } from "node:http";
import { request as httpsRequest } from "node:https";
import { Readable } from "node:stream";
import {
  parseErpReadQuery,
  type ErpField,
  type ErpReadQuery,
  type ErpReadResult,
} from "../../domain/erp/erp-reader";
import {
  parseErpWriteQuery,
  type ErpClient,
  type ErpWriteQuery,
  type ErpWriteResult,
  type ErpWriteValue,
} from "../../domain/erp/erp-writer";
import {
  erpOrderFields,
  isAllowedErpModel,
  isSafeErpField,
  isSafeErpModel,
} from "../../domain/erp/erp-policy";
import { SafeErpError } from "../../domain/erp/erp-error";
import { logInfo, logWarn } from "../../shared/pipeline-logger";
import { validateErpAddress, validateErpEndpoint, validateErpHost } from "./endpoint";

export { validateErpEndpoint } from "./endpoint";

const TIMEOUT_MS = 5000;
const MAX_BYTES = 1_048_576;
/**
 * The largest count a remote may report before its answer stops being a count.
 *
 * A count is a number, not a page of rows, so the connection's row limit does
 * not bound it. What bounds it is a table that cannot plausibly hold this many
 * rows: past that the remote is not counting, and its answer is not a count.
 */
const MAX_COUNT = 1_000_000_000;
const RELATIONS = new Set(["many2one", "one2many", "many2many"]);
const NUMERIC = new Set(["integer", "float", "monetary"]);
const FIELD_TYPES = new Set([
  "boolean",
  "integer",
  "float",
  "monetary",
  "char",
  "text",
  "html",
  "date",
  "datetime",
  "selection",
  "reference",
  "many2one_reference",
  "many2one",
  "one2many",
  "many2many",
  "binary",
  "json",
  "properties",
  "properties_definition",
]);

type ReadMethod = "fields_get" | "search_read" | "search_count" | "read_group";
type IdentityMethod = "context_get" | "read";
type WriteMethod = "create" | "write";
// Field types a write may set. Binary, json, properties and reference fields are
// excluded: their payloads are not bounded scalars or simple record links.
const WRITABLE_SCALARS = new Set([
  "char",
  "text",
  "html",
  "date",
  "datetime",
  "selection",
  "integer",
  "float",
  "monetary",
  "boolean",
]);
function invalid(detail?: string): never {
  // The detail names the offending path for the log and the one repair pass;
  // the reader-facing text is localized by code, never from this message.
  throw new SafeErpError(
    "invalid_query",
    detail ? `Invalid ERP query: ${detail}` : "Invalid ERP query",
  );
}
function malformed(): never {
  throw new SafeErpError("invalid_response", "Invalid ERP response");
}
function cancelled(): SafeErpError {
  const error = new SafeErpError("cancelled", "ERP request cancelled");
  error.name = "AbortError";
  return error;
}
function assertActive(signal?: AbortSignal): void {
  if (signal?.aborted) throw cancelled();
}
/** How much of a refusal body the operator's log may quote. */
const REASON_BYTES = 8192;
/**
 * The remote's own words for a refusal: the error's name and message, with its
 * traceback dropped and our key redacted. The reader never sees this — it is the
 * operator's log, so a refusal the adapter turns into a code stays diagnosable.
 */
function remoteReason(text: string, apiKey: string): string {
  let reason = "";
  try {
    const parsed: unknown = JSON.parse(text);
    if (object(parsed)) {
      const error = object(parsed.error) ? parsed.error : undefined;
      if (error) {
        const data = object(error.data) ? error.data : undefined;
        const message =
          data && typeof data.message === "string"
            ? data.message
            : typeof error.message === "string"
              ? error.message
              : "";
        const name = data && typeof data.name === "string" ? data.name : "";
        reason = [name, message].filter(Boolean).join(": ");
      }
    }
  } catch {
    reason = "";
  }
  if (!reason) reason = text;
  return reason.split(apiKey).join("[redacted]").replace(/\s+/g, " ").slice(0, 400);
}
/** Read at most `max` bytes of a refusal body, so a huge body cannot be quoted. */
async function readReason(response: Response, max: number): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: false });
  let text = "";
  let size = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      text += decoder.decode(chunk.value, { stream: true });
      if (size >= max) break;
    }
    text += decoder.decode();
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  return text;
}
function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
/**
 * A scalar Odoo derives from other fields and still demands: the reader sets
 * it, because nothing else would. A derived link is Odoo's alone.
 */
function isRequiredScalar(field: ErpField): boolean {
  return field.required === true && !RELATIONS.has(field.type);
}
function ids(value: unknown): value is number[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.length <= 100 &&
    value.every((id) => typeof id === "number" && Number.isSafeInteger(id) && id > 0) &&
    new Set(value).size === value.length
  );
}

export function createOdooClient(
  connection: ErpConnection,
  apiKey: string,
  fetcher?: typeof fetch,
): ErpClient {
  if (
    !connection ||
    connection.provider !== "odoo" ||
    connection.enabled !== true ||
    !validateErpEndpoint(connection.endpoint) ||
    typeof connection.database !== "string" ||
    !/^[a-zA-Z0-9_-]{1,120}$/.test(connection.database) ||
    (connection.host !== "" && !validateErpHost(connection.host)) ||
    !ids(connection.companyIds) ||
    !Number.isSafeInteger(connection.limit) ||
    connection.limit < 1 ||
    connection.limit > 100 ||
    !Array.isArray(connection.models) ||
    connection.models.length === 0 ||
    connection.models.length > 200 ||
    !connection.models.every(isSafeErpModel) ||
    new Set(connection.models).size !== connection.models.length ||
    typeof apiKey !== "string" ||
    !/^[a-zA-Z0-9._~+/-]{1,512}=*$/.test(apiKey) ||
    apiKey.length > 512
  ) {
    throw new SafeErpError("invalid_connection", "Invalid ERP connection");
  }
  // Snapshot owner settings: later edits cannot redirect a live reader or widen scope.
  const endpoint = new URL(connection.endpoint).origin;
  const models = [...connection.models];
  const companies = [...connection.companyIds];
  const limit = connection.limit;
  const allowWrites = connection.allowWrites === true;
  const headers: Record<string, string> = {
    Authorization: `Bearer ${apiKey}`,
    "X-Odoo-Database": connection.database,
    "Content-Type": "application/json",
    Accept: "application/json",
  };
  if (connection.host) headers.Host = connection.host;

  // Pin checked DNS results to the socket to prevent rebinding; injected fetch is trusted.
  const checkedLookup: NonNullable<RequestOptions["lookup"]> = (hostname, options, callback) => {
    void lookup(hostname, { all: true, verbatim: true })
      .then((addresses) => {
        if (
          addresses.length === 0 ||
          !addresses.every((item) => validateErpAddress(item.address))
        ) {
          callback(new SafeErpError("endpoint_denied", "ERP endpoint denied"), "", 4);
        } else if (options.all) {
          callback(null, addresses);
        } else {
          const selected = addresses.find(
            (item) => !options.family || item.family === options.family,
          );
          if (!selected)
            callback(new SafeErpError("endpoint_denied", "ERP endpoint denied"), "", 4);
          else callback(null, selected.address, selected.family);
        }
      })
      .catch(() => callback(new SafeErpError("request_failed", "ERP request failed"), "", 4));
  };
  function nativeRequest(url: string, init: RequestInit): Promise<Response> {
    return new Promise((resolve, reject) => {
      const send = endpoint.startsWith("https:") ? httpsRequest : httpRequest;
      const outgoing = send(
        url,
        {
          method: "POST",
          headers: Object.fromEntries(new Headers(init.headers)),
          lookup: checkedLookup,
          signal: init.signal ?? undefined,
          // A fresh checked socket per request; no shared-agent or proxy/cookie state.
          agent: false,
        },
        (incoming) => {
          try {
            const responseHeaders = new Headers();
            for (let index = 0; index < incoming.rawHeaders.length; index += 2) {
              const name = incoming.rawHeaders[index];
              const value = incoming.rawHeaders[index + 1];
              if (name === undefined || value === undefined) malformed();
              responseHeaders.append(name, value);
            }
            const status = incoming.statusCode ?? 500;
            const noBody = status === 204 || status === 205 || status === 304;
            if (noBody) incoming.resume();
            resolve(
              new Response(
                noBody ? null : (Readable.toWeb(incoming) as unknown as ReadableStream<Uint8Array>),
                { status, headers: responseHeaders },
              ),
            );
          } catch {
            incoming.destroy();
            reject(new SafeErpError("request_failed", "ERP request failed"));
          }
        },
      );
      outgoing.on("error", () => reject(new SafeErpError("request_failed", "ERP request failed")));
      outgoing.end(String(init.body));
    });
  }

  // Private transport only: identity is the sole fixed exception to the model/method policy.
  async function request(
    model: string,
    method: ReadMethod | IdentityMethod | WriteMethod,
    body: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    assertActive(signal);
    const controller = new AbortController();
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let response: Response | undefined;
    let stopped: SafeErpError | undefined;
    let bodyCancelled = false;
    const cancel = () => {
      const body = reader ?? response?.body;
      if (body && !bodyCancelled) {
        bodyCancelled = true;
        void body.cancel().catch(() => {});
      }
    };
    // Race explicitly because injected transports may ignore AbortSignal.
    const interruption = Promise.withResolvers<never>();
    const stop = (error: SafeErpError) => {
      if (stopped) return;
      stopped = error;
      interruption.reject(error);
      controller.abort();
      cancel();
    };
    const onAbort = () => stop(cancelled());
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(
      () => stop(new SafeErpError("request_timed_out", "ERP request timed out")),
      TIMEOUT_MS,
    );
    const run = async (): Promise<unknown> => {
      const url = `${endpoint}/json/2/${model}/${method}`;
      response = await (fetcher ?? nativeRequest)(url, {
        method: "POST",
        headers: { ...headers },
        body: JSON.stringify(body),
        redirect: "error",
        credentials: "omit",
        signal: controller.signal,
      });
      if (stopped) {
        cancel();
        throw stopped;
      }
      if (response.redirected || (response.url && response.url !== url))
        throw new SafeErpError("redirect_refused", "ERP redirect refused");
      if (response.status === 401 || response.status === 403)
        throw new SafeErpError("access_denied", "ERP access denied");
      if (!response.ok) {
        let reason: string;
        try {
          reason = remoteReason(await readReason(response, REASON_BYTES), apiKey);
        } catch {
          reason = "body unreadable";
        }
        logWarn(`ERP request failed status=${response.status} reason=${reason}`);
        throw new SafeErpError("request_failed", "ERP request failed");
      }
      const contentLength = response.headers.get("content-length");
      if (contentLength && Number(contentLength) > MAX_BYTES)
        throw new SafeErpError("response_too_large", "ERP response too large");
      if (!response.body) malformed();
      reader = response.body.getReader();
      const decoder = new TextDecoder("utf-8", { fatal: true });
      let text = "",
        size = 0;
      for (;;) {
        const chunk = await reader.read();
        if (stopped) throw stopped;
        if (chunk.done) break;
        size += chunk.value.byteLength;
        if (size > MAX_BYTES)
          throw new SafeErpError("response_too_large", "ERP response too large");
        text += decoder.decode(chunk.value, { stream: true });
      }
      text += decoder.decode();
      let result: unknown;
      try {
        result = JSON.parse(text);
      } catch {
        logWarn(`ERP response unparseable reason=${remoteReason(text, apiKey)}`);
        throw new SafeErpError("request_failed", "ERP request failed");
      }
      // A refusal the remote reports with a success status still has to be loggable.
      if (object(result) && object(result.error))
        logWarn(`ERP request refused reason=${remoteReason(text, apiKey)}`);
      // Successful payloads must not echo credentials or remote tracebacks either.
      const decoded = JSON.stringify(result);
      if (text.includes(apiKey) || decoded.includes(apiKey) || /traceback/i.test(decoded))
        malformed();
      return result;
    };
    try {
      const result = await Promise.race([run(), interruption.promise]);
      assertActive(signal);
      return result;
    } catch (error) {
      cancel();
      if (stopped) throw stopped;
      if (error instanceof SafeErpError) throw error;
      if (error instanceof Error && error.name === "AbortError") throw cancelled();
      throw new SafeErpError("request_failed", "ERP request failed");
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      reader?.releaseLock();
    }
  }

  function assertModel(model: string): void {
    if (!isAllowedErpModel(model, models)) invalid();
  }
  function scoped(
    model: string,
    method: ReadMethod | WriteMethod,
    body: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    assertActive(signal);
    assertModel(model);
    return request(
      model,
      method,
      { ...body, context: { allowed_company_ids: [...companies] } },
      signal,
    );
  }

  // Metadata is per-operation, not cached across users, ACL changes or calls.
  async function describe(model: string, signal?: AbortSignal): Promise<Record<string, ErpField>> {
    assertActive(signal);
    assertModel(model);
    const value = await scoped(
      model,
      "fields_get",
      { attributes: ["string", "type", "relation", "required", "readonly", "depends"] },
      signal,
    );
    assertActive(signal);
    if (!object(value) || Object.keys(value).length > 4000) malformed();
    const fields: Record<string, ErpField> = {};
    for (const [name, field] of Object.entries(value)) {
      if (
        !object(field) ||
        typeof field.string !== "string" ||
        field.string.length > 500 ||
        typeof field.type !== "string" ||
        !FIELD_TYPES.has(field.type)
      )
        malformed();
      if (!isSafeErpField(name) || name.includes(".") || field.type === "binary") continue;
      const relation = field.relation;
      if (RELATIONS.has(field.type)) {
        if (typeof relation !== "string") malformed();
        if (!isAllowedErpModel(relation, models)) continue;
      } else if (relation !== undefined && relation !== false && typeof relation !== "string")
        malformed();
      fields[name] = {
        label: field.string,
        type: field.type,
        ...(typeof relation === "string" ? { relation } : {}),
        // Only the true flags matter to the write guard; a non-boolean is noise.
        ...(field.required === true ? { required: true } : {}),
        ...(field.readonly === true ? { readonly: true } : {}),
        // A non-empty depends marks a field Odoo computes from others: it reports
        // readonly:false yet rejects a direct write, so the guard treats it as locked.
        ...(Array.isArray(field.depends) && field.depends.length > 0 ? { computed: true } : {}),
      };
    }
    return fields;
  }

  async function read(input: ErpReadQuery, signal?: AbortSignal): Promise<ErpReadResult> {
    assertActive(signal);
    const query = parseErpReadQuery(input);
    if (!query) invalid();
    const queryModel = query.model;
    assertModel(queryModel);
    const descriptions = new Map<string, Promise<Record<string, ErpField>>>();
    const fieldsFor = (model: string) => {
      assertActive(signal);
      let description = descriptions.get(model);
      if (!description) {
        description = describe(model, signal);
        descriptions.set(model, description);
      }
      return description;
    };
    async function pathField(path: string): Promise<ErpField> {
      let model = queryModel;
      const segments = path.split(".");
      for (const [index, segment] of segments.entries()) {
        const fields = await fieldsFor(model);
        assertActive(signal);
        const field = fields[segment];
        if (!field || !Object.prototype.hasOwnProperty.call(fields, segment))
          invalid(`unknown field "${segment}" on ${model} (in "${path}")`);
        if (index === segments.length - 1) return field;
        const relation = field.relation;
        if (!relation || !RELATIONS.has(field.type))
          invalid(`"${segment}" on ${model} is not a relational field (in "${path}")`);
        assertModel(relation);
        model = relation;
      }
      return invalid();
    }
    // Even an empty-domain count validates that this model has accessible metadata.
    await fieldsFor(queryModel);
    assertActive(signal);
    for (const token of query.domain) if (Array.isArray(token)) await pathField(token[0]);
    const orderFields = query.order ? erpOrderFields(query.order) : [];
    if (!orderFields) invalid();
    for (const field of orderFields) await pathField(field);
    const cap = Math.min(query.limit ?? limit, limit);
    // A count is a number, not a page of rows: the row cap does not bound it,
    // and Odoo honours a limit on the count by truncating it, so a counted
    // read goes out without one.
    const body: Record<string, unknown> =
      query.method === "search_count"
        ? { domain: query.domain }
        : { domain: query.domain, limit: cap };
    const outputs = new Set<string>();
    if (query.method === "search_read") {
      const fields = query.fields ?? ["id"];
      for (const field of fields) {
        await pathField(field);
        outputs.add(field);
      }
      outputs.add("id"); // Odoo includes id even when not explicitly requested.
      body.fields = fields;
      if (query.order) body.order = query.order;
    } else if (query.method === "read_group") {
      const fields = query.fields ?? [];
      const groupBy = query.groupBy ?? [];
      for (const expression of fields) {
        const [name, aggregate] = expression.split(":");
        if (!name) invalid();
        const field = await pathField(name);
        if (aggregate && ["sum", "avg"].includes(aggregate) && !NUMERIC.has(field.type)) invalid();
        if (aggregate && ["bool_and", "bool_or"].includes(aggregate) && field.type !== "boolean")
          invalid();
        outputs.add(name);
      }
      for (const expression of groupBy) {
        const [name, interval] = expression.split(":");
        if (!name) invalid();
        const field = await pathField(name);
        if (interval && field.type !== "date" && field.type !== "datetime") invalid();
        outputs.add(name);
        outputs.add(expression);
        outputs.add(`${name}_count`);
      }
      outputs.add("__count");
      body.fields = fields;
      body.groupby = groupBy;
      body.lazy = false;
      if (query.order) body.orderby = query.order;
    }
    const value = await scoped(queryModel, query.method, body, signal);
    assertActive(signal);
    if (query.method === "search_count") return { records: [], ...countResult(value) };
    if (!Array.isArray(value) || value.length > cap || !value.every(object)) malformed();
    const records = value.map((record) => {
      const projected: Record<string, unknown> = {};
      for (const [key, field] of Object.entries(record)) {
        if (outputs.has(key)) projected[key] = safeValue(field);
      }
      return projected;
    });
    if (records.length < cap) return { records };
    // A full page says nothing about the total: one count on the same domain
    // tells the reader how many rows there are. The count is asked for without
    // a limit — a count is a number, not a page of rows, so the row cap does
    // not apply to it, and the answer is the exact total rather than a floor.
    const counted = await scoped(queryModel, "search_count", { domain: query.domain }, signal);
    assertActive(signal);
    return { records, ...countResult(counted) };
  }

  /**
   * The count a remote reported, when it is one.
   *
   * A count is a scalar, so the row cap does not bound it; what bounds it is
   * a table that cannot plausibly hold this many rows. Beyond that the remote
   * is not counting, and its answer is not a count.
   */
  function countResult(value: unknown): Pick<ErpReadResult, "count"> {
    if (
      typeof value !== "number" ||
      !Number.isSafeInteger(value) ||
      value < 0 ||
      value > MAX_COUNT
    )
      malformed();
    return { count: value };
  }

  function safeValue(value: unknown, depth = 0): unknown {
    if (depth > 12) malformed();
    if (Array.isArray(value)) {
      if (value.length > 1000) malformed();
      return value.map((item) => safeValue(item, depth + 1));
    }
    if (object(value)) {
      const clean: Record<string, unknown> = {};
      for (const [key, item] of Object.entries(value))
        if (isSafeErpField(key) && !key.includes(".")) clean[key] = safeValue(item, depth + 1);
      return clean;
    }
    return value;
  }

  async function identity(signal?: AbortSignal): Promise<{ userId: number; companyIds: number[] }> {
    assertActive(signal);
    // Do not inject owner context: it would simply echo an unverified company scope.
    const context = await request("res.users", "context_get", {}, signal);
    assertActive(signal);
    if (
      !object(context) ||
      typeof context.uid !== "number" ||
      !Number.isSafeInteger(context.uid) ||
      context.uid < 1
    )
      malformed();
    const userId = context.uid;
    let companyIds: unknown = context.allowed_company_ids;
    if (!Object.prototype.hasOwnProperty.call(context, "allowed_company_ids")) {
      const users = await request(
        "res.users",
        "read",
        { ids: [userId], fields: ["company_ids"] },
        signal,
      );
      assertActive(signal);
      if (
        !Array.isArray(users) ||
        users.length !== 1 ||
        !object(users[0]) ||
        users[0].id !== userId
      )
        malformed();
      companyIds = users[0].company_ids;
    }
    if (!ids(companyIds)) malformed();
    if (!companies.every((company) => companyIds.includes(company)))
      throw new SafeErpError("company_scope_denied", "ERP company scope denied");
    return { userId, companyIds: [...companyIds] };
  }

  // A write value is checked against the field's live type before it is sent:
  // scalars stay scalars, a many2one is one id, an x2many is a replace command.
  function coerceWriteValue(field: ErpField, value: ErpWriteValue): unknown {
    const type = field.type;
    if (type === "many2one") {
      if (value === null || value === false) return false;
      if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return value;
      invalid();
    }
    if (type === "one2many" || type === "many2many") {
      if (
        Array.isArray(value) &&
        value.every((id) => typeof id === "number" && Number.isSafeInteger(id) && id > 0)
      )
        return [6, 0, value];
      invalid();
    }
    if (WRITABLE_SCALARS.has(type)) {
      if (value === null || value === false) return false;
      switch (type) {
        case "integer":
          if (typeof value === "number" && Number.isSafeInteger(value)) return value;
          break;
        case "float":
        case "monetary":
          if (typeof value === "number" && Number.isFinite(value)) return value;
          break;
        case "boolean":
          if (typeof value === "boolean") return value;
          break;
        default:
          if (typeof value === "string") return value;
      }
      invalid();
    }
    invalid();
  }

  async function write(input: ErpWriteQuery, signal?: AbortSignal): Promise<ErpWriteResult> {
    assertActive(signal);
    // The owner's opt-in is the first gate; the key owner's Odoo ACLs are the second.
    if (!allowWrites) throw new SafeErpError("writes_not_enabled", "ERP writes are not enabled");
    const query = parseErpWriteQuery(input);
    if (!query) invalid();
    assertModel(query.model);
    // Re-verify identity and company scope before any change, never trust the proposal.
    await identity(signal);
    assertActive(signal);
    const fields = await describe(query.model, signal);
    assertActive(signal);
    // One record's values, checked against the field's live type. A readonly
    // field is Odoo's alone. A link Odoo derives from another record (the
    // invoice address from the customer) is rejected when sent. A computed
    // scalar is content the reader gave: Odoo derives it only when nothing
    // sets it, and a required one it cannot derive (a lead's title) is refused
    // unless the reader sets it.
    const coerce = (values: Record<string, ErpWriteValue>): Record<string, unknown> => {
      const coerced: Record<string, unknown> = {};
      for (const [name, value] of Object.entries(values)) {
        const field = fields[name];
        if (!field || !Object.prototype.hasOwnProperty.call(fields, name)) invalid();
        if (field.readonly === true) continue;
        if (field.computed === true && !isRequiredScalar(field)) {
          logInfo(
            `ERP write dropped field=${name} required=${field.required === true} type=${field.type}`,
          );
          continue;
        }
        coerced[name] = coerceWriteValue(field, value);
      }
      return coerced;
    };
    if (query.method === "create") {
      // A bulk create is one call: the records land together or not at all.
      const valsList = query.records.map((record) => coerce(record));
      const value = await scoped(query.model, "create", { vals_list: valsList }, signal);
      assertActive(signal);
      if (!Array.isArray(value) || value.length !== valsList.length || !ids(value)) malformed();
      return { ids: [...value] };
    }
    const vals = coerce(query.vals);
    const value = await scoped(query.model, "write", { ids: query.ids, vals }, signal);
    assertActive(signal);
    if (value !== true) malformed();
    return { ids: [...query.ids] };
  }

  return { describe, read, identity, write };
}

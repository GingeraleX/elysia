import { authorErpReadQuery, planErpAction, type ErpQueryAuthor } from "../../../erp/erp-query";
import { erpErrorText } from "../../../erp/erp-error-message";
import { SafeErpError } from "../../../../domain/erp/erp-error";
import type { ErpReadResult } from "../../../../domain/erp/erp-reader";
import { erpWriteSummary } from "../../../../domain/erp/erp-summary";
import { callModel, type JsonCallOptions, type JsonCallResult } from "../../../llm/call-model";
import { answerText, jsonObject } from "../../../llm/model-answer";
import { nothing, type ToolHandler } from "./tool-contract";
import type { ModelEndpoint } from "../../../../domain/inference/model-registry";
import type { TraceRecorder } from "../../../../domain/trace";

/** The model call the author makes, injected so the request shape is testable offline. */
export type SilkodeModelCall = (options: JsonCallOptions) => Promise<JsonCallResult>;

const AUTHOR_SYSTEM = "You author Odoo JSON queries. Reply with only the requested JSON object.";

/**
 * The default query author: the base model shapes one Silkode hop. The prompt
 * rides in a user turn — local chat templates reject a system-only message
 * array, so a user turn must always be present alongside the system one.
 */
export function createSilkodeAuthor(
  endpoint: ModelEndpoint,
  call: SilkodeModelCall = callModel,
  recorder?: TraceRecorder,
  signal?: AbortSignal,
): ErpQueryAuthor {
  return async (prompt) => {
    const result = await call({
      kind: "query_shape",
      endpoint,
      body: {
        model: endpoint.model,
        messages: [
          { role: "system", content: AUTHOR_SYSTEM },
          { role: "user", content: prompt },
        ],
        temperature: 0,
        max_tokens: 1200,
      },
      timeoutMs: 12_000,
      signal,
      recorder,
    });
    return jsonObject(answerText(result.json));
  };
}

export function createSilkodeTool(
  author?: ErpQueryAuthor,
  call: SilkodeModelCall = callModel,
): ToolHandler {
  return async (ctx) => {
    if (!ctx.erp) throw new Error("No permitted Silkode access is configured for this account.");
    const erp = ctx.erp;
    const emitStatus = (text: string) =>
      ctx.emit({
        type: "status",
        id: ctx.queryId,
        user_id: ctx.userId,
        conversation_id: ctx.conversationId,
        query_id: ctx.queryId,
        payload: { text, error: "" },
      });
    // The adapter speaks safe machine codes with English log messages; translate
    // them here so the failure banner, trace and model section read in the
    // reader's language. An abort or a planner fault passes through untouched.
    const adapter = async <T>(work: () => Promise<T>): Promise<T> => {
      try {
        return await work();
      } catch (error) {
        const localized = erpErrorText(error, ctx.messages);
        if (localized) throw new Error(localized, { cause: error });
        throw error;
      }
    };
    const authorFn =
      author ?? createSilkodeAuthor(ctx.baseEndpoint, call, ctx.recorder, ctx.signal);
    const plan = await adapter(() => planErpAction(erp, ctx.searchQuery, authorFn, ctx.signal));
    ctx.signal?.throwIfAborted();

    // An operation Silkode does not offer is not an error. The model also
    // mis-flags a restricted read as unsupported, so the refusal explains the
    // enabled-model restriction generally rather than naming only delete/send/
    // confirm. Answer it deterministically in the user's language: no ⚠️ banner
    // and no model paraphrase to duplicate or mistranslate it.
    if (plan.kind === "unsupported") {
      const refusal = ctx.messages.chat.erpUnsupported;
      return { ...nothing(), toolMessage: refusal, deterministicAnswer: refusal };
    }

    // A read of a model the connection does not expose is unavailable, not an
    // unsupported operation: the reader asked for something legitimate that
    // their owner has not enabled. Say so in their language, without the
    // delete/send/confirm wording and without a failure banner.
    if (plan.kind === "unavailable") {
      const refusal = ctx.messages.chat.erpModelUnavailable;
      return { ...nothing(), toolMessage: refusal, deterministicAnswer: refusal };
    }

    // A write is staged for a human decision, never executed here. The model
    // cannot reach the approval endpoint, so proposing is the most it can do.
    if (plan.kind === "write") {
      if (!ctx.proposeErpWrite)
        throw new Error("Silkode writes require an approved account to propose them.");
      emitStatus(ctx.messages.chat.statusProposingErp);
      const proposal = await ctx.proposeErpWrite({
        connectionId: plan.connection.id,
        query: plan.query,
        summary: erpWriteSummary(plan.query, ctx.messages),
      });
      const toolMessage = ctx.messages.chat.reasoningErpWrite
        .replace("{model}", plan.query.model)
        .replace("{connection}", plan.connection.name)
        .replace("{summary}", proposal.summary);
      emitStatus(ctx.messages.chat.statusWritingResponse);
      // The announcement is the tool's own localized line, streamed verbatim. A
      // model asked to write it could paraphrase it in the wrong language or
      // claim the record already changed; the approval card below carries the
      // proposal's own summary, so the answer only points the reader to it.
      return {
        ...nothing(),
        toolMessage,
        deterministicAnswer: ctx.messages.chat.erpWriteProposed,
      };
    }

    emitStatus(ctx.messages.chat.statusReadingErp);
    let readQuery = plan.query;
    let result: ErpReadResult;
    try {
      result = await adapter(() => plan.connection.reader.read(readQuery, ctx.signal));
    } catch (error) {
      const cause = error instanceof Error ? error.cause : undefined;
      const safe = cause instanceof SafeErpError ? cause : undefined;
      if (safe && (safe.code === "request_failed" || safe.code === "request_timed_out")) {
        // A transient transport failure is retried once with the same query:
        // the query was valid, the wire was not. A second failure ends the hop.
        result = await adapter(() => plan.connection.reader.read(readQuery, ctx.signal));
      } else if (safe && safe.code === "invalid_query") {
        // One repair: an invalid read is re-authored with the adapter's concrete
        // rejection (the offending path) fed back. A second invalid read ends
        // the hop — the walk's own retry budget is the only retry beyond this.
        const schema = await adapter(() =>
          plan.connection.reader.describe(plan.query.model, ctx.signal),
        );
        readQuery = await authorErpReadQuery(
          plan.connection,
          plan.query.model,
          schema,
          ctx.searchQuery,
          authorFn,
          safe.message,
        );
        result = await adapter(() => plan.connection.reader.read(readQuery, ctx.signal));
      } else {
        throw error;
      }
    }
    const source = `${plan.connection.name} / ${readQuery.model}`;
    const envRecords = result.records.map((record, index) => ({
      ...record,
      // Answer and summary read content; raw_details would coerce numbers/relations.
      content: JSON.stringify(record),
      source_filename: source,
      // Do not let the formatter invent a zero for an unreported main value.
      primary_value:
        typeof record.primary_value === "number" || typeof record.primary_value === "string"
          ? record.primary_value
          : "N/A",
      _collection: source,
      _uuid: `silkode:${plan.connection.id}:${readQuery.model}:${typeof record.id === "number" ? record.id : index}`,
    }));
    const total = `${result.countIsLowerBound ? "≥" : ""}${result.count ?? envRecords.length}`;
    // The table fence shows at most ERP_TABLE_ROWS rows; when the read holds
    // more, the caption says how many are shown so a sliced page is not read
    // as the whole result.
    const template =
      result.records.length > ERP_TABLE_ROWS
        ? ctx.messages.chat.reasoningErpReadShown
        : ctx.messages.chat.reasoningErpRead;
    const toolMessage = template
      .replace("{shown}", String(Math.min(result.records.length, ERP_TABLE_ROWS)))
      .replace("{records}", total)
      .replace("{model}", readQuery.model)
      .replace("{connection}", plan.connection.name);
    emitStatus(ctx.messages.chat.statusWritingResponse);
    return {
      ...nothing(),
      envRecords,
      toolMessage,
      // The rows are rendered once, deterministically, as a table fence in the
      // answer itself. A fence is persisted with the turn and re-parsed on
      // reload (a live result frame is not), and the model is never asked to
      // answer a read — so it cannot enumerate the same rows in prose a second
      // time. The brief summary is the tool's own localized line: count + source.
      deterministicAnswer: erpReadAnswer(toolMessage, source, ctx.query, result.records),
    };
  };
}

/** The rows one table fence carries; a longer read is sliced, and the caption says so. */
const ERP_TABLE_ROWS = 50;

/**
 * The answer a Silkode read streams verbatim: a brief summary followed by one
 * table fence.
 *
 * The fence is the durable display mechanism — the same ```display_payload```
 * block the answer model would emit, parsed into a table card live and on
 * reload. Writing it here, instead of asking the model to, is what guarantees
 * the list appears exactly once: a model asked to render a table also tends to
 * enumerate it in prose, and the reader sees the list twice.
 *
 * A read that returned nothing has no table to show, so the answer is the
 * summary alone.
 */
function erpReadAnswer(
  summary: string,
  source: string,
  query: string,
  records: Record<string, unknown>[],
): string {
  const objects = records.slice(0, ERP_TABLE_ROWS).map((record) => ({ ...record }));
  if (objects.length === 0) return summary;
  const payload = {
    type: "table",
    objects,
    metadata: {
      collection_name: source,
      query_text: query,
      return_type: "objects",
      output_type: "original",
    },
  };
  return `${summary}\n\n\`\`\`display_payload\n${JSON.stringify(payload)}\n\`\`\``;
}

export const silkodeTool = createSilkodeTool();

import { peekTreeConfig } from "../../presentation/routes/tree-config";
import { turnSettings } from "../../domain/config/turn-settings";
import {
  buildSystemMessage,
  composeSystemMessage,
  promptSectionSizes,
  withExtras,
  withSummary,
  type AgentPersona,
  type SystemMessageParts,
} from "../../domain/brain/system-message";
import type { EnvRecord } from "../../domain/brain/environment-context";
import { presetSummarises } from "../../domain/graph/preset-options";
import type { FeedbackReplay } from "../../domain/feedback/replay";
import { sanitizeTitle } from "./conversation-title";
import {
  isProcessingMode,
  resolveModelEndpoint,
  type ModelEndpoint,
  type ProcessingMode,
} from "../../domain/inference/model-registry";
import type { StackMode } from "../../infrastructure/inference/runtime/runtime-state";
import { plog, plogSection } from "../../shared/pipeline-logger";
import { enterTenantLogContext } from "../../shared/tenant-log-context";
import { detectLocale } from "../../domain/locales";
import { recordRawCall, resolveRawAuditTtlMs } from "./raw-audit";
import { TurnTraceRecorder } from "../trace/turn-trace";
import type { RawCall } from "../../domain/trace";
import { accounts } from "../../infrastructure/persistence/repositories/account-repository";
import { createQuotaStore } from "../../infrastructure/persistence/repositories/quota-repository";
import { persistTurn } from "./pipeline/persist-stage";
import { armTraversalBudget } from "./pipeline/traversal-budget";
import { defaultFrontendConfig, resolveTreeTimeoutMs } from "../../domain/config/defaults";
import { generateTitle } from "./pipeline/title-stage";
import { loadConversationContext } from "./pipeline/conversation-context";
import { runReflection } from "./pipeline/reflect-stage";
import { selectPriorTurns } from "./pipeline/reflect-selection";
import { priorTurnsFrom } from "../../domain/conversation/prior-turn";
import type { ChatTurnService, TurnOutcome } from "./chat-turn-port";
import type { PresetLookup } from "../presets/preset-resolver";
import type { QuotaStore } from "../../infrastructure/persistence/repositories/quota-repository";
import { resolveTurn } from "./pipeline/resolve-stage";
import { resolveEffectiveMode } from "./pipeline/effective-mode";
import { routeTurn } from "./pipeline/route-stage";
import { nodeDecider, routingEndpoint } from "./pipeline/node-decision";
import { ruleStage } from "./pipeline/rule-stage";
import { runTraversal } from "./pipeline/traversal-stage";
import { runToolStage, traceRetrieval } from "./pipeline/tool-stage";
import type { QueryEmbedder, ToolContext, ToolDispatch } from "./pipeline/tool-stage";
import { streamAnswer } from "./pipeline/answer-stage";
import { summariseRecords } from "./pipeline/summarise-stage";
import { synthesiseFanoutProse } from "./pipeline/fanout-prose";
import { erpReadFailureAnswer, failureSection } from "./pipeline/tool-failure";
import { feedbackReplaySection } from "./pipeline/feedback-replay";
import { pendingWriteSection } from "./pipeline/pending-write-section";
import { decidedWriteSection, DECIDED_WRITE_SECTION_LIMIT } from "./pipeline/decided-write-section";
import type { CallerScope } from "../tenancy/caller-scope";
import { resolveErpAccess, type ErpReaderFactory } from "../erp/erp-access";
import type { ErpProposePort } from "../erp/erp-approval-service";
import { fanoutErpSources } from "../../domain/erp/erp-intent";
import { reasoningText } from "../../domain/graph/graph-model";
import { shouldEscalateToWeb } from "../../domain/web/web-escalation";

/**
 * One chat turn, end to end: intent routing → the flow-view graph/edge protocol
 * → tool execution → streamed answer → title → persistence.
 *
 * This is the domain logic that used to live inline in the `/ws/query` socket
 * handler in `index.ts`. The socket wiring (open/heartbeat/close, JSON framing)
 * stays there; `index.ts` parses the inbound message and delegates here, so the
 * turn can be reasoned about and tested as a service rather than as a closure
 * buried in the route table.
 */

// ── Smart conversation recall helper ────────────────────────────────────────
// Only injects history when the user's query references prior context
// (pronouns, "again", "continue", "that", etc.). Fresh questions get 0 history tokens.
// ─── Chart-building helper ────────────────────────────────────────────────
// Used by the visualize branch in /ws/query.
// Tries to build a BarPayload from arbitrary Weaviate records.
// Strategy 1: if there's a label field + numeric field → plot label→value.
// Strategy 2: count occurrences of a categorical field.
// Returns null when records have no usable fields.

// ─── DocumentPayload mapper ───────────────────────────────────────────────
// Transforms a raw Weaviate record into the DocumentPayload shape that
// DocumentDisplay expects. Works for any collection schema — uses best-effort
// field extraction for title, author, date, content.

/** Everything the turn needs from the socket layer and the process singletons. */
/** A lookup that always answers "no authored preset" — the canonical one runs. */
const NO_AUTHORED_PRESETS: PresetLookup = {
  getPreset: async () => null,
};

export interface ChatTurnDeps {
  caller?: CallerScope;
  erpReaderFactory?: ErpReaderFactory;
  /**
   * Stages an ERP write for human approval. The composition root binds it from
   * the full data layer; a turn only ever proposes through it, never decides.
   * Unset for a guest or a caller whose connection did not opt into writes, so
   * the Silkode tool then refuses to propose rather than executing anything.
   */
  erpApproval?: ErpProposePort;
  /** The live socket, used only to read the client IP for guest quotas. */
  ws: unknown;
  /** JSON-serialising send that swallows writes to a disconnected client. */
  send: (msg: object) => void;
  /** The parsed inbound message (unknown shape). */
  data: Record<string, unknown>;
  weaviateService: ChatTurnService;
  /** Counter store for guests; the repository-backed one by default. */
  quotaStore?: QuotaStore;
  /** Account lookup used by the quota gate; the repository by default. */
  accountStatus?: typeof accounts.findStatusById;
  /**
   * Preset lookup. Presets live in Weaviate behind the raw client, so the
   * caller supplies it. Omitting it means "no authored preset": the canonical
   * graph runs, which is also what happens for a tenant with no presets.
   */
  presetLookup?: PresetLookup;
  /** Stream idle timeout, lowered by tests to reach the cut-short path. */
  streamIdleTimeoutMs?: number;
  /**
   * Query embedder for hybrid retrieval. Omitted in production, where the local
   * sentence-transformer is used; tests inject a stub so an offline turn never
   * loads (or downloads) a model.
   */
  embedQuery?: QueryEmbedder;
  /**
   * Tool handlers for this turn. Omitted in production, where the built-in
   * table runs; a caller that substitutes one tool passes a whole table so the
   * remaining five keep their behaviour.
   */
  toolDispatch?: ToolDispatch;
  /**
   * The process's active processing mode, supplied by the caller that owns the
   * runtime state. A per-message `processing_mode` on the socket wins.
   */
  processingMode?: ProcessingMode;
  /**
   * The active GPU stack mode. Routes intent decisions to the brain endpoint in
   * `big_brain`, where the flash slot is not running.
   */
  stackMode?: StackMode;
  /**
   * How many tools one turn may run.
   *
   * The hop budget of the walk, which bounds a turn that would otherwise keep
   * deciding (upstream bounds its tree with a recursion limit in the same way).
   * The default is the budget the traversal uses; a caller sets it to make a
   * turn's bound explicit.
   */
  hopBudget?: number;
  /**
   * The rating this turn re-runs another turn with.
   *
   * Present only on a re-run: the turn then answers the question again, with
   * the reader's rating in front of the model, and its trace says which turn
   * it re-runs. An ordinary turn carries nothing, and its prompt and trace are
   * exactly what they were before.
   */
  replay?: FeedbackReplay;
  /**
   * The turn's cancellation signal.
   *
   * The socket owns it: a stop frame, or the client disconnecting, aborts it.
   * The turn checks it between stages and hands it to the answer stream, so a
   * stop lands during the work rather than at the end of it.
   */
  signal?: AbortSignal;
}

export async function runChatTurn({
  caller,
  erpReaderFactory,
  erpApproval,
  ws,
  send,
  data,
  weaviateService,
  quotaStore = createQuotaStore(),
  accountStatus = accounts.findStatusById,
  presetLookup = NO_AUTHORED_PRESETS,
  streamIdleTimeoutMs,
  embedQuery,
  toolDispatch,
  processingMode = "cloud",
  stackMode = "conversation",
  hopBudget,
  replay,
  signal,
}: ChatTurnDeps): Promise<TurnOutcome> {
  if (caller && caller.userId !== data.user_id) {
    send({
      type: "error",
      id: data.query_id,
      query_id: data.query_id,
      payload: { error: "tenant_mismatch" },
    });
    return { completed: false };
  }
  // Legacy brain_context path — pre-existing pipeline that pre-fetches
  // Weaviate results client-side and sends them here for system-message building.
  if (Array.isArray(data?.weaviate_results)) {
    const results = data.weaviate_results as EnvRecord[];
    send({
      type: "brain_context",
      status: "success",
      system_message: buildSystemMessage(results),
      record_count: results.length,
    });
    return { completed: false };
  }

  // Standard query path — frontend sends { user_id, query, query_id, conversation_id, ... }
  // Note: no `type` field is set by the frontend — the old `type !== "query"` guard was wrong.
  if (!data?.query) {
    // Not a query message and not a weaviate_results message — ignore
    return { completed: false };
  }

  const {
    user_id,
    conversation_id,
    query_id,
    query,
    collection_names: request_collection_names = [],
    tree_index: treeIdx = 0,
    processing_mode: msgMode,
    locale = "",
  } = data as {
    user_id: string;
    conversation_id: string;
    query_id: string;
    query: string;
    collection_names: string[];
    tree_index?: number;
    processing_mode?: string;
    locale?: string;
  };

  const resolvedTurn = await resolveTurn({
    service: weaviateService,
    ws,
    emit: send,
    userId: user_id,
    conversationId: conversation_id,
    queryId: query_id,
    query,
    locale,
    requestedCollections: request_collection_names,
    quotaStore,
    accountStatus,
  });
  if (!resolvedTurn.admitted) return { completed: false };

  const collection_names: string[] = resolvedTurn.collectionNames;
  const queryStartedAt = resolvedTurn.startedAt;
  const wsMsg = resolvedTurn.messages;
  const uiLocale = detectLocale(locale);

  // ── Resolve LLM endpoints — one per model, provider-aware ───────────
  // resolveModelEndpoint() handles every combination automatically:
  //   - mode=cloud, base=openai, complex=gemini → different URL+key per call
  //   - mode=local, custom API base + optional key → fully respected
  //   - azure per-deployment URL → reads MODEL_API_BASE
  //   - ollama / no-key providers → no key, local URL
  let rawSettings: Record<string, unknown> | undefined;
  // Agent persona (style / description / end goal) — the TS counterpart of
  // the Python tree's Atlas. The Settings config seeds it; the per-chat
  // panel (POST /tree/config) overrides it. /ws/query injects both into
  // the answering prompt via buildSystemMessage.
  let agentPersona: AgentPersona = {};
  // The walk's budget, from the same config read the settings come from. The
  // frontend half used to be discarded here, so the tenant's saved
  // `tree_timeout` bounded nothing. A saved value the write path would refuse
  // is not honoured either: a row that counted seconds ends the walk before it
  // begins (see `resolveTreeTimeoutMs`).
  let treeTimeoutMs = defaultFrontendConfig().tree_timeout;
  // The tenant the turn runs under. Resolved once, here: the raw capture
  // needs it before the first model call goes out.
  let turnTenantId: string | null = null;
  try {
    // Guests carry only a device fingerprint — getUserTenants comes back
    // empty, so fall back to the showcase tenant (resolveTenantForUser), the
    // same tenant /init/tree and /guest/collections use. Without this a
    // guest in local mode hits the dead temp_router default → ECONNREFUSED.
    turnTenantId = await weaviateService.resolveTenantForUser(user_id);
    if (turnTenantId) {
      const configs = await weaviateService.getTenantConfigs(turnTenantId);
      const defaultCfg = configs.find((c: { is_default?: boolean }) => c.is_default) || configs[0];
      if (defaultCfg?.uuid) {
        const loaded = await weaviateService.getTenantConfig(defaultCfg.uuid);
        rawSettings = loaded?.backend?.settings as Record<string, unknown> | undefined;
        if (loaded?.frontend) treeTimeoutMs = resolveTreeTimeoutMs(loaded.frontend.tree_timeout);
        agentPersona = {
          style: loaded?.backend?.style ?? "",
          description: loaded?.backend?.agent_description ?? "",
          endGoal: loaded?.backend?.end_goal ?? "",
        };
      }
    }
  } catch {
    // Config unavailable — resolveModelEndpoint falls back to env / LOCAL_CONFIG
  }
  // The turn's remaining stages log under this tenant's level. Entered once the
  // tenant is known; a turn that resolved none keeps the deployment default.
  enterTenantLogContext(turnTenantId);

  // The mode is the caller's tenant's: the per-message mode wins for an approved
  // account, otherwise the tenant's stored PROCESSING_MODE (the deployment
  // default when it has none). Guests are pinned to cloud regardless.
  const storedMode = rawSettings?.PROCESSING_MODE;
  const tenantMode = isProcessingMode(storedMode) ? storedMode : processingMode;
  const effectiveMode = resolveEffectiveMode(msgMode, tenantMode, resolvedTurn.approved);

  // Per-conversation override from the chat configuration panel — same
  // process, so the tree-config module cache is authoritative.
  const chatConfig = peekTreeConfig(user_id, conversation_id);
  if (chatConfig) {
    agentPersona = {
      style: chatConfig.style ?? agentPersona.style,
      description: chatConfig.agent_description ?? agentPersona.description,
      endGoal: chatConfig.end_goal ?? agentPersona.endGoal,
    };
  }

  // base  = fast/cheap model (decisions, NER, titles, suggestions)
  // complex = high-quality model (query answering, analysis)
  // Every consumer below reads this one object, so a setting the conversation
  // overrides reaches the turn instead of round-tripping through the panel.
  const erp = resolveErpAccess(rawSettings?.ERP, caller, turnTenantId, erpReaderFactory);
  // Bind the proposer to this turn's resolved access and caller. The aliases are
  // const so the narrowing survives into the closure; without an approval
  // service, an access or a caller, the tool cannot propose a write at all.
  const approval = erpApproval;
  const turnCaller = caller;
  const proposeErpWrite: ToolContext["proposeErpWrite"] =
    erp && turnCaller && approval
      ? (input) =>
          approval.propose({
            scope: turnCaller,
            access: erp,
            ...input,
            conversationId: conversation_id,
            queryId: query_id,
          })
      : undefined;
  const settingsWithMode = turnSettings(rawSettings, chatConfig?.settings, effectiveMode);
  delete settingsWithMode.ERP;
  const baseEp: ModelEndpoint = resolveModelEndpoint("base", settingsWithMode);
  const complexEp: ModelEndpoint = resolveModelEndpoint("complex", settingsWithMode);

  plog("QUERY_ENDPOINTS", {
    mode: effectiveMode,
    baseModel: baseEp.model,
    baseProvider: baseEp.provider,
    baseUrl: baseEp.url,
    complexModel: complexEp.model,
    complexProvider: complexEp.provider,
    complexUrl: complexEp.url,
  });

  // ── The turn's trace ─────────────────────────────────────────────────────
  // One recorder per turn: the stages report what they did, and the recorder
  // turns that into the bounded record persisted with the transcript.
  //
  // The raw calls — the verbatim request and response of every model call —
  // go to an ephemeral buffer, and only when this tenant has opted in
  // (`RAW_AUDIT_ENABLED`, off by default). They are never written with the
  // turn: they are too large and too sensitive for the product record.
  const rawScope =
    settingsWithMode.RAW_AUDIT_ENABLED === true && turnTenantId
      ? {
          tenantId: turnTenantId,
          userId: user_id,
          conversationId: conversation_id,
          queryId: query_id,
        }
      : undefined;
  const rawTtlMs = resolveRawAuditTtlMs(settingsWithMode.RAW_AUDIT_TTL_MINUTES);
  const recorder = new TurnTraceRecorder({
    startedAt: queryStartedAt,
    rawEnabled: rawScope !== undefined,
    rawSink: rawScope ? (call: RawCall) => recordRawCall(rawScope, call, rawTtlMs) : undefined,
    // A re-run says which turn it re-runs: the reader has to be able to tell
    // the second answer from the first one.
    ...(replay ? { replay } : {}),
  });

  /**
   * End a cancelled turn that has no answer.
   *
   * `completed` is the only frame that clears the composer's busy flag, so a
   * stop sends one even with nothing to show. The card says why the turn is
   * empty: without it, a stopped turn is indistinguishable from a broken one.
   */
  const stopTurn = (): TurnOutcome => {
    plog("QUERY_STOPPED", { query_id });
    send({
      type: "stopped",
      id: query_id,
      user_id,
      conversation_id,
      query_id,
      payload: { text: wsMsg.chat.stopped },
    });
    send({
      type: "completed",
      id: query_id,
      user_id,
      conversation_id,
      query_id,
      payload: { error: "", trace: recorder.toPersisted() },
    });
    return { completed: false };
  };

  /**
   * End a walk that ran out of time.
   *
   * A fault, not a withdrawal: the reader is told the search took too long
   * rather than being shown an empty turn with no explanation. `completed`
   * follows for the same reason it follows a stop — it is the only frame that
   * frees the composer.
   */
  const treeTimedOut = (): TurnOutcome => {
    plog("TREE_TIMEOUT", { query_id, budget_ms: treeTimeoutMs });
    send({
      type: "tree_timeout_error",
      id: query_id,
      user_id,
      conversation_id,
      query_id,
      payload: { text: wsMsg.chat.treeTimeout, error: "" },
    });
    send({
      type: "completed",
      id: query_id,
      user_id,
      conversation_id,
      query_id,
      payload: { error: "", trace: recorder.toPersisted() },
    });
    return { completed: false };
  };

  const routed = await routeTurn({
    service: weaviateService,
    presetLookup,
    emit: send,
    userId: user_id,
    conversationId: conversation_id,
    queryId: query_id,
    query,
    collectionNames: collection_names,
    locale: uiLocale,
    messages: wsMsg,
    treeIndex: treeIdx,
    requestedPresetId: typeof data.preset_id === "string" ? data.preset_id : null,
    erpAvailable: erp !== undefined,
  });
  const {
    graph: activeGraph,
    presetId: activePresetId,
    edges: turnEdges,
    sendEdge,
    sendThinking,
    searchQuery,
    conversationHistory,
    historyText,
    availableTools,
    webSearch,
  } = routed;

  // ── The traversal ─────────────────────────────────────────────────────
  // The router decides, the tool runs, and the router decides again with what
  // the tool found — until the graph runs out of branches or the hop budget
  // ends the turn. The decision endpoint is the brain's in `big_brain` mode,
  // where the flash slot is not running.
  const decisionEp = routingEndpoint(stackMode, baseEp, complexEp);
  // The tenant's budget, armed for the walk alone: the answer that follows it
  // keeps its own first-byte and idle policy.
  const budget = armTraversalBudget(treeTimeoutMs, signal);
  // An ambiguous listing question gathers from documents and the ERP at once,
  // but only when both sources are configured: with no ERP the turn reads
  // documents alone, with no collections it reads the ERP alone. The gate
  // returns null in either case, and the ordinary walk (with its routing rule)
  // takes over.
  const fanoutTools = fanoutErpSources(query, {
    erpAvailable: erp !== undefined,
    hasCollections: collection_names.length > 0,
  });
  let traversal: Awaited<ReturnType<typeof runTraversal>>;
  try {
    traversal = await runTraversal({
      graph: activeGraph,
      presetId: activePresetId,
      availableTools,
      decide: nodeDecider({
        query,
        history: historyText,
        endpoint: decisionEp,
        hasCollections: collection_names.length > 0,
        webSearch,
        userId: user_id,
        locale: uiLocale,
        recorder,
        signal: budget.signal,
        // The cheap model writes the summary of the router's thinking, whatever
        // model the decision itself went to.
        ...(settingsWithMode.BASE_USE_REASONING === true
          ? { thinking: { summaryEndpoint: baseEp } }
          : {}),
      }),
      runTool: (decision, ruleInputs, fanout) =>
        runToolStage({
          service: weaviateService,
          decision,
          // The rule's inputs reach the tool as they were written: a rule that
          // says what its hop is looking for says so in the tool's own context.
          ...(ruleInputs ? { ruleInputs } : {}),
          // A parallel fan-out branch contributes its answer as a suffix the
          // model's prose is followed by, rather than streaming it verbatim.
          ...(fanout ? { fanout } : {}),
          emit: send,
          sendThinking,
          userId: user_id,
          conversationId: conversation_id,
          queryId: query_id,
          query,
          searchQuery,
          collectionNames: collection_names,
          locale: uiLocale,
          messages: wsMsg,
          // Whether this turn can look on the web: it decides what the
          // corpus's emptiness is worth reporting.
          webSearch: availableTools.includes("web_search"),
          agentPersona,
          complexEndpoint: complexEp,
          // The cheap model writes the shape of the search: the query tool asks it
          // which collections to search, how, and with which filters.
          baseEndpoint: baseEp,
          // The turn's settings, not the tenant's saved ones: the tool stage reads
          // the mode from them, and this turn's mode is the effective one.
          settings: settingsWithMode,
          erp,
          proposeErpWrite,
          embedQuery,
          toolDispatch,
          recorder,
          signal: budget.signal,
        }),
      // The rules decide before the router is asked: a rule that holds sends the
      // walk to its node, and the model is not consulted for that decision.
      rules: ruleStage({
        locale: uiLocale,
        facts: {
          query,
          hasCollections: collection_names.length > 0,
          webSearch,
        },
      }),
      // The second route: a question about the outside world is not in the
      // tenant's documents, so a corpus that found nothing sends the turn to
      // the web rather than to "no documents found". The walk runs the branch
      // only where the graph offers it.
      escalate: (request) =>
        shouldEscalateToWeb({ question: query, tool: request.tool, records: request.records })
          ? { tool: "web_search", reasoning: reasoningText("webEscalation", uiLocale) }
          : undefined,
      sendEdge,
      sendThinking,
      signal: budget.signal,
      // A caller that states the turn's bound states it here; the walk's own
      // budget is the default.
      ...(hopBudget === undefined ? {} : { budget: hopBudget }),
      // The parallel fan-out, when the gate decided one: the walk runs both
      // sources from the root and merges them, with the rule's reason resolved
      // for the reader (the walk holds no locale).
      ...(fanoutTools
        ? { fanout: { tools: fanoutTools, reasoning: reasoningText("ruleFired", uiLocale) } }
        : {}),
    });
  } finally {
    budget.dispose();
  }
  // The walk ran out of time. Checked before the tool-failure exit: a tool that
  // gave up because the deadline aborted it is the deadline's doing, and the
  // reader is told that rather than shown a turn that simply ended.
  if (budget.expired()) return treeTimedOut();
  if (!traversal.completed) return { completed: false };
  // A stop during the walk: nothing was answered, and the question has been
  // withdrawn, so the model is not asked to answer it.
  if (signal?.aborted) return stopTurn();
  // The walk's own record: how many tools it ran, and whether the hop budget
  // ended it. A turn that was cut short and a turn that chose to stop are two
  // different things for the reader.
  recorder.recordTraversal?.({
    hops: traversal.hops,
    budgetHit: traversal.budgetHit,
    // A rule that never fired is not a fact about the turn, so the field is
    // left out rather than filled with a null.
    ...(traversal.ruleFired ? { ruleFired: traversal.ruleFired } : {}),
    // The tools that failed: a reader who cannot see them cannot tell a turn
    // that found nothing from a turn whose search broke.
    ...(traversal.failures.length > 0 ? { failures: traversal.failures } : {}),
  });
  const { decision, envRecords, toolMessage } = traversal;
  // Every ERP read hop failed and nothing else was retrieved: the turn answers
  // deterministically instead of letting the answer model invent rows from the
  // decided-write context. The failure banner still names the concrete error.
  const deterministicAnswer = erpReadFailureAnswer(
    traversal.deterministicAnswer,
    envRecords.length,
    traversal.failures,
    wsMsg,
  );
  // A fan-out shows each source in its own rendering, and nothing else: the
  // reader gets two counters and two tables and has to read them. The lead-in
  // says what the two together amount to, written over the records both
  // branches gathered. A turn that cannot be given one keeps its renderings.
  const fanoutProse =
    traversal.fanout === true && deterministicAnswer !== undefined
      ? await synthesiseFanoutProse({
          endpoint: baseEp,
          records: envRecords,
          question: query,
          locale: uiLocale,
          recorder,
          signal,
        })
      : { prose: "", called: false, failed: false };
  if (fanoutProse.called) {
    plog("FANOUT_PROSE_WRITTEN", { query_id, chars: fanoutProse.prose.length });
  }
  // A turn that could not be given its lead-in says so above its renderings:
  // the records are still there, and the reader is told that what they are
  // looking at is not the reading the question asked for. A branch the model
  // could not reach at all is the same fault and carries the same notice.
  const modelFailed =
    fanoutProse.failed ||
    traversal.failures.some((failure) => failure.error === wsMsg.chat.modelBusy);
  const notice = modelFailed ? wsMsg.chat.modelBusy : "";
  // A deterministic answer that already carries the notice has told the
  // reader; the notice is not said twice.
  const alreadyTold =
    deterministicAnswer !== undefined && deterministicAnswer.includes(wsMsg.chat.modelBusy);
  const streamedAnswer =
    deterministicAnswer === undefined
      ? undefined
      : [alreadyTold ? "" : notice, fanoutProse.prose, deterministicAnswer]
          .filter((part) => part !== "")
          .join("\n\n");
  // The prompt the tools contributed, written once over every context.
  const systemParts = composeSystemMessage(traversal.systemParts);

  // ── The summary of the retrieved records ─────────────────────────────────
  // The documents the walk found, read by the cheap model and written down for
  // the answer to read as well. The records stay in the prompt: the summary is
  // added to them, so the answer can still cite what it was written from.
  //
  // A preset that does not want the summary says so in its options, and the
  // turn then reads the records alone. A tool that wrote its own answer needs
  // no summary either: the summary feeds the answer model, and there is none.
  const summary =
    presetSummarises(activeGraph) && deterministicAnswer === undefined
      ? await summariseRecords({ endpoint: baseEp, records: envRecords, recorder, signal })
      : { summary: "", called: false };
  if (summary.called) {
    plog("QUERY_SUMMARISED", { query_id, chars: summary.summary.length });
  }

  // A follow-up about a recent change ("revert", "should I cancel?") is about a
  // live proposal, not the knowledge base. Read the caller's own pending writes
  // — scoped to their resolved tenant — so the answer is grounded in real state
  // instead of an empty document search. A guest has no tenant and reads none.
  const pendingWrites = turnTenantId
    ? await weaviateService.listPendingWrites(turnTenantId, user_id)
    : [];

  // A follow-up about a change the caller already decided ("did it work?", "what
  // did you create?") is about a real outcome, not the knowledge base. Read the
  // caller's own decided writes so the answer is grounded in what was executed,
  // discarded or failed — instead of repeating a stale earlier turn. A guest has
  // no tenant and reads none.
  const decidedWrites = turnTenantId
    ? await weaviateService.listDecidedWrites(turnTenantId, user_id, DECIDED_WRITE_SECTION_LIMIT)
    : [];

  // A tool that failed is part of what the model has to answer with: without
  // it, a broken search is answered as though the knowledge base was empty.
  // And a re-run has to know what the reader thought of the previous answer —
  // without that, it would answer the same question the same way.
  const promptParts: SystemMessageParts = withExtras(
    withSummary(systemParts, summary.summary),
    failureSection(traversal.failures, wsMsg),
    feedbackReplaySection(replay, wsMsg),
    pendingWriteSection(pendingWrites, wsMsg),
    decidedWriteSection(decidedWrites, wsMsg),
  );
  const systemMessage = promptParts.text;
  const promptSections = promptSectionSizes(promptParts);

  const answer = await streamAnswer({
    emit: send,
    userId: user_id,
    conversationId: conversation_id,
    queryId: query_id,
    query,
    systemMessage,
    // The prompt's anatomy — how big each section was — so the trace can show
    // what the prompt was made of without carrying the prompt itself.
    promptSections,
    conversationHistory,
    locale: uiLocale,
    decision,
    complexEndpoint: complexEp,
    // The cheap model writes the summary of the answer model's thinking.
    baseEndpoint: baseEp,
    // Thinking capture is opt-in: it costs tokens and latency, and the raw
    // chain can hold the tenant's own documents.
    useReasoning: settingsWithMode.COMPLEX_USE_REASONING === true,
    messages: wsMsg,
    envRecords,
    // A tool that wrote its own answer: stream it verbatim, no answer model.
    ...(streamedAnswer !== undefined ? { deterministicAnswer: streamedAnswer } : {}),
    streamIdleTimeoutMs,
    signal,
    recorder,
    // What failed during the walk: the answer says so rather than pretending
    // the turn found nothing.
    failures: traversal.failures,
  });
  if (!answer.completed) {
    return answer.stopped ? stopTurn() : { completed: false };
  }
  const answeredAt = Date.now();
  const fullResponse = answer.fullResponse;

  // The traversal is already complete: the graph was emitted once up front
  // and every hop went out as an `edge` before the answer streamed, so there
  // is no retrospective final graph or tree_update to send here.

  // The conversation as it stood before this turn: the title it already has,
  // and the turns that came before. Both the naming and the reflection read
  // it, so it is read once, here.
  const conversation = await loadConversationContext(weaviateService, user_id, conversation_id);

  // ── The reflection ───────────────────────────────────────────────────────
  // One look back at the answer before it is filed: does it contradict what
  // the conversation already established? It costs one model call per turn,
  // so the tenant turns it on — and when it is off, nothing here runs.
  //
  // It never replaces the answer. The reader saw one answer streamed, and
  // that is the answer that was filed; a better one is offered beside it.
  const retrievedTitles = traceRetrieval(envRecords, traversal.webResults).sources.map(
    (source) => source.title,
  );
  const reflection =
    settingsWithMode.REFLECTION_ENABLED === true && deterministicAnswer === undefined
      ? await runReflection({
          // The cheap model judges; the capable one wrote the answer.
          endpoint: baseEp,
          query,
          answer: fullResponse,
          sources: retrievedTitles,
          priorTurns: selectPriorTurns(
            { sources: retrievedTitles },
            priorTurnsFrom(conversation.previousTurns),
          ),
          recorder,
          signal,
        })
      : null;
  if (reflection) {
    plog("QUERY_REFLECTED", {
      query_id,
      verdict: reflection.verdict,
      issues: reflection.issues.length,
      revised: reflection.revised_answer !== undefined,
    });
  }

  const { title: conversationTitle } = await generateTitle({
    userId: user_id,
    conversationId: conversation_id,
    queryId: query_id,
    query,
    answer: fullResponse,
    locale: uiLocale,
    storedTitle: conversation.title,
    previousTurns: conversation.previousTurns,
    baseEndpoint: baseEp,
    complexEndpoint: complexEp,
    send,
    recorder,
    signal,
  });

  // One recording of the turn, read once: it is both what the turn stores and
  // what the reader is told. The panel explains a turn from its trace, so
  // persisting it alone left the explanation waiting for a reload — the answer
  // was on screen and the panel still said the turn was running.
  const trace = recorder.toPersisted();
  await persistTurn({
    service: weaviateService,
    userId: user_id,
    conversationId: conversation_id,
    queryId: query_id,
    query,
    answer: fullResponse,
    previousTurns: conversation.previousTurns,
    startedAt: queryStartedAt,
    answeredAt,
    tool: decision.tool,
    leafId: traversal.answeredNodeId ?? decision.tool,
    toolMessage,
    reasoning: traversal.reasoning,
    graph: activeGraph,
    edges: turnEdges,
    presetId: activePresetId,
    baseModel: baseEp.model,
    complexModel: complexEp.model,
    collections: collection_names,
    title: conversationTitle || sanitizeTitle("", query),
    trace,
  });
  send({
    type: "completed",
    id: query_id,
    user_id,
    conversation_id,
    query_id,
    payload: { error: "", trace },
  });
  plogSection("CHAT QUERY COMPLETE");
  plog("QUERY_DONE", {
    query_id,
    tool: decision.tool,
    contextRecords: envRecords.length,
    collections: collection_names.join(", ") || "(none)",
    responseLen: fullResponse.length,
  });
  // The answer comes back through the outcome as well as through the frames:
  // a caller that is not watching a stream — the re-run — reads it here.
  return { completed: true, answer: fullResponse };
}

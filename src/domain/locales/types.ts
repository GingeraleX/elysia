/**
 * Shared message types for backend i18n.
 *
 * `Locale` is the contract's tuple, shared with the frontend: adding a language
 * to `@enviria/contracts/locale` is now a compile error here (the `translations`
 * map is a `Record<Locale, Messages>`) *and* in the client's own message map,
 * where before the two unions were independent and could drift.
 *
 * To add a language: add the code to the contract tuple, create `<lang>.ts` here,
 * and register it in `index.ts`.
 */

export type { Locale } from "@enviria/contracts/locale";

import type { ToolName } from "../graph/tool-registry";
import type { ErpErrorCode } from "../erp/erp-error";
import type { ErpKind } from "../erp/erp-intent";

export interface Messages {
  auth: {
    emailPasswordRequired: string;
    passwordTooShort: string;
    passwordMustContainLettersAndNumbers: string;
    userAlreadyExists: string;
    registrationSuccessful: string;
    registrationFailed: string;
    invalidEmailOrPassword: string;
    loginFailed: string;
    userHasNoTenants: string;
    /** Shown after registering when the account still needs OWNER approval. */
    registrationPending: string;
    /** Shown after registering through an invite link — the tenant admin approves. */
    registrationPendingInvite: string;
    /** An invite token that is unknown, expired, revoked or already used. */
    inviteInvalid: string;
    /** Shown at login while `User.status` is PENDING or REJECTED. */
    accountPending: string;
    /** Shown at login when `User.status` is REJECTED. */
    accountRejected: string;
  };
  validation: {
    missingRequiredFields: string;
    missingTenantId: string;
    missingUserId: string;
    missingCollectionName: string;
    invalidJson: string;
  };
  tenant: {
    couldNotResolve: string;
  };
  apiKeys: {
    geminiRequired: string;
    /** Names the keys the selected cloud providers/embedder actually require. `{keys}` is filled by the caller. */
    cloudKeysRequired: string;
  };
  ocr: {
    visionModelNotRunning: string;
  };
  collections: {
    collectionNameRequired: string;
  };
  /** Chat pipeline (/ws/query + suggestions) — statuses, errors and LLM prompts */
  chat: {
    /** A requested graph preset was rejected; the canonical graph ran instead. */
    presetUnavailable: string;
    statusThinking: string;
    statusReadingErp: string;
    reasoningErpRead: string;
    /** Caption when the table fence shows fewer rows than the read returned. */
    reasoningErpReadShown: string;
    /**
     * The answer to a read that brought no rows: a count, or a match that found
     * nothing. `generic` names the model instead of a kind, for a model with
     * no everyday name.
     */
    erpCount: Record<ErpKind | "generic", string>;
    statusProposingErp: string;
    reasoningErpWrite: string;
    /** Deterministic refusal for an operation Silkode does not offer (delete/send/confirm, or a read the model mis-flags as unsupported). */
    erpUnsupported: string;
    /** Deterministic refusal for a read of a model the connection does not expose. */
    erpModelUnavailable: string;
    /** Deterministic ask for a required link a create is missing. `{fields}` is filled by the caller. */
    erpNeedsInput: string;
    /** Deterministic announcement that a write was staged for the approval card. */
    erpWriteProposed: string;
    /** Deterministic answer when every ERP read hop failed and nothing was retrieved. */
    erpReadFailed: string;
    /** Deterministic proposal labels, built from the write query in the reader's language. */
    erpSummaryCreate: string;
    erpSummaryCreateNamed: string;
    /** A bulk create: several records at once. */
    erpSummaryCreateMany: string;
    erpSummaryUpdate: string;
    /** A bulk edit: several records at once. */
    erpSummaryUpdateMany: string;
    erpSummaryUndo: string;
    /** Model-facing context: proposals awaiting the user's approval-card decision. */
    erpPendingContext: string;
    /** Model-facing context: proposals the user already decided, and their outcomes. */
    erpDecidedContext: string;
    /** Reader-facing words for each safe adapter failure code, in their language. */
    erpErrors: Record<ErpErrorCode, string>;
    statusWritingResponse: string;
    statusAggregating: string;
    statusVisualizing: string;
    statusRetrieving: string;
    statusQuerying: string;
    /** Recall tool running — the conversation is the source, nothing is searched. */
    statusRecalling: string;
    /** Web search tool running (globe toggle in the composer). */
    statusSearchingWeb: string;
    userIdQueryRequired: string;
    /** `{provider}` is filled by the caller. */
    missingApiKey: string;
    /** `{collection}` and `{error}` are filled by the caller. */
    searchFailed: string;
    /** `{records}` is filled by the caller. */
    reasoningAggregated: string;
    /** `{turns}` is filled by the caller. */
    reasoningRecalled: string;
    /** `{records}` and `{collections}` are filled by the caller. */
    reasoningVisualized: string;
    /** `{records}` and `{type}` are filled by the caller. */
    reasoningRetrievedAs: string;
    /** `{records}` and `{collections}` are filled by the caller. */
    reasoningRetrieved: string;
    /** `{query}` and `{results}` are filled by the caller. */
    reasoningWebSearched: string;
    /** `{query}` is filled by the caller. */
    reasoningWebNone: string;
    /** `{error}` is filled by the caller. */
    webSearchFailed: string;
    /** `{collections}` is filled by the caller. */
    suggestionInsights: string;
    suggestionSummarize: string;
    suggestionTrends: string;
    suggestionHelp: string;
    suggestionOverview: string;
    suggestionAnalysis: string;
    /** Appended to LLM prompts — `{language}` is the native language name. */
    respondInLanguage: string;
    /** Guest daily message cap reached — `{limit}` and `{resets}` are filled by the caller. */
    guestLimitReached: string;
    /** Guest tried to run the document-ingestion pipeline. */
    guestIngestionBlocked: string;
    /** The ingestion pipeline failed — `{error}` is filled by the caller. */
    ingestionFailed: string;
    /** LLM call hit the connect/idle timeout before producing anything. */
    modelTimedOut: string;
    /**
     * The model could not be reached, so the turn is incomplete.
     *
     * Plain words for the reader: the local model is busy, the GPU is with
     * another job, and asking again will do. It also carries the turn's own
     * signal — a failure that says exactly this is a failure of the model, not
     * of the tool.
     */
    modelBusy: string;
    /** Appended to the answer when the LLM stalled mid-stream. */
    streamCutShort: string;
    /**
     * A tool failed during the turn.
     *
     * `{tool}` and `{error}` are filled by the caller: the tool's name in the
     * reader's language and the words the tool used when it broke.
     */
    /**
     * The reader stopped the turn.
     *
     * Used twice: as the note appended to a partial answer, and as the whole of
     * the card shown when the stop landed before any answer existed.
     */
    stopped: string;
    /**
     * The walk ran out of the tenant's `tree_timeout`.
     *
     * A fault, not a withdrawal: the search took too long and nothing was
     * answered, so the reader is told why the turn is empty.
     */
    treeTimeout: string;
    toolFailed: string;
    /**
     * The reader found the previous answer good, and the turn is answering
     * again: keep what was right about it.
     */
    feedbackReplayedPositive: string;
    /**
     * The reader found the previous answer bad, and the turn is answering
     * again: fix what was wrong with it.
     */
    feedbackReplayedNegative: string;
  };
  /**
   * Flow-view graph protocol — localized node labels plus the routing-decision
   * reasoning carried on traversal edges. Keys in `tools`/`reasoning` are stable
   * machine ids (they match ToolRegistry's ToolName and the router's fast paths),
   * never shown to the user; only the resolved strings are. This is the single
   * source the graph service and the intent router read, so a node label or a
   * decision reason is translated in exactly one place per locale.
   */
  graph: {
    /** Root decision node label. */
    root: string;
    /** Suffix for a tool's answer leaf: rendered as "{label} {answerSuffix}". */
    answerSuffix: string;
    /** Per-tool node labels; every tool in the registry has one. */
    tools: Record<ToolName, string>;
    /** Routing-decision reasoning (replaces the router's hardcoded English). */
    reasoning: {
      aggregateKeyword: string;
      visualizeKeyword: string;
      tableRequest: string;
      ticketRetrieval: string;
      productRetrieval: string;
      documentRetrieval: string;
      threadRetrieval: string;
      messageRetrieval: string;
      noCollections: string;
      identityGreeting: string;
      conversationalMeta: string;
      explicitWeb: string;
      /** The router proposed the web and the gate refused the branch. */
      webNotRequested: string;
      /** The documents had nothing about it — the turn looked on the web. */
      webEscalation: string;
      internalBusinessData: string;
      recoveredNonJson: string;
      conversationRecall: string;
      /** A rule decided the hop, so the model was never asked. */
      ruleFired: string;
      fallbackDocuments: string;
      fallbackDefault: string;
    };
  };
  /**
   * The context a web search hands the model.
   *
   * Model-facing, and written in the reader's language: a model mirrors the
   * language of its context, so an English context in an Italian turn comes
   * back as an English answer.
   */
  web: {
    /** The heading the pages come under. */
    heading: string;
    /** `{query}` is the query the pages were retrieved for. */
    retrievedFor: string;
    /** The sentence that says the search returned nothing. */
    noResults: string;
    /** The heading of the instructions that come with the pages. */
    instructionsHeading: string;
    /** The instructions that come with the pages. */
    instructions: string[];
    /** The instructions that come with no pages at all. */
    emptyInstructions: string[];
    /** `{language}` is the language the answer must be written in. */
    answerIn: string;
  };
  /**
   * The chart a reader asked for: the sentence under its title.
   *
   * The backend writes that sentence — the chart is persisted with the turn —
   * so it is written in the reader's language, like every other word the
   * pipeline shows. The placeholders name the fields of the chart: the measure
   * drawn, the axis it is drawn against, and the collection it was read from.
   */
  chart: {
    /** `{value}` by `{label}` from `{collection}` — the measure and its axis. */
    measureByLabel: string;
    /** Count by `{label}` from `{collection}` — the records counted per label. */
    countByLabel: string;
  };
  /** Super-admin user & role management (/admin/users*) */
  users: {
    ownerOnly: string;
    userNotFound: string;
    invalidRole: string;
    /** Attempt to grant OWNER to an email outside the super-admin allowlist. */
    ownerAllowlistOnly: string;
    /** Attempt to change the role of an allowlisted super-admin account. */
    superAdminRoleFixed: string;
    selfRoleChange: string;
    roleUpdated: string;
    statusUpdated: string;
    invalidStatus: string;
    /** Target account is not a member of the acting admin's tenant. */
    notYourMember: string;
    /** Target is an ADMIN/OWNER — the tenant Access page manages USER rows only. */
    memberRoleFixed: string;
    /** The acting admin named their own account. */
    selfTarget: string;
    memberRemoved: string;
  };
  /**
   * Raw-turn audit. Served over an authenticated REST endpoint, never through
   * the socket or a saved transcript, and never persisted.
   */
  audit: {
    /** No verified session, or a caller-supplied id — never authorizes. */
    signInRequired: string;
    /** Account exists but is PENDING/REJECTED. */
    notApproved: string;
    /** Account carries no tenant, so nothing can be scoped. */
    noTenant: string;
    /** Requested tenant is not the caller's. */
    tenantMismatch: string;
    /** The tenant has not opted in. */
    disabled: string;
    /** Buffered turn is gone: never recorded, or older than the TTL. */
    expired: string;
  };
  /**
   * Tenant-authored flow graph presets. Served over authenticated REST routes;
   * denied actions resolve through these messages.
   */
  presets: {
    /** Name of the synthesised preset built from ToolRegistry. */
    canonicalName: string;
    signInRequired: string;
    notApproved: string;
    tenantMismatch: string;
    roleRequired: string;
    defaultOnly: string;
    notFound: string;
    invalid: string;
    nameRequired: string;
    readOnly: string;
  };
}

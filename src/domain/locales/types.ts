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
    statusWritingResponse: string;
    statusAggregating: string;
    statusVisualizing: string;
    statusRetrieving: string;
    statusQuerying: string;
    /** Web search tool running (globe toggle in the composer). */
    statusSearchingWeb: string;
    userIdQueryRequired: string;
    /** `{provider}` is filled by the caller. */
    missingApiKey: string;
    /** `{collection}` and `{error}` are filled by the caller. */
    searchFailed: string;
    /** `{records}` is filled by the caller. */
    reasoningAggregated: string;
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
    /** LLM call hit the connect/idle timeout before producing anything. */
    modelTimedOut: string;
    /** Appended to the answer when the LLM stalled mid-stream. */
    streamCutShort: string;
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
    /** Per-tool node labels; keys match ToolRegistry's ToolName. */
    tools: {
      text_response: string;
      query: string;
      aggregate: string;
      visualize: string;
      retrieve_structured: string;
      web_search: string;
    };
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
      internalBusinessData: string;
      recoveredNonJson: string;
      fallbackDocuments: string;
      fallbackDefault: string;
    };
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

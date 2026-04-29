import type { Messages } from "./types";

const en: Messages = {
  auth: {
    emailPasswordRequired: "Email and password are required",
    passwordTooShort: "Password must be at least 6 characters",
    passwordMustContainLettersAndNumbers: "Password must contain both letters and numbers",
    userAlreadyExists: "User already exists with this email",
    registrationSuccessful: "User registered successfully",
    registrationFailed: "Registration failed. Please try again.",
    invalidEmailOrPassword: "Invalid email or password",
    loginFailed: "Login failed. Please try again.",
    userHasNoTenants: "User has no tenants",
    registrationPending: "Account created. A super-admin must approve it before you can sign in.",
    accountPending: "This account is awaiting super-admin approval.",
    accountRejected:
      "This account was not approved. Contact the administrator if you believe this is a mistake.",
  },
  validation: {
    missingRequiredFields: "Missing required fields",
    missingTenantId: "Missing tenant_id",
    missingUserId: "Missing user_id",
    missingCollectionName: "Missing collection_name",
    invalidJson: "Invalid JSON",
  },
  tenant: {
    couldNotResolve:
      "Could not resolve your tenant. Please ensure your account is fully initialized and try again.",
  },
  apiKeys: {
    geminiRequired:
      "Cloud mode requires a Gemini API key. Please add your gemini_api_key in Settings → API Keys, or switch to Local mode.",
    cloudKeysRequired:
      "Cloud mode needs these API key(s): {keys}. Add them in Settings → API Keys, or switch to Local mode.",
  },
  ocr: {
    visionModelNotRunning:
      "⚠ Vision model (OCR slot) is not running. Image/PDF extraction quality will be reduced. Switch to Ingest or Brain mode in Settings for best results.",
  },
  collections: {
    collectionNameRequired: "collection_name is required",
  },
  chat: {
    /** Shown in the trace when a requested preset was rejected and canonical ran. */
    presetUnavailable: "That preset is unavailable — using the default graph.",
    statusThinking: "Thinking…",
    statusWritingResponse: "Writing response…",
    statusAggregating: "Aggregating…",
    statusVisualizing: "Visualizing…",
    statusRetrieving: "Retrieving…",
    statusQuerying: "Querying…",
    statusSearchingWeb: "Searching the web…",
    userIdQueryRequired: "user_id and query are required",
    missingApiKey:
      "No API key configured for provider **{provider}**.\n\nGo to **Settings → AI Configuration** to add your API key, then try again.",
    searchFailed: '⚠ Search failed for collection "{collection}": {error}',
    reasoningAggregated: "Aggregated {records} record(s).",
    reasoningVisualized: "Visualized {records} record(s) from {collections} collection(s).",
    reasoningRetrievedAs: "Retrieved {records} record(s) as {type}.",
    reasoningRetrieved: "Retrieved {records} record(s) from {collections} collection(s).",
    reasoningWebSearched: "Searched the web for “{query}” — {results} result(s).",
    reasoningWebNone: "Searched the web for “{query}” — no results.",
    webSearchFailed: "⚠ Web search failed: {error}",
    suggestionInsights: "What are the key insights from {collections}?",
    suggestionSummarize: "Can you summarize the most important data points?",
    suggestionTrends: "What trends can you identify in this dataset?",
    suggestionHelp: "What can you help me with?",
    suggestionOverview: "Can you show me an overview of the available data?",
    suggestionAnalysis: "What kind of analysis can you perform?",
    respondInLanguage: "Respond in {language}.",
    guestLimitReached:
      "You have used all {limit} guest messages for today. It resets at {resets} (UTC). Create an account to continue.",
    guestIngestionBlocked:
      "Document ingestion requires an approved account. You can still chat as a guest.",
    modelTimedOut: "The model did not respond in time. Please try again.",
    streamCutShort: "The model stopped responding in time, so this answer may be incomplete.",
  },
  graph: {
    root: "Root",
    answerSuffix: "answer",
    tools: {
      text_response: "Text Response",
      query: "Search Documents",
      aggregate: "Aggregate",
      visualize: "Visualize",
      retrieve_structured: "Retrieve Structured",
      web_search: "Web Search",
    },
    reasoning: {
      aggregateKeyword: "Aggregation keyword detected.",
      visualizeKeyword: "Visualization keyword detected.",
      tableRequest: "Table/list request detected.",
      ticketRetrieval: "Ticket/issue retrieval detected.",
      productRetrieval: "Product/ecommerce retrieval detected.",
      documentRetrieval: "Document retrieval detected.",
      threadRetrieval: "Thread/conversation retrieval detected.",
      messageRetrieval: "Individual message retrieval detected.",
      noCollections: "No collections selected — answering directly.",
      identityGreeting: "Identity or greeting — no retrieval needed.",
      conversationalMeta: "Conversational or meta request — no retrieval needed.",
      explicitWeb: "Explicit internet request.",
      internalBusinessData: "Business data question — searching the knowledge base.",
      recoveredNonJson: "Recovered from a non-JSON routing answer.",
      fallbackDocuments: "Fallback — routing model unavailable; searching the knowledge base.",
      fallbackDefault: "Fallback — routing model unavailable.",
    },
  },
  audit: {
    signInRequired: "Raw audit is only available to signed-in, approved accounts.",
    notApproved: "Raw audit is only available to approved accounts.",
    noTenant: "This account is not attached to a tenant.",
    tenantMismatch: "Forbidden — raw audit is scoped to your own tenant.",
    disabled: "Raw audit is disabled for this tenant.",
    expired:
      "No raw audit is available for this turn. Raw audits expire 30 minutes after the turn.",
  },
  presets: {
    canonicalName: "Default (all tools)",
    signInRequired: "Sign in to use presets.",
    notApproved: "Your account is waiting for approval.",
    tenantMismatch: "Forbidden — that preset belongs to another tenant.",
    roleRequired: "Only an OWNER or a tenant ADMIN can change presets.",
    defaultOnly: "Guests can use the tenant default preset only.",
    notFound: "Preset not found.",
    invalid: "The preset graph is invalid.",
    nameRequired: "A preset name is required.",
    readOnly: "The canonical preset cannot be modified.",
  },
  users: {
    ownerOnly: "Forbidden — this endpoint requires the OWNER role.",
    userNotFound: "User not found.",
    invalidRole: "Invalid role. Allowed roles: USER, ADMIN, OWNER.",
    ownerAllowlistOnly:
      "The OWNER role can only be assigned to super-admin allowlisted accounts (OWNER_EMAILS).",
    superAdminRoleFixed:
      "This account is on the super-admin allowlist — its OWNER role cannot be changed.",
    selfRoleChange: "You cannot change your own role.",
    roleUpdated: "Role updated.",
    statusUpdated: "Account status updated.",
    invalidStatus: "Invalid status. Use APPROVED, PENDING or REJECTED.",
  },
};

export default en;

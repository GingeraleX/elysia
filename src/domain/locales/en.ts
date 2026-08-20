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
    registrationPending:
      "Account created. An administrator has to approve it before you can sign in.",
    registrationPendingInvite:
      "Account created. The workspace admin must approve it before you can sign in.",
    inviteInvalid:
      "This invite link is invalid, expired or already used. Ask the workspace admin for a new one.",
    accountPending: "This account is waiting for approval.",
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
    statusReadingErp: "Reading Silkode records…",
    reasoningErpRead: "{records} results from {model} in {connection}.",
    reasoningErpReadShown: "Showing {shown} of {records} results from {model} in {connection}.",
    erpCount: {
      partners: "The number of customers in {connection} is {records}.",
      leads: "The number of leads in {connection} is {records}.",
      orders: "The number of orders in {connection} is {records}.",
      invoices: "The number of invoices in {connection} is {records}.",
      products: "The number of products in {connection} is {records}.",
      generic: "The number of {model} records in {connection} is {records}.",
    },
    statusProposingErp: "Preparing a Silkode write for approval…",
    reasoningErpWrite: "Prepared a write to {model} in {connection} for approval: {summary}",
    erpUnsupported:
      "I can't carry out that operation in Silkode — it only supports reads and approved create/edit writes, and only for the models your owner has enabled. To remove a record, archive it with an edit (for example, mark it inactive), or delete it directly in your CRM.",
    erpModelUnavailable:
      "That Silkode model isn't available on your connection. I can only read or propose changes for the models your owner has enabled. Ask about a permitted model, or have an owner enable this one in the ERP settings.",
    erpNeedsInput:
      "To prepare this change I still need: {fields}. Tell me the value (for a customer or another linked record, its name) and ask again.",
    erpWriteProposed:
      "I've prepared this change in Silkode. It hasn't been executed yet — approve it in the approval card below to run it, or cancel it there.",
    erpReadFailed:
      "I couldn't read any data from Silkode for this request, so there are no records to show. The error below explains what went wrong — try rephrasing the question or asking about other fields.",
    erpSummaryCreate: "Create {model}",
    erpSummaryCreateNamed: "Create {model} '{name}'",
    erpSummaryCreateMany: "Create {count} records in {model}",
    erpSummaryUpdate: "Update {model} {ids} ({fields})",
    erpSummaryUpdateMany: "Update {count} records in {model} ({fields})",
    erpSummaryUndo: "Undo: {summary}",
    erpDecidedContext:
      "The user has already decided some Silkode write proposals; the outcomes are listed below (executed = the change was applied, discarded = nothing was written, failed = the change could not be applied). These are past decisions, not pending ones. When the user asks about a recent change, answer from these outcomes and from live ERP reads, not from earlier conversation turns. You cannot approve, cancel, execute or revert them yourself.",
    erpPendingContext:
      "The user has Silkode write proposals waiting for their decision in the approval card; none has been executed yet. You cannot approve, cancel or execute them yourself. If the user asks to undo, revert or cancel a recent change, refer to these proposals: a pending one can be cancelled in the approval card, while an already-executed change must be reverted manually in the CRM.",
    erpErrors: {
      invalid_query: "the ERP query was not valid",
      invalid_response: "the ERP returned an unreadable response",
      invalid_connection: "the ERP connection is not configured correctly",
      endpoint_denied: "the ERP endpoint is not allowed",
      request_failed: "the ERP request failed",
      request_timed_out: "the ERP request timed out",
      redirect_refused: "the ERP endpoint redirected the request",
      access_denied: "the ERP denied access to this record",
      response_too_large: "the ERP response was too large",
      company_scope_denied: "the ERP company scope does not permit this",
      writes_not_enabled: "ERP writes are not enabled for this connection",
      cancelled: "the ERP request was cancelled",
    },
    statusThinking: "Thinking…",
    statusWritingResponse: "Writing response…",
    statusAggregating: "Aggregating…",
    statusVisualizing: "Visualizing…",
    statusRetrieving: "Retrieving…",
    statusQuerying: "Querying…",
    statusRecalling: "Recalling the conversation…",
    statusSearchingWeb: "Searching the web…",
    userIdQueryRequired: "user_id and query are required",
    missingApiKey:
      "No API key configured for provider **{provider}**.\n\nGo to **Settings → AI Configuration** to add your API key, then try again.",
    searchFailed: '⚠ Search failed for collection "{collection}": {error}',
    reasoningAggregated: "Aggregated {records} record(s).",
    reasoningRecalled: "Recalled {turns} earlier turn(s).",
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
    ingestionFailed: "The document could not be added to the collection: {error}",
    modelBusy:
      "The AI is busy right now, so this answer is incomplete. Please try again in a moment.",
    modelTimedOut: "The model did not respond in time. Please try again.",
    streamCutShort: "The model stopped responding in time, so this answer may be incomplete.",
    stopped: "This response was stopped before it finished.",
    treeTimeout: "The search took too long and was stopped. Try a narrower question.",
    toolFailed: "{tool} failed: {error}",
    feedbackReplayedPositive:
      "The reader found the previous answer helpful. Keep what was right about it.",
    feedbackReplayedNegative:
      "The reader found the previous answer unhelpful. Correct what was wrong with it.",
  },
  graph: {
    root: "Root",
    answerSuffix: "answer",
    tools: {
      text_response: "Text Response",
      recall: "Recall Conversation",
      query: "Search Documents",
      aggregate: "Aggregate",
      visualize: "Visualize",
      retrieve_structured: "Retrieve Structured",
      silkode: "Silkode ERP / CRM",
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
      webNotRequested: "The question did not ask for the internet — searching the documents.",
      webEscalation: "The documents had nothing about it — the turn looked on the web.",
      internalBusinessData: "Business data question — searching the knowledge base.",
      recoveredNonJson: "Recovered from a non-JSON routing answer.",
      conversationRecall: "Follow-up on an earlier turn — answering from the conversation.",
      ruleFired: "A rule decided this.",
      fallbackDocuments: "Fallback — routing model unavailable; searching the knowledge base.",
      fallbackDefault: "Fallback — routing model unavailable.",
    },
  },
  web: {
    heading: "## WEB SEARCH RESULTS (live internet)",
    retrievedFor:
      'The pages below were retrieved from the public web just now for the query "{query}".',
    noResults: "No results were returned.",
    instructionsHeading: "INSTRUCTIONS FOR THIS RESPONSE:",
    instructions: [
      "Answer from these results. They are the authoritative source for this turn.",
      "Cite what you use as markdown links: [page title](https://…), using the exact URLs above.",
      "Prefer the most recent pages when the results disagree, and say which one you followed.",
      "If the results only partially cover the question, say what is missing instead of filling the gap.",
      "Do NOT mention the search engine, the tool call, or that you were given a list of results.",
    ],
    emptyInstructions: [
      "Do NOT invent sources, URLs, dates or figures.",
      "Tell the user the web search returned nothing for this query.",
      "Offer to rephrase the query, then answer from your own knowledge only if it is clearly framed as such.",
    ],
    answerIn: "Write the answer in {language}, whatever language the pages are written in.",
  },
  chart: {
    measureByLabel: "{value} by {label} from {collection}",
    countByLabel: "Count by {label} from {collection}",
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
    notYourMember: "That account is not a member of your workspace.",
    memberRoleFixed: "Only simple members can be managed from the workspace Access page.",
    selfTarget: "You cannot do that to your own account.",
    memberRemoved: "Member removed.",
  },
};

export default en;

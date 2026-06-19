import type { Messages } from "./types";

const sv: Messages = {
  auth: {
    emailPasswordRequired: "E-post och lösenord krävs",
    passwordTooShort: "Lösenordet måste vara minst 6 tecken",
    passwordMustContainLettersAndNumbers: "Lösenordet måste innehålla både bokstäver och siffror",
    userAlreadyExists: "Det finns redan en användare med den här e-postadressen",
    registrationSuccessful: "Användaren registrerades",
    registrationFailed: "Registreringen misslyckades. Försök igen.",
    invalidEmailOrPassword: "Ogiltig e-postadress eller lösenord",
    loginFailed: "Inloggningen misslyckades. Försök igen.",
    userHasNoTenants: "Användaren har inga tenants",
    registrationPending: "Account created. A super-admin must approve it before you can sign in.",
    accountPending: "This account is awaiting super-admin approval.",
    accountRejected:
      "Det här kontot godkändes inte. Kontakta administratören om du tror att det är fel.",
  },
  validation: {
    missingRequiredFields: "Obligatoriska fält saknas",
    missingTenantId: "tenant_id saknas",
    missingUserId: "user_id saknas",
    missingCollectionName: "collection_name saknas",
    invalidJson: "Ogiltigt JSON",
  },
  tenant: {
    couldNotResolve:
      "Det gick inte att lösa din tenant. Se till att ditt konto är helt initierat och försök igen.",
  },
  apiKeys: {
    geminiRequired:
      "Molnläget kräver en Gemini API-nyckel. Lägg till din gemini_api_key i Inställningar → API-nycklar eller byt till Lokalt läge.",
    cloudKeysRequired:
      "Molnläget kräver dessa API-nycklar: {keys}. Lägg till dem i Inställningar → API-nycklar eller byt till Lokalt läge.",
  },
  ocr: {
    visionModelNotRunning:
      "⚠ Symodellen (OCR-slot) körs inte. Kvaliteten på bild-/PDF-extraktion minskar. Byt till Ingest- eller Brain-läge i Inställningar för bästa resultat.",
  },
  collections: {
    collectionNameRequired: "collection_name krävs",
  },
  // NOTE: chat section intentionally untranslated (frontend picker exposes
  // en/it/de/fr/es/pt only) — falls back to English until translated.
  chat: {
    /** Shown in the trace when a requested preset was rejected and canonical ran. */
    presetUnavailable: "Den preseten är inte tillgänglig — standardgrafen används.",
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
    reasoningWebSearched: "Found {results} web result(s) for “{query}”.",
    reasoningWebNone: "No web results found for “{query}”.",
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
    modelTimedOut: "Modellen svarade inte i tid. Försök igen.",
    streamCutShort: "Modellen slutade svara i tid, så svaret kan vara ofullständigt.",
  },
  graph: {
    root: "Rot",
    answerSuffix: "svar",
    tools: {
      text_response: "Textsvar",
      query: "Sök dokument",
      aggregate: "Aggregera",
      visualize: "Visualisera",
      retrieve_structured: "Strukturerad hämtning",
      web_search: "Webbsökning",
    },
    reasoning: {
      aggregateKeyword: "Aggregeringsnyckelord upptäckt.",
      visualizeKeyword: "Visualiseringsnyckelord upptäckt.",
      tableRequest: "Begäran om tabell/lista upptäckt.",
      ticketRetrieval: "Hämtning av ärende/ticket upptäckt.",
      productRetrieval: "Hämtning av produkt/ecommerce upptäckt.",
      documentRetrieval: "Hämtning av dokument upptäckt.",
      threadRetrieval: "Hämtning av tråd/konversation upptäckt.",
      messageRetrieval: "Hämtning av enskilt meddelande upptäckt.",
      noCollections: "Inga samlingar valda — svarar direkt.",
      identityGreeting: "Identitet eller hälsning — ingen hämtning behövs.",
      conversationalMeta: "Konversationell eller meta-begäran — ingen hämtning behövs.",
      explicitWeb: "Uttrycklig internetbegäran.",
      internalBusinessData: "Fråga om företagsdata — söker i kunskapsbasen.",
      recoveredNonJson: "Återställd från ett routeringssvar som inte var JSON.",
      fallbackDocuments: "Reserv — routeringsmodell otillgänglig; söker i kunskapsbasen.",
      fallbackDefault: "Reserv — routeringsmodell otillgänglig.",
    },
  },
  audit: {
    signInRequired: "Rårevision är endast tillgänglig för inloggade, godkända konton.",
    notApproved: "Rårevision är endast tillgänglig för godkända konton.",
    noTenant: "Det här kontot tillhör ingen tenant.",
    tenantMismatch: "Åtkomst nekad — rårevision är begränsad till din egen tenant.",
    disabled: "Rårevision är inaktiverad för den här tenanten.",
    expired:
      "Ingen rårevision finns för den här omgången. Rårevision upphör 30 minuter efter omgången.",
  },
  presets: {
    canonicalName: "Standard (alla verktyg)",
    signInRequired: "Logga in för att använda presets.",
    notApproved: "Ditt konto väntar på godkännande.",
    tenantMismatch: "Åtkomst nekad — den preseten tillhör en annan tenant.",
    roleRequired: "Endast en OWNER eller en tenant-ADMIN kan ändra presets.",
    defaultOnly: "Gäster kan bara använda tenantens standardpreset.",
    notFound: "Preset hittades inte.",
    invalid: "Preset-grafen är ogiltig.",
    nameRequired: "Ett presetnamn krävs.",
    readOnly: "Den kanoniska preseten kan inte ändras.",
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

export default sv;

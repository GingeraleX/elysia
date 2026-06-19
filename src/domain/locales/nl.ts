import type { Messages } from "./types";

const nl: Messages = {
  auth: {
    emailPasswordRequired: "E-mail en wachtwoord zijn vereist",
    passwordTooShort: "Het wachtwoord moet minimaal 6 tekens bevatten",
    passwordMustContainLettersAndNumbers: "Het wachtwoord moet zowel letters als cijfers bevatten",
    userAlreadyExists: "Er bestaat al een gebruiker met dit e-mailadres",
    registrationSuccessful: "Gebruiker succesvol geregistreerd",
    registrationFailed: "Registratie mislukt. Probeer het opnieuw.",
    invalidEmailOrPassword: "Ongeldig e-mailadres of wachtwoord",
    loginFailed: "Aanmelding mislukt. Probeer het opnieuw.",
    userHasNoTenants: "De gebruiker heeft geen tenants",
    registrationPending: "Account created. A super-admin must approve it before you can sign in.",
    accountPending: "This account is awaiting super-admin approval.",
    accountRejected:
      "Dit account is niet goedgekeurd. Neem contact op met de beheerder als je denkt dat dit een fout is.",
  },
  validation: {
    missingRequiredFields: "Verplichte velden ontbreken",
    missingTenantId: "tenant_id ontbreekt",
    missingUserId: "user_id ontbreekt",
    missingCollectionName: "collection_name ontbreekt",
    invalidJson: "Ongeldig JSON",
  },
  tenant: {
    couldNotResolve:
      "Uw tenant kon niet worden gevonden. Zorg ervoor dat uw account volledig is geïnitialiseerd en probeer het opnieuw.",
  },
  apiKeys: {
    geminiRequired:
      "De cloudmodus vereist een Gemini API-sleutel. Voeg uw gemini_api_key toe in Instellingen → API-sleutels of schakel over naar de lokale modus.",
    cloudKeysRequired:
      "De cloudmodus vereist deze API-sleutels: {keys}. Voeg ze toe in Instellingen → API-sleutels of schakel over naar de lokale modus.",
  },
  ocr: {
    visionModelNotRunning:
      "⚠ Het Vision-model (OCR-slot) is niet actief. De kwaliteit van beeld-/PDF-extractie wordt verminderd. Schakel over naar de Opname- of Brain-modus in Instellingen voor de beste resultaten.",
  },
  collections: {
    collectionNameRequired: "collection_name is vereist",
  },
  // NOTE: chat section intentionally untranslated (frontend picker exposes
  // en/it/de/fr/es/pt only) — falls back to English until translated.
  chat: {
    /** Shown in the trace when a requested preset was rejected and canonical ran. */
    presetUnavailable: "Die preset is niet beschikbaar — de standaardgraaf wordt gebruikt.",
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
    modelTimedOut: "Het model antwoordde niet op tijd. Probeer het opnieuw.",
    streamCutShort:
      "Het model antwoordde niet meer binnen de tijd, dus dit antwoord is mogelijk onvolledig.",
  },
  graph: {
    root: "Wortel",
    answerSuffix: "antwoord",
    tools: {
      text_response: "Tekstantwoord",
      query: "Documenten doorzoeken",
      aggregate: "Aggregeren",
      visualize: "Visualiseren",
      retrieve_structured: "Gestructureerd ophalen",
      web_search: "Webzoekopdracht",
    },
    reasoning: {
      aggregateKeyword: "Aggregatie-trefwoord gedetecteerd.",
      visualizeKeyword: "Visualisatie-trefwoord gedetecteerd.",
      tableRequest: "Verzoek om tabel/lijst gedetecteerd.",
      ticketRetrieval: "Ophalen van ticket/issue gedetecteerd.",
      productRetrieval: "Ophalen van product/ecommerce gedetecteerd.",
      documentRetrieval: "Ophalen van document gedetecteerd.",
      threadRetrieval: "Ophalen van thread/conversatie gedetecteerd.",
      messageRetrieval: "Ophalen van individueel bericht gedetecteerd.",
      noCollections: "Geen collecties geselecteerd — direct antwoord.",
      identityGreeting: "Identiteit of begroeting — ophalen niet nodig.",
      conversationalMeta: "Conversationeel of meta-verzoek — ophalen niet nodig.",
      explicitWeb: "Expliciet internetverzoek.",
      internalBusinessData: "Vraag over bedrijfsgegevens — zoeken in de kennisbank.",
      recoveredNonJson: "Hersteld van een niet-JSON-routeringsantwoord.",
      fallbackDocuments: "Terugval — routeringsmodel niet beschikbaar; zoeken in de kennisbank.",
      fallbackDefault: "Terugval — routeringsmodel niet beschikbaar.",
    },
  },
  audit: {
    signInRequired: "Ruwe audit is alleen beschikbaar voor aangemelde, goedgekeurde accounts.",
    notApproved: "Ruwe audit is alleen beschikbaar voor goedgekeurde accounts.",
    noTenant: "Dit account is aan geen enkele tenant gekoppeld.",
    tenantMismatch: "Toegang geweigerd — ruwe audit is beperkt tot je eigen tenant.",
    disabled: "Ruwe audit is uitgeschakeld voor deze tenant.",
    expired: "Er is geen ruwe audit voor deze beurt. Ruwe audits verlopen 30 minuten na de beurt.",
  },
  presets: {
    canonicalName: "Standaard (alle tools)",
    signInRequired: "Meld je aan om presets te gebruiken.",
    notApproved: "Je account wacht op goedkeuring.",
    tenantMismatch: "Toegang geweigerd — die preset hoort bij een andere tenant.",
    roleRequired: "Alleen een OWNER of een tenant-ADMIN kan presets wijzigen.",
    defaultOnly: "Gasten kunnen alleen de standaardpreset van de tenant gebruiken.",
    notFound: "Preset niet gevonden.",
    invalid: "De preset-graaf is ongeldig.",
    nameRequired: "Een presetnaam is vereist.",
    readOnly: "De canonieke preset kan niet worden gewijzigd.",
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

export default nl;

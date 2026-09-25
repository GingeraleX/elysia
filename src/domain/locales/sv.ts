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
    registrationPending:
      "Account created. An administrator has to approve it before you can sign in.",
    registrationPendingInvite:
      "Kontot har skapats. Arbetsytans administratör måste godkänna det innan du kan logga in.",
    inviteInvalid:
      "Den här inbjudningslänken är ogiltig, har gått ut eller har redan använts. Be arbetsytans administratör om en ny.",
    accountPending: "This account is waiting for approval.",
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
    statusReadingErp: "Läser Silkode-data…",
    reasoningErpRead: "{records} resultat från {model} i {connection}.",
    reasoningErpReadShown: "Visar {shown} av {records} resultat från {model} i {connection}.",
    erpCount: {
      partners: "Antalet kunder i {connection} är {records}.",
      leads: "Antalet leads i {connection} är {records}.",
      orders: "Antalet beställningar i {connection} är {records}.",
      invoices: "Antalet fakturor i {connection} är {records}.",
      products: "Antalet produkter i {connection} är {records}.",
      generic: "Antalet {model}-poster i {connection} är {records}.",
    },
    statusProposingErp: "Förbereder en Silkode-skrivning för godkännande…",
    reasoningErpWrite:
      "Förberedde en skrivning till {model} i {connection} för godkännande: {summary}",
    erpUnsupported:
      "Jag kan inte utföra den åtgärden i Silkode – det stöder bara läsningar och godkända skapa/redigera-skrivningar, och endast för de modeller din owner har aktiverat. För att ta bort en post, arkivera den med en redigering (till exempel markera den som inaktiv) eller radera den direkt i ditt CRM.",
    erpModelUnavailable:
      "Den Silkode-modellen är inte tillgänglig på din anslutning. Jag kan bara läsa eller föreslå ändringar för de modeller din owner har aktiverat. Fråga efter en tillåten modell, eller be en owner aktivera den här i ERP-inställningarna.",
    erpNeedsInput:
      "För att förbereda den här ändringen saknar jag fortfarande: {fields}. Ange värdet (för en kund eller annan kopplad post, dess namn) och fråga igen.",
    erpWriteProposed:
      "Jag har förberett den här ändringen i Silkode. Den har inte körts än: godkänn den i godkännandekortet nedan för att köra den, eller avbryt den där.",
    erpReadFailed:
      "Jag kunde inte läsa några data från Silkode för den här begäran, så det finns inga poster att visa. Felet nedan förklarar vad som gick fel — prova att omformulera frågan eller fråga efter andra fält.",
    erpSummaryCreate: "Skapa {model}",
    erpSummaryCreateNamed: "Skapa {model} '{name}'",
    erpSummaryCreateMany: "Skapa {count} poster i {model}",
    erpSummaryUpdate: "Uppdatera {model} {ids} ({fields})",
    erpSummaryUpdateMany: "Uppdatera {count} poster i {model} ({fields})",
    erpSummaryUndo: "Återställ: {summary}",
    erpDecidedContext:
      "Användaren har redan beslutat om vissa Silkode-skrivförslag; resultaten listas nedan (executed = ändringen tillämpades, discarded = inget skrevs, failed = ändringen kunde inte tillämpas). Dessa är tidigare beslut, inte väntande. När användaren frågar om en nyligen gjord ändring, svara utifrån dessa resultat och live-ERP-läsningar, inte från tidigare samtalsturer. Du kan inte godkänna, avbryta, köra eller återställa dem själv.",
    erpPendingContext:
      "Användaren har Silkode-skrivförslag som väntar på deras beslut i godkännandekortet; inget har utförts ännu. Du kan inte godkänna, avbryta eller utföra dem själv. Om användaren vill ångra, återställa eller avbryta en tidigare ändring, hänvisa till dessa förslag: ett väntande förslag kan avbrytas i godkännandekortet, medan en redan utförd ändring måste återställas manuellt i CRM:et.",
    erpErrors: {
      invalid_query: "ERP-frågan var ogiltig",
      invalid_response: "ERP returnerade ett oläsbart svar",
      invalid_connection: "ERP-anslutningen är inte korrekt konfigurerad",
      endpoint_denied: "ERP-slutpunkten är inte tillåten",
      request_failed: "ERP-begäran misslyckades",
      request_timed_out: "ERP-begäran överskred tidsgränsen",
      redirect_refused: "ERP-slutpunkten omdirigerade begäran",
      access_denied: "ERP nekade åtkomst till denna post",
      response_too_large: "ERP-svaret var för stort",
      company_scope_denied: "ERP-företagsomfattningen tillåter inte detta",
      writes_not_enabled: "ERP-skrivningar är inte aktiverade för denna anslutning",
      cancelled: "ERP-begäran avbröts",
    },
    statusThinking: "Thinking…",
    statusWritingResponse: "Writing response…",
    statusAggregating: "Aggregating…",
    statusVisualizing: "Visualizing…",
    statusRetrieving: "Retrieving…",
    statusQuerying: "Querying…",
    statusRecalling: "Hämtar konversationen…",
    statusSearchingWeb: "Searching the web…",
    userIdQueryRequired: "user_id and query are required",
    missingApiKey:
      "No API key configured for provider **{provider}**.\n\nGo to **Settings → AI Configuration** to add your API key, then try again.",
    searchFailed: '⚠ Search failed for collection "{collection}": {error}',
    reasoningAggregated: "Aggregated {records} record(s).",
    reasoningRecalled: "{turns} tidigare tur(er) hämtade.",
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
    ingestionFailed: "Dokumentet kunde inte läggas till i samlingen: {error}",
    modelBusy: "AI:n är upptagen just nu, så svaret är ofullständigt. Försök igen om en stund.",
    modelTimedOut: "Modellen svarade inte i tid. Försök igen.",
    streamCutShort: "Modellen slutade svara i tid, så svaret kan vara ofullständigt.",
    stopped: "Det här svaret stoppades innan det var klart.",
    treeTimeout: "Sökningen tog för lång tid och stoppades. Försök med en mer avgränsad fråga.",
    toolFailed: "{tool} misslyckades: {error}",
    feedbackReplayedPositive:
      "Läsaren tyckte att det föregående svaret var användbart. Behåll det som var rätt.",
    feedbackReplayedNegative:
      "Läsaren tyckte inte att det föregående svaret var användbart. Rätta det som var fel.",
  },
  graph: {
    root: "Rot",
    answerSuffix: "svar",
    tools: {
      text_response: "Textsvar",
      recall: "Hämta konversation",
      query: "Sök dokument",
      aggregate: "Aggregera",
      visualize: "Visualisera",
      retrieve_structured: "Strukturerad hämtning",
      silkode: "Silkode ERP / CRM",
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
      webNotRequested: "Frågan frågade inte efter internet — söks i dokumenten.",
      webEscalation: "Dokumenten hade ingenting om det — sökningen gick till webben.",
      internalBusinessData: "Fråga om företagsdata — söker i kunskapsbasen.",
      recoveredNonJson: "Återställd från ett routeringssvar som inte var JSON.",
      conversationRecall: "Fråga om en tidigare tur — svarar från konversationen.",
      fallbackDocuments: "Reserv — routeringsmodell otillgänglig; söker i kunskapsbasen.",
      ruleFired: "En regel bestämde detta.",
      fallbackDefault: "Reserv — routeringsmodell otillgänglig.",
    },
  },
  web: {
    heading: "## RESULTAT AV WEBBSÖKNINGEN (live internet)",
    retrievedFor: 'Sidorna nedan hämtades nyss från det publika webben för sökningen "{query}".',
    noResults: "Inga resultat returnerades.",
    instructionsHeading: "INSTRUKTIONER FÖR DETTA SVAR:",
    instructions: [
      "Svara utifrån dessa resultat: de är den auktoritativa källan för den här turen.",
      "Citera det du använder som markdown-länkar: [sidtitel](https://…), med de exakta URL:erna ovan.",
      "När resultaten säger emot varandra välj de senaste sidorna och säg vilken du följde.",
      "Om resultaten bara täcker frågan delvis, säg vad som saknas i stället för att fylla luckan.",
      "Nämn INTE sökmotorn, verktygsanropet eller att du fick en lista med resultat.",
    ],
    emptyInstructions: [
      "Hitta inte på källor, URL:er, datum eller siffror.",
      "Berätta för användaren att webbsökningen inte gav något för den här sökningen.",
      "Föreslå att frågan omformuleras, och svara sedan av eget minne endast om det tydligt presenteras som sådant.",
    ],
    answerIn: "Skriv svaret på {language}, oavsett vilket språk sidorna är skrivna på.",
  },
  chart: {
    measureByLabel: "{value} per {label} från {collection}",
    countByLabel: "Antal per {label} från {collection}",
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
    notYourMember: "Det kontot är inte medlem av din arbetsyta.",
    memberRoleFixed: "Endast vanliga medlemmar kan hanteras från arbetsytans åtkomstsida.",
    selfTarget: "Du kan inte göra det med ditt eget konto.",
    memberRemoved: "Medlemmen har tagits bort.",
  },
};

export default sv;

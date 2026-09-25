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
    registrationPending:
      "Account created. An administrator has to approve it before you can sign in.",
    registrationPendingInvite:
      "Account aangemaakt. De werkruimtebeheerder moet het goedkeuren voordat je kunt inloggen.",
    inviteInvalid:
      "Deze uitnodigingslink is ongeldig, verlopen of al gebruikt. Vraag de werkruimtebeheerder om een nieuwe.",
    accountPending: "This account is waiting for approval.",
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
    statusReadingErp: "Silkode-gegevens lezen…",
    reasoningErpRead: "{records} resultaten uit {model} in {connection}.",
    reasoningErpReadShown:
      "{shown} van {records} resultaten uit {model} in {connection} worden getoond.",
    erpCount: {
      partners: "Het aantal klanten in {connection} is {records}.",
      leads: "Het aantal leads in {connection} is {records}.",
      orders: "Het aantal bestellingen in {connection} is {records}.",
      invoices: "Het aantal facturen in {connection} is {records}.",
      products: "Het aantal producten in {connection} is {records}.",
      generic: "Het aantal {model}-records in {connection} is {records}.",
    },
    statusProposingErp: "Silkode-schrijfactie voorbereiden voor goedkeuring…",
    reasoningErpWrite:
      "Schrijfactie voorbereid in {model} in {connection} voor goedkeuring: {summary}",
    erpUnsupported:
      "Ik kan deze bewerking niet uitvoeren in Silkode — het ondersteunt alleen leesbewerkingen en goedgekeurde create/edit-schrijfbewerkingen, en alleen voor de modellen die je owner heeft ingeschakeld. Om een record te verwijderen, archiveer het via een bewerking (bijvoorbeeld als inactief markeren) of verwijder het rechtstreeks in uw CRM.",
    erpModelUnavailable:
      "Dat Silkode-model is niet beschikbaar op je verbinding. Ik kan alleen modellen lezen of wijzigingen voorstellen die je owner heeft ingeschakeld. Vraag naar een toegestaan model, of laat een owner dit model inschakelen in de ERP-instellingen.",
    erpNeedsInput:
      "Om deze wijziging voor te bereiden, ontbreekt het me nog aan: {fields}. Geef me de waarde (voor een klant of een ander gekoppeld record, de naam ervan) en vraag het opnieuw.",
    erpWriteProposed:
      "Ik heb deze wijziging in Silkode voorbereid. Ze is nog niet uitgevoerd: keur ze goed in de goedkeuringskaart hieronder om ze uit te voeren, of annuleer ze daar.",
    erpReadFailed:
      "Ik kon voor dit verzoek geen gegevens uit Silkode lezen, dus er zijn geen records om te tonen. De fout hieronder legt uit wat er misging — herformuleer de vraag of vraag naar andere velden.",
    erpSummaryCreate: "{model} aanmaken",
    erpSummaryCreateNamed: "{model} '{name}' aanmaken",
    erpSummaryCreateMany: "{count} records in {model} aanmaken",
    erpSummaryUpdate: "{model} {ids} bijwerken ({fields})",
    erpSummaryUpdateMany: "{count} records in {model} bijwerken ({fields})",
    erpSummaryUndo: "Herstellen: {summary}",
    erpDecidedContext:
      "De gebruiker heeft al beslist over sommige Silkode-schrijfvoorstellen; de uitkomsten staan hieronder (executed = de wijziging is toegepast, discarded = er is niets geschreven, failed = de wijziging kon niet worden toegepast). Dit zijn eerdere beslissingen, geen openstaande. Wanneer de gebruiker naar een recente wijziging vraagt, antwoord dan op basis van deze uitkomsten en live ERP-leesbewerkingen, niet op basis van eerdere gespreksbeurten. Je kunt ze niet zelf goedkeuren, annuleren, uitvoeren of terugdraaien.",
    erpPendingContext:
      "De gebruiker heeft Silkode-schrijfvoorstellen die in de goedkeuringskaart op zijn beslissing wachten; geen ervan is al uitgevoerd. U kunt ze niet zelf goedkeuren, annuleren of uitvoeren. Als de gebruiker vraagt een recente wijziging ongedaan te maken, terug te draaien of te annuleren, verwijs dan naar deze voorstellen: een openstaand voorstel kan in de goedkeuringskaart worden geannuleerd, terwijl een reeds uitgevoerde wijziging handmatig in het CRM moet worden teruggedraaid.",
    erpErrors: {
      invalid_query: "de ERP-query was niet geldig",
      invalid_response: "het ERP gaf een onleesbaar antwoord terug",
      invalid_connection: "de ERP-verbinding is niet correct geconfigureerd",
      endpoint_denied: "het ERP-eindpunt is niet toegestaan",
      request_failed: "het ERP-verzoek is mislukt",
      request_timed_out: "het ERP-verzoek duurde te lang",
      redirect_refused: "het ERP-eindpunt heeft het verzoek doorgestuurd",
      access_denied: "het ERP heeft toegang tot dit record geweigerd",
      response_too_large: "het ERP-antwoord was te groot",
      company_scope_denied: "het ERP-bedrijfsbereik staat dit niet toe",
      writes_not_enabled: "ERP-schrijfbewerkingen zijn niet ingeschakeld voor deze verbinding",
      cancelled: "het ERP-verzoek is geannuleerd",
    },
    statusThinking: "Thinking…",
    statusWritingResponse: "Writing response…",
    statusAggregating: "Aggregating…",
    statusVisualizing: "Visualizing…",
    statusRetrieving: "Retrieving…",
    statusQuerying: "Querying…",
    statusRecalling: "Gesprek ophalen…",
    statusSearchingWeb: "Searching the web…",
    userIdQueryRequired: "user_id and query are required",
    missingApiKey:
      "No API key configured for provider **{provider}**.\n\nGo to **Settings → AI Configuration** to add your API key, then try again.",
    searchFailed: '⚠ Search failed for collection "{collection}": {error}',
    reasoningAggregated: "Aggregated {records} record(s).",
    reasoningRecalled: "{turns} eerdere beurt(en) opgehaald.",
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
    ingestionFailed: "Het document kon niet aan de collectie worden toegevoegd: {error}",
    modelBusy: "De AI is momenteel bezet, dus dit antwoord is onvolledig. Probeer het zo nog eens.",
    modelTimedOut: "Het model antwoordde niet op tijd. Probeer het opnieuw.",
    streamCutShort:
      "Het model antwoordde niet meer binnen de tijd, dus dit antwoord is mogelijk onvolledig.",
    stopped: "Dit antwoord is gestopt voordat het af was.",
    treeTimeout: "Het zoeken duurde te lang en is gestopt. Probeer een gerichter vraag.",
    toolFailed: "{tool} is mislukt: {error}",
    feedbackReplayedPositive: "De lezer vond het vorige antwoord nuttig. Behoud wat goed was.",
    feedbackReplayedNegative:
      "De lezer vond het vorige antwoord niet nuttig. Corrigeer wat fout was.",
  },
  graph: {
    root: "Wortel",
    answerSuffix: "antwoord",
    tools: {
      text_response: "Tekstantwoord",
      recall: "Gesprek ophalen",
      query: "Documenten doorzoeken",
      aggregate: "Aggregeren",
      visualize: "Visualiseren",
      retrieve_structured: "Gestructureerd ophalen",
      silkode: "Silkode ERP / CRM",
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
      webNotRequested: "De vraag vroeg niet om internet — gezocht in de documenten.",
      webEscalation: "De documenten hadden er niets over — de zoektocht ging naar het web.",
      internalBusinessData: "Vraag over bedrijfsgegevens — zoeken in de kennisbank.",
      recoveredNonJson: "Hersteld van een niet-JSON-routeringsantwoord.",
      conversationRecall: "Vraag over een eerdere beurt — antwoord uit het gesprek.",
      fallbackDocuments: "Terugval — routeringsmodel niet beschikbaar; zoeken in de kennisbank.",
      ruleFired: "Een regel besloot dit.",
      fallbackDefault: "Terugval — routeringsmodel niet beschikbaar.",
    },
  },
  web: {
    heading: "## RESULTATEN VAN DE WEBZOEKOPDRACHT (live internet)",
    retrievedFor:
      'De pagina’s hieronder zijn zojuist opgehaald van het openbare web voor de zoekopdracht "{query}".',
    noResults: "Er zijn geen resultaten teruggekomen.",
    instructionsHeading: "INSTRUCTIES VOOR DIT ANTWOORD:",
    instructions: [
      "Beantwoord op basis van deze resultaten: ze zijn de gezaghebbende bron voor deze beurt.",
      "Citeer wat je gebruikt als markdown-links: [paginatitel](https://…), met de exacte URL’s hierboven.",
      "Als de resultaten elkaar tegenspreken, neem dan de meest recente pagina’s en zeg welke je hebt gevolgd.",
      "Dekken de resultaten de vraag maar deels, zeg dan wat ontbreekt in plaats van het gat te vullen.",
      "Noem NIET de zoekmachine, de aanroep van de tool, of dat je een lijst met resultaten hebt gekregen.",
    ],
    emptyInstructions: [
      "Verzin GEEN bronnen, URL’s, datums of cijfers.",
      "Zeg tegen de gebruiker dat de webzoekopdracht niets opleverde voor deze zoekopdracht.",
      "Bied aan de vraag anders te formuleren en antwoord dan alleen uit je eigen kennis als je dat duidelijk als zodanig presenteert.",
    ],
    answerIn: "Schrijf het antwoord in {language}, ongeacht de taal van de pagina’s.",
  },
  chart: {
    measureByLabel: "{value} per {label} uit {collection}",
    countByLabel: "Aantal per {label} uit {collection}",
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
    notYourMember: "Dat account is geen lid van je werkruimte.",
    memberRoleFixed:
      "Alleen gewone leden kunnen worden beheerd via de toegangspagina van de werkruimte.",
    selfTarget: "Dat kun je niet met je eigen account doen.",
    memberRemoved: "Lid verwijderd.",
  },
};

export default nl;

import type { Messages } from "./types";

const de: Messages = {
  auth: {
    emailPasswordRequired: "E-Mail und Passwort sind erforderlich",
    passwordTooShort: "Das Passwort muss mindestens 6 Zeichen lang sein",
    passwordMustContainLettersAndNumbers: "Das Passwort muss Buchstaben und Zahlen enthalten",
    userAlreadyExists: "Ein Benutzer mit dieser E-Mail-Adresse existiert bereits",
    registrationSuccessful: "Benutzer erfolgreich registriert",
    registrationFailed: "Registrierung fehlgeschlagen. Bitte versuchen Sie es erneut.",
    invalidEmailOrPassword: "Ungültige E-Mail-Adresse oder Passwort",
    loginFailed: "Anmeldung fehlgeschlagen. Bitte versuchen Sie es erneut.",
    userHasNoTenants: "Der Benutzer hat keine Mandanten",
    registrationPending: "Account created. A super-admin must approve it before you can sign in.",
    accountPending: "This account is awaiting super-admin approval.",
    accountRejected:
      "Dieses Konto wurde nicht freigegeben. Wenden Sie sich an den Administrator, wenn Sie dies für einen Fehler halten.",
  },
  validation: {
    missingRequiredFields: "Pflichtfelder fehlen",
    missingTenantId: "tenant_id fehlt",
    missingUserId: "user_id fehlt",
    missingCollectionName: "collection_name fehlt",
    invalidJson: "Ungültiges JSON",
  },
  tenant: {
    couldNotResolve:
      "Ihr Mandant konnte nicht aufgelöst werden. Bitte stellen Sie sicher, dass Ihr Konto vollständig initialisiert ist, und versuchen Sie es erneut.",
  },
  apiKeys: {
    geminiRequired:
      "Der Cloud-Modus erfordert einen Gemini-API-Schlüssel. Bitte fügen Sie Ihren gemini_api_key in Einstellungen → API-Schlüssel hinzu oder wechseln Sie in den lokalen Modus.",
    cloudKeysRequired:
      "Der Cloud-Modus erfordert diese API-Schlüssel: {keys}. Bitte fügen Sie sie in Einstellungen → API-Schlüssel hinzu oder wechseln Sie in den lokalen Modus.",
  },
  ocr: {
    visionModelNotRunning:
      "⚠ Das Vision-Modell (OCR-Slot) läuft nicht. Die Qualität der Bild-/PDF-Extraktion wird reduziert. Wechseln Sie für beste Ergebnisse in den Aufnahme- oder Brain-Modus in den Einstellungen.",
  },
  collections: {
    collectionNameRequired: "collection_name ist erforderlich",
  },
  chat: {
    /** Shown in the trace when a requested preset was rejected and canonical ran. */
    presetUnavailable: "Dieses Preset ist nicht verfügbar — der Standardgraph wird verwendet.",
    statusThinking: "Denke nach…",
    statusWritingResponse: "Antwort wird geschrieben…",
    statusAggregating: "Aggregiere…",
    statusVisualizing: "Visualisiere…",
    statusRetrieving: "Rufe Daten ab…",
    statusQuerying: "Führe Abfrage aus…",
    statusSearchingWeb: "Websuche läuft…",
    userIdQueryRequired: "user_id und query sind erforderlich",
    missingApiKey:
      "Für den Anbieter **{provider}** ist kein API-Key konfiguriert.\n\nFüge deinen API-Key unter **Einstellungen → KI-Konfiguration** hinzu und versuche es erneut.",
    searchFailed: '⚠ Suche in der Sammlung "{collection}" fehlgeschlagen: {error}',
    reasoningAggregated: "{records} Datensatz(e) aggregiert.",
    reasoningVisualized: "{records} Datensatz(e) aus {collections} Sammlung(en) visualisiert.",
    reasoningRetrievedAs: "{records} Datensatz(e) als {type} abgerufen.",
    reasoningRetrieved: "{records} Datensatz(e) aus {collections} Sammlung(en) abgerufen.",
    reasoningWebSearched: "Websuche nach „{query}“ — {results} Ergebnis(se).",
    reasoningWebNone: "Websuche nach „{query}“ — keine Ergebnisse.",
    webSearchFailed: "⚠ Websuche fehlgeschlagen: {error}",
    suggestionInsights: "Was sind die Kernaussagen aus {collections}?",
    suggestionSummarize: "Kannst du die wichtigsten Datenpunkte zusammenfassen?",
    suggestionTrends: "Welche Trends erkennst du in diesem Dataset?",
    suggestionHelp: "Wobei kannst du mir helfen?",
    suggestionOverview: "Kannst du eine Übersicht der verfügbaren Daten zeigen?",
    suggestionAnalysis: "Welche Analysen kannst du durchführen?",
    respondInLanguage: "Antworte auf {language}.",
    guestLimitReached:
      "You have used all {limit} guest messages for today. It resets at {resets} (UTC). Create an account to continue.",
    guestIngestionBlocked:
      "Document ingestion requires an approved account. You can still chat as a guest.",
    modelTimedOut: "Das Modell hat nicht rechtzeitig geantwortet. Bitte versuche es erneut.",
    streamCutShort:
      "Das Modell hat die Antwort zu früh abgebrochen, daher ist diese Antwort möglicherweise unvollständig.",
  },
  graph: {
    root: "Wurzel",
    answerSuffix: "Antwort",
    tools: {
      text_response: "Textantwort",
      query: "Dokumente durchsuchen",
      aggregate: "Aggregieren",
      visualize: "Visualisieren",
      retrieve_structured: "Strukturiert abrufen",
      web_search: "Websuche",
    },
    reasoning: {
      aggregateKeyword: "Aggregations-Schlüsselwort erkannt.",
      visualizeKeyword: "Visualisierungs-Schlüsselwort erkannt.",
      tableRequest: "Tabellen-/Listenanfrage erkannt.",
      ticketRetrieval: "Ticket-/Issue-Abruf erkannt.",
      productRetrieval: "Produkt-/E-Commerce-Abruf erkannt.",
      documentRetrieval: "Dokumentabruf erkannt.",
      threadRetrieval: "Thread-/Unterhaltungsabruf erkannt.",
      messageRetrieval: "Abruf einer einzelnen Nachricht erkannt.",
      noCollections: "Keine Sammlungen ausgewählt — direkte Antwort.",
      identityGreeting: "Identität oder Begrüßung — kein Abruf nötig.",
      conversationalMeta: "Konversationelle oder Meta-Anfrage — kein Abruf nötig.",
      explicitWeb: "Ausdrückliche Internetanfrage.",
      internalBusinessData: "Frage zu Geschäftsdaten — Suche in der Wissensdatenbank.",
      recoveredNonJson: "Aus einer Nicht-JSON-Routing-Antwort wiederhergestellt.",
      fallbackDocuments:
        "Fallback — Routing-Modell nicht verfügbar; Suche in der Wissensdatenbank.",
      fallbackDefault: "Fallback — Routing-Modell nicht verfügbar.",
    },
  },
  audit: {
    signInRequired: "Rohe Audits sind nur für angemeldete, freigegebene Konten verfügbar.",
    notApproved: "Rohe Audits sind nur für freigegebene Konten verfügbar.",
    noTenant: "Dieses Konto ist keinem Mandanten zugeordnet.",
    tenantMismatch: "Zugriff verweigert — rohe Audits sind auf den eigenen Mandanten beschränkt.",
    disabled: "Rohe Audits sind für diesen Mandanten deaktiviert.",
    expired:
      "Für diesen Durchlauf ist kein rohes Audit verfügbar. Rohe Audits verfallen 30 Minuten nach dem Durchlauf.",
  },
  presets: {
    canonicalName: "Standard (alle Tools)",
    signInRequired: "Melde dich an, um Presets zu verwenden.",
    notApproved: "Dein Konto wartet auf Freigabe.",
    tenantMismatch: "Zugriff verweigert — dieses Preset gehört zu einem anderen Mandanten.",
    roleRequired: "Nur ein OWNER oder ein Mandanten-ADMIN kann Presets ändern.",
    defaultOnly: "Gäste können nur das Standard-Preset des Mandanten verwenden.",
    notFound: "Preset nicht gefunden.",
    invalid: "Der Preset-Graph ist ungültig.",
    nameRequired: "Ein Preset-Name ist erforderlich.",
    readOnly: "Das kanonische Preset kann nicht geändert werden.",
  },
  users: {
    ownerOnly: "Zugriff verweigert — dieser Endpunkt erfordert die Rolle OWNER.",
    userNotFound: "Benutzer nicht gefunden.",
    invalidRole: "Ungültige Rolle. Erlaubte Rollen: USER, ADMIN, OWNER.",
    ownerAllowlistOnly:
      "Die Rolle OWNER kann nur Konten auf der Super-Admin-Allowlist (OWNER_EMAILS) zugewiesen werden.",
    superAdminRoleFixed:
      "Dieses Konto steht auf der Super-Admin-Allowlist — die Rolle OWNER kann nicht geändert werden.",
    selfRoleChange: "Sie können Ihre eigene Rolle nicht ändern.",
    roleUpdated: "Rolle aktualisiert.",
    statusUpdated: "Account status updated.",
    invalidStatus: "Invalid status. Use APPROVED, PENDING or REJECTED.",
  },
};

export default de;

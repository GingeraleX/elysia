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
    registrationPendingInvite:
      "Konto erstellt. Der Workspace-Admin muss es freigeben, bevor du dich anmelden kannst.",
    inviteInvalid:
      "Dieser Einladungslink ist ungültig, abgelaufen oder bereits verwendet. Bitte den Workspace-Admin um einen neuen.",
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
    statusReadingErp: "Silkode-Daten werden gelesen…",
    reasoningErpRead: "{records} Ergebnisse aus {model} in {connection} gelesen.",
    reasoningErpReadShown:
      "{shown} von {records} gelesenen Ergebnissen aus {model} in {connection} werden angezeigt.",
    statusProposingErp: "Silkode-Schreibvorgang zur Genehmigung wird vorbereitet…",
    reasoningErpWrite:
      "Schreibvorgang in {model} in {connection} zur Genehmigung vorbereitet: {summary}",
    erpUnsupported:
      "Ich kann diesen Vorgang in Silkode nicht ausführen — es unterstützt nur Lesevorgänge und genehmigte Erstell-/Änderungsschreibvorgänge, und nur für die Modelle, die dein Owner freigegeben hat. Um einen Datensatz zu entfernen, archiviere ihn per Änderung (z. B. als inaktiv markieren) oder lösche ihn direkt in deinem CRM.",
    erpModelUnavailable:
      "Dieses Silkode-Modell ist auf deiner Verbindung nicht verfügbar. Ich kann nur die Modelle lesen oder Änderungen vorschlagen, die dein Owner freigegeben hat. Frag nach einem freigegebenen Modell oder lass dieses von einem Owner in den ERP-Einstellungen aktivieren.",
    erpNeedsInput:
      "Um diese Änderung vorzubereiten, fehlt mir noch: {fields}. Nenne mir den Wert (bei einem Kunden oder einem anderen verknüpften Datensatz dessen Namen) und frag erneut.",
    erpWriteProposed:
      "Ich habe diese Änderung in Silkode vorbereitet. Sie wurde noch nicht ausgeführt: Genehmigen Sie sie in der Genehmigungskarte unten, um sie auszuführen, oder brechen Sie sie dort ab.",
    erpReadFailed:
      "Ich konnte für diese Anfrage keine Daten aus Silkode lesen, daher gibt es keine Datensätze zum Anzeigen. Der Fehler unten erklärt, was schiefgelaufen ist — formulieren Sie die Frage anders oder fragen Sie nach anderen Feldern.",
    erpSummaryCreate: "{model} anlegen",
    erpSummaryCreateNamed: "{model} '{name}' anlegen",
    erpSummaryCreateMany: "{count} Datensätze in {model} anlegen",
    erpSummaryUpdate: "{model} {ids} aktualisieren ({fields})",
    erpSummaryUpdateMany: "{count} Datensätze in {model} aktualisieren ({fields})",
    erpSummaryUndo: "Wiederherstellen: {summary}",
    erpDecidedContext:
      "Der Nutzer hat einige Silkode-Schreibvorschläge bereits entschieden; die Ergebnisse stehen unten (executed = die Änderung wurde angewendet, discarded = es wurde nichts geschrieben, failed = die Änderung konnte nicht angewendet werden). Das sind vergangene Entscheidungen, keine ausstehenden. Wenn der Nutzer nach einer kürzlichen Änderung fragt, antworte anhand dieser Ergebnisse und Live-ERP-Lesevorgängen, nicht aus früheren Gesprächsrunden. Du kannst sie nicht selbst genehmigen, abbrechen, ausführen oder rückgängig machen.",
    erpPendingContext:
      "Der Nutzer hat Silkode-Schreibvorschläge, die in der Genehmigungskarte auf seine Entscheidung warten; keiner wurde bisher ausgeführt. Du kannst sie nicht selbst genehmigen, abbrechen oder ausführen. Wenn der Nutzer eine kürzliche Änderung rückgängig machen, widerrufen oder löschen möchte, beziehe dich auf diese Vorschläge: Ein ausstehender Vorschlag kann in der Genehmigungskarte abgebrochen werden, während eine bereits ausgeführte Änderung manuell im CRM rückgängig gemacht werden muss.",
    erpErrors: {
      invalid_query: "die ERP-Abfrage war ungültig",
      invalid_response: "das ERP lieferte eine unlesbare Antwort",
      invalid_connection: "die ERP-Verbindung ist nicht korrekt konfiguriert",
      endpoint_denied: "der ERP-Endpunkt ist nicht erlaubt",
      request_failed: "die ERP-Anfrage ist fehlgeschlagen",
      request_timed_out: "die ERP-Anfrage hat das Zeitlimit überschritten",
      redirect_refused: "der ERP-Endpunkt hat die Anfrage weitergeleitet",
      access_denied: "das ERP hat den Zugriff auf diesen Datensatz verweigert",
      response_too_large: "die ERP-Antwort war zu groß",
      company_scope_denied: "der ERP-Unternehmensbereich erlaubt dies nicht",
      writes_not_enabled: "ERP-Schreibvorgänge sind für diese Verbindung nicht aktiviert",
      cancelled: "die ERP-Anfrage wurde abgebrochen",
    },
    statusThinking: "Denke nach…",
    statusWritingResponse: "Antwort wird geschrieben…",
    statusAggregating: "Aggregiere…",
    statusVisualizing: "Visualisiere…",
    statusRetrieving: "Rufe Daten ab…",
    statusQuerying: "Führe Abfrage aus…",
    statusRecalling: "Rufe den Verlauf auf…",
    statusSearchingWeb: "Websuche läuft…",
    userIdQueryRequired: "user_id und query sind erforderlich",
    missingApiKey:
      "Für den Anbieter **{provider}** ist kein API-Key konfiguriert.\n\nFüge deinen API-Key unter **Einstellungen → KI-Konfiguration** hinzu und versuche es erneut.",
    searchFailed: '⚠ Suche in der Sammlung "{collection}" fehlgeschlagen: {error}',
    reasoningAggregated: "{records} Datensatz(e) aggregiert.",
    reasoningRecalled: "{turns} frühere Antwort(en) aufgerufen.",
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
    modelBusy:
      "Die KI ist gerade ausgelastet, daher ist diese Antwort unvollständig. Bitte versuche es gleich noch einmal.",
    modelTimedOut: "Das Modell hat nicht rechtzeitig geantwortet. Bitte versuche es erneut.",
    streamCutShort:
      "Das Modell hat die Antwort zu früh abgebrochen, daher ist diese Antwort möglicherweise unvollständig.",
    stopped: "Diese Antwort wurde abgebrochen, bevor sie fertig war.",
    treeTimeout:
      "Die Suche hat zu lange gedauert und wurde abgebrochen. Versuchen Sie eine gezieltere Frage.",
    toolFailed: "{tool} fehlgeschlagen: {error}",
    feedbackReplayedPositive:
      "Der Leser fand die vorherige Antwort hilfreich. Behalte, was daran richtig war.",
    feedbackReplayedNegative:
      "Der Leser fand die vorherige Antwort nicht hilfreich. Korrigiere, was daran falsch war.",
  },
  graph: {
    root: "Wurzel",
    answerSuffix: "Antwort",
    tools: {
      text_response: "Textantwort",
      recall: "Verlauf abrufen",
      query: "Dokumente durchsuchen",
      aggregate: "Aggregieren",
      visualize: "Visualisieren",
      retrieve_structured: "Strukturiert abrufen",
      silkode: "Silkode ERP / CRM",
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
      conversationRecall: "Nachfrage zu einer früheren Antwort — Antwort aus dem Verlauf.",
      fallbackDocuments:
        "Fallback — Routing-Modell nicht verfügbar; Suche in der Wissensdatenbank.",
      ruleFired: "Eine Regel hat das entschieden.",
      fallbackDefault: "Fallback — Routing-Modell nicht verfügbar.",
    },
  },
  chart: {
    measureByLabel: "{value} nach {label} aus {collection}",
    countByLabel: "Anzahl nach {label} aus {collection}",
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
    notYourMember: "Dieses Konto ist kein Mitglied deines Workspaces.",
    memberRoleFixed:
      "Über die Zugriffsseite des Workspaces lassen sich nur einfache Mitglieder verwalten.",
    selfTarget: "Das kannst du nicht mit deinem eigenen Konto tun.",
    memberRemoved: "Mitglied entfernt.",
  },
};

export default de;

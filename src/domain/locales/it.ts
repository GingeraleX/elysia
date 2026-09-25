import type { Messages } from "./types";

const it: Messages = {
  auth: {
    emailPasswordRequired: "Email e password sono obbligatori",
    passwordTooShort: "La password deve contenere almeno 6 caratteri",
    passwordMustContainLettersAndNumbers: "La password deve contenere sia lettere che numeri",
    userAlreadyExists: "Esiste già un utente con questa email",
    registrationSuccessful: "Utente registrato con successo",
    registrationFailed: "Registrazione fallita. Riprova.",
    invalidEmailOrPassword: "Email o password non validi",
    loginFailed: "Accesso fallito. Riprova.",
    userHasNoTenants: "L'utente non ha tenant associati",
    registrationPending:
      "Account creato. Un amministratore deve approvarlo prima che tu possa accedere.",
    registrationPendingInvite:
      "Account creato. L'amministratore dello spazio di lavoro deve approvarlo prima che tu possa accedere.",
    inviteInvalid:
      "Questo link di invito non è valido, è scaduto o è già stato usato. Chiedine uno nuovo all'amministratore dello spazio di lavoro.",
    accountPending: "Questo account è in attesa di approvazione.",
    accountRejected:
      "Questo account non è stato approvato. Contatta l'amministratore se ritieni che sia un errore.",
  },
  validation: {
    missingRequiredFields: "Campi obbligatori mancanti",
    missingTenantId: "tenant_id mancante",
    missingUserId: "user_id mancante",
    missingCollectionName: "collection_name mancante",
    invalidJson: "JSON non valido",
  },
  tenant: {
    couldNotResolve:
      "Impossibile risolvere il tuo tenant. Assicurati che il tuo account sia completamente inizializzato e riprova.",
  },
  apiKeys: {
    geminiRequired:
      "La modalità Cloud richiede una chiave API Gemini. Aggiungi gemini_api_key in Impostazioni → Chiavi API, o passa alla modalità Locale.",
    cloudKeysRequired:
      "La modalità Cloud richiede queste chiavi API: {keys}. Aggiungile in Impostazioni → Chiavi API, o passa alla modalità Locale.",
  },
  ocr: {
    visionModelNotRunning:
      "⚠ Il modello vision (slot OCR) non è in esecuzione. La qualità dell'estrazione di immagini/PDF sarà ridotta. Passa alla modalità Ingest o Brain nelle Impostazioni per risultati migliori.",
  },
  collections: {
    collectionNameRequired: "collection_name è obbligatorio",
  },
  chat: {
    /** Shown in the trace when a requested preset was rejected and canonical ran. */
    presetUnavailable: "Quel preset non è disponibile — uso il grafo predefinito.",
    statusReadingErp: "Lettura dei dati Silkode…",
    reasoningErpRead: "Trovati {records} risultati da {model} in {connection}.",
    reasoningErpReadShown: "Mostrati {shown} di {records} risultati da {model} in {connection}.",
    erpCount: {
      partners: "Il numero di clienti in {connection} è {records}.",
      leads: "Il numero di lead in {connection} è {records}.",
      orders: "Il numero di ordini in {connection} è {records}.",
      invoices: "Il numero di fatture in {connection} è {records}.",
      products: "Il numero di prodotti in {connection} è {records}.",
      generic: "Il numero di record {model} in {connection} è {records}.",
    },
    statusProposingErp: "Preparo una scrittura Silkode da approvare…",
    reasoningErpWrite: "Preparata una scrittura su {model} in {connection} da approvare: {summary}",
    erpUnsupported:
      "Non posso eseguire questa operazione in Silkode: supporta solo letture e scritture di creazione/modifica approvate, e solo per i modelli abilitati dal tuo owner. Per rimuovere un record, archivialo con una modifica (ad esempio impostandolo come inattivo) oppure eliminalo direttamente nel tuo CRM.",
    erpModelUnavailable:
      "Questo modello Silkode non è disponibile sulla tua connessione. Posso leggere o proporre modifiche solo per i modelli abilitati dal tuo owner. Chiedi di un modello consentito, oppure fai abilitare questo modello nelle impostazioni ERP da un owner.",
    erpNeedsInput:
      "Per preparare questa modifica mi serve ancora: {fields}. Indicami il valore (per un cliente o un altro record collegato, il suo nome) e richiedimelo.",
    erpWriteProposed:
      "Ho preparato questa modifica in Silkode. Non è ancora stata eseguita: approvandola nella scheda di approvazione qui sotto la eseguirai, oppure puoi annullarla.",
    erpReadFailed:
      "Non sono riuscito a leggere dati da Silkode per questa richiesta, quindi non ci sono record da mostrare. L'errore qui sotto spiega cosa è andato storto: prova a riformulare la domanda o a chiedere altri campi.",
    erpSummaryCreate: "Crea {model}",
    erpSummaryCreateNamed: "Crea {model} '{name}'",
    erpSummaryCreateMany: "Crea {count} record in {model}",
    erpSummaryUpdate: "Aggiorna {model} {ids} ({fields})",
    erpSummaryUpdateMany: "Aggiorna {count} record in {model} ({fields})",
    erpSummaryUndo: "Ripristino: {summary}",
    erpDecidedContext:
      "L'utente ha già deciso alcune proposte di scrittura Silkode; gli esiti sono elencati qui sotto (executed = la modifica è stata applicata, discarded = non è stato scritto nulla, failed = non è stato possibile applicare la modifica). Sono decisioni passate, non in sospeso. Quando l'utente chiede di una modifica recente, rispondi in base a questi esiti e a letture ERP live, non ai turni precedenti della conversazione. Non puoi approvarle, annullarle, eseguirle o ripristinarle tu stesso.",
    erpPendingContext:
      "L'utente ha proposte di scrittura Silkode in attesa della sua decisione nella scheda di approvazione; nessuna è stata ancora eseguita. Non puoi approvarle, annullarle o eseguirle tu stesso. Se l'utente chiede di annullare, ripristinare o cancellare una modifica recente, fai riferimento a queste proposte: una in sospeso può essere annullata nella scheda di approvazione, mentre una modifica già eseguita deve essere ripristinata manualmente nel CRM.",
    erpErrors: {
      invalid_query: "la query ERP non era valida",
      invalid_response: "l'ERP ha restituito una risposta illeggibile",
      invalid_connection: "la connessione ERP non è configurata correttamente",
      endpoint_denied: "l'endpoint ERP non è consentito",
      request_failed: "la richiesta ERP non è riuscita",
      request_timed_out: "la richiesta ERP è scaduta",
      redirect_refused: "l'endpoint ERP ha reindirizzato la richiesta",
      access_denied: "l'ERP ha negato l'accesso a questo record",
      response_too_large: "la risposta ERP era troppo grande",
      company_scope_denied: "l'ambito aziendale ERP non lo consente",
      writes_not_enabled: "le scritture ERP non sono abilitate per questa connessione",
      cancelled: "la richiesta ERP è stata annullata",
    },
    statusThinking: "Sto pensando…",
    statusWritingResponse: "Sto scrivendo la risposta…",
    statusAggregating: "Aggregazione dati…",
    statusVisualizing: "Visualizzazione…",
    statusRetrieving: "Recupero dati…",
    statusQuerying: "Interrogazione…",
    statusRecalling: "Richiamo la conversazione…",
    statusSearchingWeb: "Ricerca sul web…",
    userIdQueryRequired: "user_id e query sono obbligatori",
    missingApiKey:
      "Nessuna API key configurata per il provider **{provider}**.\n\nVai in **Impostazioni → Configurazione AI** per aggiungere la tua API key, poi riprova.",
    searchFailed: '⚠ Ricerca fallita nella collezione "{collection}": {error}',
    reasoningAggregated: "Aggregati {records} record.",
    reasoningRecalled: "Richiamati {turns} turni precedenti.",
    reasoningVisualized: "Visualizzati {records} record da {collections} collezioni.",
    reasoningRetrievedAs: "Recuperati {records} record come {type}.",
    reasoningRetrieved: "Recuperati {records} record da {collections} collezioni.",
    reasoningWebSearched: "Ricerca sul web per “{query}”: {results} risultati.",
    reasoningWebNone: "Ricerca sul web per “{query}”: nessun risultato.",
    webSearchFailed: "⚠ Ricerca web non riuscita: {error}",
    suggestionInsights: "Quali sono gli insight principali di {collections}?",
    suggestionSummarize: "Puoi riassumere i dati più importanti?",
    suggestionTrends: "Quali trend riesci a identificare in questo dataset?",
    suggestionHelp: "Come puoi aiutarmi?",
    suggestionOverview: "Puoi mostrarmi una panoramica dei dati disponibili?",
    suggestionAnalysis: "Che tipo di analisi puoi eseguire?",
    respondInLanguage: "Rispondi in {language}.",
    guestLimitReached:
      "Hai esaurito i {limit} messaggi guest di oggi. Si azzera alle {resets} (UTC). Crea un account per continuare.",
    guestIngestionBlocked:
      "L'importazione di documenti richiede un account approvato. Puoi comunque chattare come guest.",
    ingestionFailed: "Il documento non è stato aggiunto alla raccolta: {error}",
    modelBusy:
      "L'AI è occupata in questo momento, quindi questa risposta è incompleta. Riprova tra un momento.",
    modelTimedOut: "Il modello non ha risposto in tempo. Riprova.",
    streamCutShort:
      "Il modello ha smesso di rispondere in tempo, quindi questa risposta potrebbe essere incompleta.",
    stopped: "Questa risposta è stata interrotta prima di essere completata.",
    treeTimeout:
      "La ricerca ha richiesto troppo tempo ed è stata interrotta. Prova con una domanda più specifica.",
    toolFailed: "{tool} non è riuscito: {error}",
    feedbackReplayedPositive:
      "Il lettore ha trovato utile la risposta precedente. Mantieni ciò che era giusto.",
    feedbackReplayedNegative:
      "Il lettore non ha trovato utile la risposta precedente. Correggi ciò che era sbagliato.",
  },
  graph: {
    root: "Radice",
    answerSuffix: "risposta",
    tools: {
      text_response: "Risposta testuale",
      recall: "Richiamo conversazione",
      query: "Cerca documenti",
      aggregate: "Aggrega",
      visualize: "Visualizza",
      retrieve_structured: "Recupero strutturato",
      silkode: "Silkode ERP / CRM",
      web_search: "Ricerca web",
    },
    reasoning: {
      aggregateKeyword: "Parola chiave di aggregazione rilevata.",
      visualizeKeyword: "Parola chiave di visualizzazione rilevata.",
      tableRequest: "Richiesta di tabella/elenco rilevata.",
      ticketRetrieval: "Recupero ticket/issue rilevato.",
      productRetrieval: "Recupero prodotto/ecommerce rilevato.",
      documentRetrieval: "Recupero documento rilevato.",
      threadRetrieval: "Recupero thread/conversazione rilevato.",
      messageRetrieval: "Recupero di un singolo messaggio rilevato.",
      noCollections: "Nessuna collezione selezionata — risposta diretta.",
      identityGreeting: "Identità o saluto — nessun recupero necessario.",
      conversationalMeta: "Richiesta conversazionale o meta — nessun recupero necessario.",
      explicitWeb: "Richiesta esplicita di ricerca su internet.",
      webNotRequested: "La domanda non chiedeva internet — cerco nei documenti.",
      webEscalation: "I documenti non ne dicevano niente — la ricerca è andata sul web.",
      internalBusinessData: "Domanda sui dati aziendali — ricerca nella knowledge base.",
      recoveredNonJson: "Recuperato da una risposta di routing non JSON.",
      conversationRecall: "Domanda su un turno precedente — rispondo dalla conversazione.",
      fallbackDocuments:
        "Fallback — modello di routing non disponibile; ricerca nella knowledge base.",
      ruleFired: "Una regola ha deciso questo.",
      fallbackDefault: "Fallback — modello di routing non disponibile.",
    },
  },
  web: {
    heading: "## RISULTATI DELLA RICERCA SUL WEB (internet)",
    retrievedFor:
      'Le pagine qui sotto sono state recuperate dal web pubblico poco fa per la ricerca "{query}".',
    noResults: "Nessun risultato restituito.",
    instructionsHeading: "ISTRUZIONI PER QUESTA RISPOSTA:",
    instructions: [
      "Rispondi usando questi risultati: per questo turno sono la fonte autorevole.",
      "Cita ciò che usi come link markdown: [titolo della pagina](https://…), con gli URL esatti qui sopra.",
      "Quando i risultati non concordano, preferisci le pagine più recenti e di' quale hai seguito.",
      "Se i risultati coprono solo in parte la domanda, dì cosa manca invece di colmare il vuoto.",
      "NON menzionare il motore di ricerca, la chiamata allo strumento né il fatto che ti è stato dato un elenco di risultati.",
    ],
    emptyInstructions: [
      "NON inventare fonti, URL, date o cifre.",
      "Dì all'utente che la ricerca sul web non ha restituito nulla per questa ricerca.",
      "Proponi di riformulare la domanda, poi rispondi con le tue conoscenze solo se è chiaramente presentata come tale.",
    ],
    answerIn: "Scrivi la risposta in {language}, qualunque sia la lingua delle pagine.",
  },
  chart: {
    measureByLabel: "{value} per {label} da {collection}",
    countByLabel: "Conteggio per {label} da {collection}",
  },
  audit: {
    signInRequired: "L'audit grezzo è disponibile solo per account autenticati e approvati.",
    notApproved: "L'audit grezzo è disponibile solo per account approvati.",
    noTenant: "Questo account non è associato a un tenant.",
    tenantMismatch: "Accesso negato — l'audit grezzo è limitato al tuo tenant.",
    disabled: "L'audit grezzo è disattivato per questo tenant.",
    expired:
      "Nessun audit grezzo disponibile per questo turno. Gli audit grezzi scadono 30 minuti dopo il turno.",
  },
  presets: {
    canonicalName: "Predefinito (tutti gli strumenti)",
    signInRequired: "Accedi per usare i preset.",
    notApproved: "Il tuo account è in attesa di approvazione.",
    tenantMismatch: "Accesso negato — quel preset appartiene a un altro tenant.",
    roleRequired: "Solo un OWNER o un ADMIN del tenant può modificare i preset.",
    defaultOnly: "Gli ospiti possono usare solo il preset predefinito del tenant.",
    notFound: "Preset non trovato.",
    invalid: "Il grafo del preset non è valido.",
    nameRequired: "Il nome del preset è obbligatorio.",
    readOnly: "Il preset canonico non può essere modificato.",
  },
  users: {
    ownerOnly: "Accesso negato — questo endpoint richiede il ruolo OWNER.",
    userNotFound: "Utente non trovato.",
    invalidRole: "Ruolo non valido. Ruoli consentiti: USER, ADMIN, OWNER.",
    ownerAllowlistOnly:
      "Il ruolo OWNER può essere assegnato solo agli account in allowlist super-admin (OWNER_EMAILS).",
    superAdminRoleFixed:
      "Questo account è in allowlist super-admin: il ruolo OWNER non può essere modificato.",
    selfRoleChange: "Non puoi modificare il tuo stesso ruolo.",
    roleUpdated: "Ruolo aggiornato.",
    statusUpdated: "Stato dell'account aggiornato.",
    invalidStatus: "Stato non valido. Usa APPROVED, PENDING o REJECTED.",
    notYourMember: "Quell'account non è un membro del tuo spazio di lavoro.",
    memberRoleFixed:
      "Dalla pagina Accesso dello spazio di lavoro si possono gestire solo i membri semplici.",
    selfTarget: "Non puoi farlo sul tuo stesso account.",
    memberRemoved: "Membro rimosso.",
  },
};

export default it;

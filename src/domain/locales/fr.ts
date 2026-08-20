import type { Messages } from "./types";

const fr: Messages = {
  auth: {
    emailPasswordRequired: "L'e-mail et le mot de passe sont requis",
    passwordTooShort: "Le mot de passe doit comporter au moins 6 caractères",
    passwordMustContainLettersAndNumbers:
      "Le mot de passe doit contenir des lettres et des chiffres",
    userAlreadyExists: "Un utilisateur existe déjà avec cet e-mail",
    registrationSuccessful: "Utilisateur enregistré avec succès",
    registrationFailed: "Échec de l'inscription. Veuillez réessayer.",
    invalidEmailOrPassword: "E-mail ou mot de passe invalide",
    loginFailed: "Échec de la connexion. Veuillez réessayer.",
    userHasNoTenants: "L'utilisateur n'a pas de locataires",
    registrationPending:
      "Compte créé. Un administrateur doit l'approuver avant que vous puissiez vous connecter.",
    registrationPendingInvite:
      "Compte créé. L'administrateur de l'espace de travail doit l'approuver avant que vous puissiez vous connecter.",
    inviteInvalid:
      "Ce lien d'invitation est invalide, expiré ou déjà utilisé. Demandez-en un nouveau à l'administrateur de l'espace de travail.",
    accountPending: "Ce compte est en attente d'approbation.",
    accountRejected:
      "Ce compte n'a pas été approuvé. Contactez l'administrateur si vous pensez qu'il s'agit d'une erreur.",
  },
  validation: {
    missingRequiredFields: "Champs obligatoires manquants",
    missingTenantId: "tenant_id manquant",
    missingUserId: "user_id manquant",
    missingCollectionName: "collection_name manquant",
    invalidJson: "JSON invalide",
  },
  tenant: {
    couldNotResolve:
      "Impossible de résoudre votre locataire. Veuillez vous assurer que votre compte est entièrement initialisé et réessayer.",
  },
  apiKeys: {
    geminiRequired:
      "Le mode Cloud nécessite une clé API Gemini. Veuillez ajouter votre gemini_api_key dans Paramètres → Clés API, ou passer en mode Local.",
    cloudKeysRequired:
      "Le mode Cloud nécessite ces clés API : {keys}. Veuillez les ajouter dans Paramètres → Clés API, ou passer en mode Local.",
  },
  ocr: {
    visionModelNotRunning:
      "⚠ Le modèle de vision (slot OCR) ne fonctionne pas. La qualité d'extraction des images/PDF sera réduite. Passez en mode Ingestion ou Brain dans les Paramètres pour de meilleurs résultats.",
  },
  collections: {
    collectionNameRequired: "collection_name est requis",
  },
  chat: {
    /** Shown in the trace when a requested preset was rejected and canonical ran. */
    presetUnavailable: "Ce preset n'est pas disponible — utilisation du graphe par défaut.",
    statusReadingErp: "Lecture des données Silkode…",
    reasoningErpRead: "{records} résultats dans {model} sur {connection}.",
    reasoningErpReadShown:
      "Affichage de {shown} des {records} résultats dans {model} sur {connection}.",
    erpCount: {
      partners: "Le nombre de clients dans {connection} est {records}.",
      leads: "Le nombre de prospects dans {connection} est {records}.",
      orders: "Le nombre de commandes dans {connection} est {records}.",
      invoices: "Le nombre de factures dans {connection} est {records}.",
      products: "Le nombre de produits dans {connection} est {records}.",
      generic: "Le nombre d'enregistrements {model} dans {connection} est {records}.",
    },
    statusProposingErp: "Préparation d'une écriture Silkode à approuver…",
    reasoningErpWrite: "Écriture préparée dans {model} sur {connection} à approuver : {summary}",
    erpUnsupported:
      "Je ne peux pas effectuer cette opération dans Silkode — il ne prend en charge que les lectures et les écritures de création/modification approuvées, et uniquement pour les modèles activés par votre owner. Pour retirer un enregistrement, archivez-le via une modification (par exemple en le marquant inactif) ou supprimez-le directement dans votre CRM.",
    erpModelUnavailable:
      "Ce modèle Silkode n'est pas disponible sur votre connexion. Je ne peux lire ou proposer des modifications que pour les modèles activés par votre owner. Demandez un modèle autorisé, ou faites activer celui-ci par un owner dans les paramètres ERP.",
    erpNeedsInput:
      "Pour préparer cette modification, il me manque encore : {fields}. Indiquez-moi la valeur (pour un client ou un autre enregistrement lié, son nom) et demandez-le-moi à nouveau.",
    erpWriteProposed:
      "J'ai préparé cette modification dans Silkode. Elle n'a pas encore été exécutée : approuvez-la dans la carte d'approbation ci-dessous pour l'exécuter, ou annulez-la là.",
    erpReadFailed:
      "Je n'ai pu lire aucune donnée dans Silkode pour cette demande, il n'y a donc aucun enregistrement à afficher. L'erreur ci-dessous explique ce qui s'est mal passé — reformulez la question ou demandez d'autres champs.",
    erpSummaryCreate: "Créer {model}",
    erpSummaryCreateNamed: "Créer {model} '{name}'",
    erpSummaryCreateMany: "Créer {count} enregistrements dans {model}",
    erpSummaryUpdate: "Modifier {model} {ids} ({fields})",
    erpSummaryUpdateMany: "Modifier {count} enregistrements dans {model} ({fields})",
    erpSummaryUndo: "Restauration : {summary}",
    erpDecidedContext:
      "L'utilisateur a déjà décidé certaines propositions d'écriture Silkode ; les résultats sont listés ci-dessous (executed = la modification a été appliquée, discarded = rien n'a été écrit, failed = la modification n'a pas pu être appliquée). Ce sont des décisions passées, pas en attente. Lorsque l'utilisateur interroge sur une modification récente, réponds à partir de ces résultats et de lectures ERP en direct, pas des tours précédents de la conversation. Tu ne peux ni les approuver, ni les annuler, ni les exécuter, ni les rétablir toi-même.",
    erpPendingContext:
      "L'utilisateur a des propositions d'écriture Silkode en attente de sa décision dans la carte d'approbation ; aucune n'a encore été exécutée. Vous ne pouvez pas les approuver, les annuler ou les exécuter vous-même. Si l'utilisateur demande d'annuler, de rétablir ou de supprimer une modification récente, faites référence à ces propositions : une proposition en attente peut être annulée dans la carte d'approbation, tandis qu'une modification déjà exécutée doit être rétablie manuellement dans le CRM.",
    erpErrors: {
      invalid_query: "la requête ERP n'était pas valide",
      invalid_response: "l'ERP a renvoyé une réponse illisible",
      invalid_connection: "la connexion ERP n'est pas configurée correctement",
      endpoint_denied: "le point de terminaison ERP n'est pas autorisé",
      request_failed: "la requête ERP a échoué",
      request_timed_out: "la requête ERP a expiré",
      redirect_refused: "le point de terminaison ERP a redirigé la requête",
      access_denied: "l'ERP a refusé l'accès à cet enregistrement",
      response_too_large: "la réponse ERP était trop volumineuse",
      company_scope_denied: "le périmètre société ERP ne le permet pas",
      writes_not_enabled: "les écritures ERP ne sont pas activées pour cette connexion",
      cancelled: "la requête ERP a été annulée",
    },
    statusThinking: "Réflexion…",
    statusWritingResponse: "Rédaction de la réponse…",
    statusAggregating: "Agrégation…",
    statusVisualizing: "Visualisation…",
    statusRetrieving: "Récupération des données…",
    statusQuerying: "Interrogation…",
    statusRecalling: "Rappel de la conversation…",
    statusSearchingWeb: "Recherche sur le web…",
    userIdQueryRequired: "user_id et query sont obligatoires",
    missingApiKey:
      "Aucune clé API configurée pour le fournisseur **{provider}**.\n\nAjoute ta clé API dans **Paramètres → Configuration IA**, puis réessaie.",
    searchFailed: '⚠ Échec de la recherche dans la collection "{collection}" : {error}',
    reasoningAggregated: "{records} enregistrement(s) agrégé(s).",
    reasoningRecalled: "{turns} tour(s) précédent(s) rappelé(s).",
    reasoningVisualized:
      "{records} enregistrement(s) visualisé(s) depuis {collections} collection(s).",
    reasoningRetrievedAs: "{records} enregistrement(s) récupéré(s) en tant que {type}.",
    reasoningRetrieved:
      "{records} enregistrement(s) récupéré(s) depuis {collections} collection(s).",
    reasoningWebSearched: "Recherche web pour « {query} » — {results} résultat(s).",
    reasoningWebNone: "Recherche web pour « {query} » — aucun résultat.",
    webSearchFailed: "⚠ Échec de la recherche web : {error}",
    suggestionInsights: "Quels sont les points clés de {collections} ?",
    suggestionSummarize: "Peux-tu résumer les données les plus importantes ?",
    suggestionTrends: "Quelles tendances peux-tu identifier dans ce jeu de données ?",
    suggestionHelp: "Comment peux-tu m'aider ?",
    suggestionOverview: "Peux-tu me montrer un aperçu des données disponibles ?",
    suggestionAnalysis: "Quel type d'analyse peux-tu effectuer ?",
    respondInLanguage: "Réponds en {language}.",
    guestLimitReached:
      "You have used all {limit} guest messages for today. It resets at {resets} (UTC). Create an account to continue.",
    guestIngestionBlocked:
      "Document ingestion requires an approved account. You can still chat as a guest.",
    ingestionFailed: "Le document n'a pas pu être ajouté à la collection : {error}",
    modelBusy:
      "L'IA est occupée en ce moment, cette réponse est donc incomplète. Réessayez dans un instant.",
    modelTimedOut: "Le modèle n'a pas répondu à temps. Veuillez réessayer.",
    streamCutShort:
      "Le modèle a cessé de répondre à temps, cette réponse est peut-être incomplète.",
    stopped: "Cette réponse a été arrêtée avant d'être terminée.",
    treeTimeout:
      "La recherche a pris trop de temps et a été arrêtée. Essayez une question plus ciblée.",
    toolFailed: "{tool} a échoué : {error}",
    feedbackReplayedPositive:
      "Le lecteur a trouvé la réponse précédente utile. Conserve ce qui était juste.",
    feedbackReplayedNegative:
      "Le lecteur n'a pas trouvé la réponse précédente utile. Corrige ce qui était faux.",
  },
  graph: {
    root: "Racine",
    answerSuffix: "réponse",
    tools: {
      text_response: "Réponse texte",
      recall: "Rappel de la conversation",
      query: "Rechercher des documents",
      aggregate: "Agréger",
      visualize: "Visualiser",
      retrieve_structured: "Récupération structurée",
      silkode: "Silkode ERP / CRM",
      web_search: "Recherche web",
    },
    reasoning: {
      aggregateKeyword: "Mot-clé d'agrégation détecté.",
      visualizeKeyword: "Mot-clé de visualisation détecté.",
      tableRequest: "Demande de tableau/liste détectée.",
      ticketRetrieval: "Récupération de ticket/incident détectée.",
      productRetrieval: "Récupération de produit/e-commerce détectée.",
      documentRetrieval: "Récupération de document détectée.",
      threadRetrieval: "Récupération de fil/conversation détectée.",
      messageRetrieval: "Récupération d'un message individuel détectée.",
      noCollections: "Aucune collection sélectionnée — réponse directe.",
      identityGreeting: "Identité ou salutation — aucune récupération nécessaire.",
      conversationalMeta: "Demande conversationnelle ou méta — aucune récupération nécessaire.",
      explicitWeb: "Demande explicite de recherche sur internet.",
      webNotRequested: "La question ne demandait pas internet — recherche dans les documents.",
      webEscalation: "Les documents n'avaient rien là-dessus — la recherche est allée sur le web.",
      internalBusinessData:
        "Question sur les données métier — recherche dans la base de connaissances.",
      recoveredNonJson: "Récupéré à partir d'une réponse de routage non JSON.",
      conversationRecall: "Question sur un tour précédent — réponse à partir de la conversation.",
      fallbackDocuments:
        "Repli — modèle de routage indisponible ; recherche dans la base de connaissances.",
      ruleFired: "Une règle a décidé cela.",
      fallbackDefault: "Repli — modèle de routage indisponible.",
    },
  },
  web: {
    heading: "## RÉSULTATS DE LA RECHERCHE WEB (internet en direct)",
    retrievedFor:
      "Les pages ci-dessous viennent d’être récupérées sur le web public pour la recherche « {query} ».",
    noResults: "Aucun résultat n’a été renvoyé.",
    instructionsHeading: "CONSIGNES POUR CETTE RÉPONSE :",
    instructions: [
      "Réponds à partir de ces résultats : ils font foi pour ce tour.",
      "Cite ce que tu utilises sous forme de liens markdown : [titre de la page](https://…), avec les URL exactes ci-dessus.",
      "Quand les résultats se contredisent, préfère les pages les plus récentes et dis laquelle tu as suivie.",
      "Si les résultats ne couvrent la question que partiellement, dis ce qui manque au lieu de combler le vide.",
      "Ne mentionne PAS le moteur de recherche, l’appel à l’outil, ni le fait qu’on t’a fourni une liste de résultats.",
    ],
    emptyInstructions: [
      "N’invente PAS de sources, d’URL, de dates ou de chiffres.",
      "Dis à l’utilisateur que la recherche web n’a rien renvoyé pour cette requête.",
      "Propose de reformuler la question, puis réponds de mémoire seulement si tu le dis clairement comme tel.",
    ],
    answerIn: "Rédige la réponse en {language}, quelle que soit la langue des pages.",
  },
  chart: {
    measureByLabel: "{value} par {label} de {collection}",
    countByLabel: "Nombre par {label} de {collection}",
  },
  audit: {
    signInRequired: "L'audit brut est réservé aux comptes connectés et approuvés.",
    notApproved: "L'audit brut est réservé aux comptes approuvés.",
    noTenant: "Ce compte n'est rattaché à aucun tenant.",
    tenantMismatch: "Accès refusé — l'audit brut est limité à votre propre tenant.",
    disabled: "L'audit brut est désactivé pour ce tenant.",
    expired:
      "Aucun audit brut disponible pour ce tour. Les audits bruts expirent 30 minutes après le tour.",
  },
  presets: {
    canonicalName: "Par défaut (tous les outils)",
    signInRequired: "Connectez-vous pour utiliser les presets.",
    notApproved: "Votre compte est en attente d'approbation.",
    tenantMismatch: "Accès refusé — ce preset appartient à un autre tenant.",
    roleRequired: "Seul un OWNER ou un ADMIN du tenant peut modifier les presets.",
    defaultOnly: "Les invités ne peuvent utiliser que le preset par défaut du tenant.",
    notFound: "Preset introuvable.",
    invalid: "Le graphe du preset est invalide.",
    nameRequired: "Un nom de preset est requis.",
    readOnly: "Le preset canonique ne peut pas être modifié.",
  },
  users: {
    ownerOnly: "Accès refusé — cet endpoint exige le rôle OWNER.",
    userNotFound: "Utilisateur introuvable.",
    invalidRole: "Rôle invalide. Rôles autorisés : USER, ADMIN, OWNER.",
    ownerAllowlistOnly:
      "Le rôle OWNER ne peut être attribué qu'aux comptes de la liste super-admin (OWNER_EMAILS).",
    superAdminRoleFixed:
      "Ce compte figure sur la liste super-admin — son rôle OWNER ne peut pas être modifié.",
    selfRoleChange: "Vous ne pouvez pas modifier votre propre rôle.",
    roleUpdated: "Rôle mis à jour.",
    statusUpdated: "Account status updated.",
    invalidStatus: "Invalid status. Use APPROVED, PENDING or REJECTED.",
    notYourMember: "Ce compte n'est pas membre de votre espace de travail.",
    memberRoleFixed:
      "Seuls les membres simples peuvent être gérés depuis la page Accès de l'espace de travail.",
    selfTarget: "Vous ne pouvez pas faire cela sur votre propre compte.",
    memberRemoved: "Membre supprimé.",
  },
};

export default fr;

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
    registrationPending: "Account created. A super-admin must approve it before you can sign in.",
    accountPending: "This account is awaiting super-admin approval.",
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
    statusThinking: "Réflexion…",
    statusWritingResponse: "Rédaction de la réponse…",
    statusAggregating: "Agrégation…",
    statusVisualizing: "Visualisation…",
    statusRetrieving: "Récupération des données…",
    statusQuerying: "Interrogation…",
    statusSearchingWeb: "Recherche sur le web…",
    userIdQueryRequired: "user_id et query sont obligatoires",
    missingApiKey:
      "Aucune clé API configurée pour le fournisseur **{provider}**.\n\nAjoute ta clé API dans **Paramètres → Configuration IA**, puis réessaie.",
    searchFailed: '⚠ Échec de la recherche dans la collection "{collection}" : {error}',
    reasoningAggregated: "{records} enregistrement(s) agrégé(s).",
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
    modelTimedOut: "Le modèle n'a pas répondu à temps. Veuillez réessayer.",
    streamCutShort:
      "Le modèle a cessé de répondre à temps, cette réponse est peut-être incomplète.",
  },
  graph: {
    root: "Racine",
    answerSuffix: "réponse",
    tools: {
      text_response: "Réponse texte",
      query: "Rechercher des documents",
      aggregate: "Agréger",
      visualize: "Visualiser",
      retrieve_structured: "Récupération structurée",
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
      internalBusinessData:
        "Question sur les données métier — recherche dans la base de connaissances.",
      recoveredNonJson: "Récupéré à partir d'une réponse de routage non JSON.",
      fallbackDocuments:
        "Repli — modèle de routage indisponible ; recherche dans la base de connaissances.",
      fallbackDefault: "Repli — modèle de routage indisponible.",
    },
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
  },
};

export default fr;

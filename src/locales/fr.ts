import type { Messages } from "./types";

const fr: Messages = {
  auth: {
    emailPasswordRequired: "L'e-mail et le mot de passe sont requis",
    passwordTooShort: "Le mot de passe doit comporter au moins 6 caractères",
    passwordMustContainLettersAndNumbers: "Le mot de passe doit contenir des lettres et des chiffres",
    userAlreadyExists: "Un utilisateur existe déjà avec cet e-mail",
    registrationSuccessful: "Utilisateur enregistré avec succès",
    registrationFailed: "Échec de l'inscription. Veuillez réessayer.",
    invalidEmailOrPassword: "E-mail ou mot de passe invalide",
    loginFailed: "Échec de la connexion. Veuillez réessayer.",
    userHasNoTenants: "L'utilisateur n'a pas de locataires",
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
  },
  ocr: {
    visionModelNotRunning:
      "⚠ Le modèle de vision (slot OCR) ne fonctionne pas. La qualité d'extraction des images/PDF sera réduite. Passez en mode Ingestion ou Brain dans les Paramètres pour de meilleurs résultats.",
  },
  collections: {
    collectionNameRequired: "collection_name est requis",
  },
};

export default fr;


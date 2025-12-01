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
  },
  ocr: {
    visionModelNotRunning:
      "⚠ Il modello vision (slot OCR) non è in esecuzione. La qualità dell'estrazione di immagini/PDF sarà ridotta. Passa alla modalità Ingest o Brain nelle Impostazioni per risultati migliori.",
  },
  collections: {
    collectionNameRequired: "collection_name è obbligatorio",
  },
};

export default it;


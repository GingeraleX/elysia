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
  },
  ocr: {
    visionModelNotRunning:
      "⚠ Das Vision-Modell (OCR-Slot) läuft nicht. Die Qualität der Bild-/PDF-Extraktion wird reduziert. Wechseln Sie für beste Ergebnisse in den Aufnahme- oder Brain-Modus in den Einstellungen.",
  },
  collections: {
    collectionNameRequired: "collection_name ist erforderlich",
  },
};

export default de;


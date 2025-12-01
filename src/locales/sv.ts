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
  },
  ocr: {
    visionModelNotRunning:
      "⚠ Symodellen (OCR-slot) körs inte. Kvaliteten på bild-/PDF-extraktion minskar. Byt till Ingest- eller Brain-läge i Inställningar för bästa resultat.",
  },
  collections: {
    collectionNameRequired: "collection_name krävs",
  },
};

export default sv;


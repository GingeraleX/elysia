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
  },
  ocr: {
    visionModelNotRunning:
      "⚠ Het Vision-model (OCR-slot) is niet actief. De kwaliteit van beeld-/PDF-extractie wordt verminderd. Schakel over naar de Opname- of Brain-modus in Instellingen voor de beste resultaten.",
  },
  collections: {
    collectionNameRequired: "collection_name is vereist",
  },
};

export default nl;


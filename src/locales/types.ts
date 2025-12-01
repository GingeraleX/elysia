/**
 * Shared locale types for backend i18n.
 * Add new supported locales to the Locale union and ensure
 * a matching file exists in this folder (e.g. `fr.ts`).
 */

export type Locale = "en" | "it" | "de" | "fr" | "es" | "pt" | "ja" | "nl" | "sv" | "zh";

export interface Messages {
  auth: {
    emailPasswordRequired: string;
    passwordTooShort: string;
    passwordMustContainLettersAndNumbers: string;
    userAlreadyExists: string;
    registrationSuccessful: string;
    registrationFailed: string;
    invalidEmailOrPassword: string;
    loginFailed: string;
    userHasNoTenants: string;
  };
  validation: {
    missingRequiredFields: string;
    missingTenantId: string;
    missingUserId: string;
    missingCollectionName: string;
    invalidJson: string;
  };
  tenant: {
    couldNotResolve: string;
  };
  apiKeys: {
    geminiRequired: string;
  };
  ocr: {
    visionModelNotRunning: string;
  };
  collections: {
    collectionNameRequired: string;
  };
}


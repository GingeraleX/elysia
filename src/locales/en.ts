import type { Messages } from "./types";

const en: Messages = {
  auth: {
    emailPasswordRequired: "Email and password are required",
    passwordTooShort: "Password must be at least 6 characters",
    passwordMustContainLettersAndNumbers: "Password must contain both letters and numbers",
    userAlreadyExists: "User already exists with this email",
    registrationSuccessful: "User registered successfully",
    registrationFailed: "Registration failed. Please try again.",
    invalidEmailOrPassword: "Invalid email or password",
    loginFailed: "Login failed. Please try again.",
    userHasNoTenants: "User has no tenants",
  },
  validation: {
    missingRequiredFields: "Missing required fields",
    missingTenantId: "Missing tenant_id",
    missingUserId: "Missing user_id",
    missingCollectionName: "Missing collection_name",
    invalidJson: "Invalid JSON",
  },
  tenant: {
    couldNotResolve:
      "Could not resolve your tenant. Please ensure your account is fully initialized and try again.",
  },
  apiKeys: {
    geminiRequired:
      "Cloud mode requires a Gemini API key. Please add your gemini_api_key in Settings → API Keys, or switch to Local mode.",
  },
  ocr: {
    visionModelNotRunning:
      "⚠ Vision model (OCR slot) is not running. Image/PDF extraction quality will be reduced. Switch to Ingest or Brain mode in Settings for best results.",
  },
  collections: {
    collectionNameRequired: "collection_name is required",
  },
};

export default en;


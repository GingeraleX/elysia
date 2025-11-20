import type { Messages } from "./types";

const es: Messages = {
  auth: {
    emailPasswordRequired: "El correo electrónico y la contraseña son obligatorios",
    passwordTooShort: "La contraseña debe tener al menos 6 caracteres",
    passwordMustContainLettersAndNumbers: "La contraseña debe contener letras y números",
    userAlreadyExists: "Ya existe un usuario con este correo electrónico",
    registrationSuccessful: "Usuario registrado correctamente",
    registrationFailed: "Error en el registro. Por favor, inténtelo de nuevo.",
    invalidEmailOrPassword: "Correo electrónico o contraseña incorrectos",
    loginFailed: "Error al iniciar sesión. Por favor, inténtelo de nuevo.",
    userHasNoTenants: "El usuario no tiene inquilinos",
  },
  validation: {
    missingRequiredFields: "Faltan campos obligatorios",
    missingTenantId: "Falta tenant_id",
    missingUserId: "Falta user_id",
    missingCollectionName: "Falta collection_name",
    invalidJson: "JSON no válido",
  },
  tenant: {
    couldNotResolve:
      "No se pudo resolver su inquilino. Asegúrese de que su cuenta esté completamente inicializada e inténtelo de nuevo.",
  },
  apiKeys: {
    geminiRequired:
      "El modo Cloud requiere una clave de API de Gemini. Agregue su gemini_api_key en Configuración → Claves de API o cambie al modo Local.",
  },
  ocr: {
    visionModelNotRunning:
      "⚠ El modelo de visión (slot OCR) no está en ejecución. La calidad de extracción de imágenes/PDF se reducirá. Cambie al modo Ingesta o Brain en Configuración para obtener mejores resultados.",
  },
  collections: {
    collectionNameRequired: "collection_name es obligatorio",
  },
};

export default es;


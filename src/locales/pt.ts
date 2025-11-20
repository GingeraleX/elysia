import type { Messages } from "./types";

const pt: Messages = {
  auth: {
    emailPasswordRequired: "E-mail e senha são obrigatórios",
    passwordTooShort: "A senha deve ter pelo menos 6 caracteres",
    passwordMustContainLettersAndNumbers: "A senha deve conter letras e números",
    userAlreadyExists: "Já existe um usuário com este e-mail",
    registrationSuccessful: "Usuário registrado com sucesso",
    registrationFailed: "Falha no registro. Por favor, tente novamente.",
    invalidEmailOrPassword: "E-mail ou senha inválidos",
    loginFailed: "Falha no login. Por favor, tente novamente.",
    userHasNoTenants: "O usuário não tem inquilinos",
  },
  validation: {
    missingRequiredFields: "Campos obrigatórios ausentes",
    missingTenantId: "tenant_id ausente",
    missingUserId: "user_id ausente",
    missingCollectionName: "collection_name ausente",
    invalidJson: "JSON inválido",
  },
  tenant: {
    couldNotResolve:
      "Não foi possível resolver seu inquilino. Certifique-se de que sua conta está totalmente inicializada e tente novamente.",
  },
  apiKeys: {
    geminiRequired:
      "O modo Cloud requer uma chave de API Gemini. Adicione sua gemini_api_key em Configurações → Chaves de API ou mude para o modo Local.",
  },
  ocr: {
    visionModelNotRunning:
      "⚠ O modelo de visão (slot OCR) não está em execução. A qualidade de extração de imagens/PDF será reduzida. Mude para o modo Ingestão ou Brain nas Configurações para melhores resultados.",
  },
  collections: {
    collectionNameRequired: "collection_name é obrigatório",
  },
};

export default pt;


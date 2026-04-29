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
    registrationPending: "Account created. A super-admin must approve it before you can sign in.",
    accountPending: "This account is awaiting super-admin approval.",
    accountRejected:
      "Esta cuenta no fue aprobada. Contacta con el administrador si crees que es un error.",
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
    cloudKeysRequired:
      "El modo Cloud requiere estas claves de API: {keys}. Agréguelas en Configuración → Claves de API o cambie al modo Local.",
  },
  ocr: {
    visionModelNotRunning:
      "⚠ El modelo de visión (slot OCR) no está en ejecución. La calidad de extracción de imágenes/PDF se reducirá. Cambie al modo Ingesta o Brain en Configuración para obtener mejores resultados.",
  },
  collections: {
    collectionNameRequired: "collection_name es obligatorio",
  },
  chat: {
    /** Shown in the trace when a requested preset was rejected and canonical ran. */
    presetUnavailable: "Ese preset no está disponible: se usa el grafo predeterminado.",
    statusThinking: "Pensando…",
    statusWritingResponse: "Escribiendo la respuesta…",
    statusAggregating: "Agregando datos…",
    statusVisualizing: "Visualizando…",
    statusRetrieving: "Obteniendo datos…",
    statusQuerying: "Consultando…",
    statusSearchingWeb: "Buscando en la web…",
    userIdQueryRequired: "user_id y query son obligatorios",
    missingApiKey:
      "No hay clave de API configurada para el proveedor **{provider}**.\n\nVe a **Ajustes → Configuración de IA** para añadir tu clave e inténtalo de nuevo.",
    searchFailed: '⚠ Error en la búsqueda de la colección "{collection}": {error}',
    reasoningAggregated: "{records} registro(s) agregado(s).",
    reasoningVisualized: "{records} registro(s) visualizados de {collections} colección(es).",
    reasoningRetrievedAs: "{records} registro(s) obtenidos como {type}.",
    reasoningRetrieved: "{records} registro(s) obtenidos de {collections} colección(es).",
    reasoningWebSearched: "Búsqueda web de «{query}»: {results} resultado(s).",
    reasoningWebNone: "Búsqueda web de «{query}»: sin resultados.",
    webSearchFailed: "⚠ La búsqueda web falló: {error}",
    suggestionInsights: "¿Cuáles son las ideas clave de {collections}?",
    suggestionSummarize: "¿Puedes resumir los datos más importantes?",
    suggestionTrends: "¿Qué tendencias puedes identificar en este conjunto de datos?",
    suggestionHelp: "¿En qué puedes ayudarme?",
    suggestionOverview: "¿Puedes mostrarme un resumen de los datos disponibles?",
    suggestionAnalysis: "¿Qué tipo de análisis puedes realizar?",
    respondInLanguage: "Responde en {language}.",
    guestLimitReached:
      "You have used all {limit} guest messages for today. It resets at {resets} (UTC). Create an account to continue.",
    guestIngestionBlocked:
      "Document ingestion requires an approved account. You can still chat as a guest.",
    modelTimedOut: "El modelo no respondió a tiempo. Inténtalo de nuevo.",
    streamCutShort:
      "El modelo dejó de responder a tiempo, así que esta respuesta puede estar incompleta.",
  },
  graph: {
    root: "Raíz",
    answerSuffix: "respuesta",
    tools: {
      text_response: "Respuesta de texto",
      query: "Buscar documentos",
      aggregate: "Agregar",
      visualize: "Visualizar",
      retrieve_structured: "Recuperación estructurada",
      web_search: "Búsqueda web",
    },
    reasoning: {
      aggregateKeyword: "Palabra clave de agregación detectada.",
      visualizeKeyword: "Palabra clave de visualización detectada.",
      tableRequest: "Solicitud de tabla/lista detectada.",
      ticketRetrieval: "Recuperación de ticket/incidencia detectada.",
      productRetrieval: "Recuperación de producto/ecommerce detectada.",
      documentRetrieval: "Recuperación de documento detectada.",
      threadRetrieval: "Recuperación de hilo/conversación detectada.",
      messageRetrieval: "Recuperación de un mensaje individual detectada.",
      noCollections: "Ninguna colección seleccionada — respuesta directa.",
      identityGreeting: "Identidad o saludo — no se necesita recuperación.",
      conversationalMeta: "Solicitud conversacional o meta — no se necesita recuperación.",
      explicitWeb: "Solicitud explícita de búsqueda en internet.",
      internalBusinessData:
        "Pregunta sobre datos del negocio — buscando en la base de conocimientos.",
      recoveredNonJson: "Recuperado de una respuesta de enrutamiento no JSON.",
      fallbackDocuments:
        "Alternativa — modelo de enrutamiento no disponible; buscando en la base de conocimientos.",
      fallbackDefault: "Alternativa — modelo de enrutamiento no disponible.",
    },
  },
  audit: {
    signInRequired:
      "La auditoría sin procesar solo está disponible para cuentas autenticadas y aprobadas.",
    notApproved: "La auditoría sin procesar solo está disponible para cuentas aprobadas.",
    noTenant: "Esta cuenta no está asociada a ningún tenant.",
    tenantMismatch: "Acceso denegado: la auditoría sin procesar se limita a su propio tenant.",
    disabled: "La auditoría sin procesar está desactivada para este tenant.",
    expired: "No hay auditoría sin procesar para este turno. Caducan 30 minutos después del turno.",
  },
  presets: {
    canonicalName: "Predeterminado (todas las herramientas)",
    signInRequired: "Inicia sesión para usar los presets.",
    notApproved: "Tu cuenta está pendiente de aprobación.",
    tenantMismatch: "Acceso denegado: ese preset pertenece a otro tenant.",
    roleRequired: "Solo un OWNER o un ADMIN del tenant puede modificar los presets.",
    defaultOnly: "Los invitados solo pueden usar el preset predeterminado del tenant.",
    notFound: "Preset no encontrado.",
    invalid: "El grafo del preset no es válido.",
    nameRequired: "Se requiere un nombre de preset.",
    readOnly: "El preset canónico no se puede modificar.",
  },
  users: {
    ownerOnly: "Acceso denegado — este endpoint requiere el rol OWNER.",
    userNotFound: "Usuario no encontrado.",
    invalidRole: "Rol no válido. Roles permitidos: USER, ADMIN, OWNER.",
    ownerAllowlistOnly:
      "El rol OWNER solo puede asignarse a cuentas de la lista de superadministradores (OWNER_EMAILS).",
    superAdminRoleFixed:
      "Esta cuenta está en la lista de superadministradores: su rol OWNER no puede cambiarse.",
    selfRoleChange: "No puedes cambiar tu propio rol.",
    roleUpdated: "Rol actualizado.",
    statusUpdated: "Account status updated.",
    invalidStatus: "Invalid status. Use APPROVED, PENDING or REJECTED.",
  },
};

export default es;

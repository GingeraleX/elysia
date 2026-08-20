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
    registrationPending:
      "Cuenta creada. Un administrador debe aprobarla antes de que puedas iniciar sesión.",
    registrationPendingInvite:
      "Cuenta creada. El administrador del espacio de trabajo debe aprobarla antes de que puedas iniciar sesión.",
    inviteInvalid:
      "Este enlace de invitación no es válido, ha caducado o ya se ha utilizado. Pide uno nuevo al administrador del espacio de trabajo.",
    accountPending: "Esta cuenta está pendiente de aprobación.",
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
    statusReadingErp: "Leyendo datos de Silkode…",
    reasoningErpRead: "{records} resultados de {model} en {connection}.",
    reasoningErpReadShown: "Mostrando {shown} de {records} resultados de {model} en {connection}.",
    erpCount: {
      partners: "El número de clientes en {connection} es {records}.",
      leads: "El número de oportunidades en {connection} es {records}.",
      orders: "El número de pedidos en {connection} es {records}.",
      invoices: "El número de facturas en {connection} es {records}.",
      products: "El número de productos en {connection} es {records}.",
      generic: "El número de registros de {model} en {connection} es {records}.",
    },
    statusProposingErp: "Preparando una escritura de Silkode para aprobar…",
    reasoningErpWrite: "Escritura preparada en {model} de {connection} para aprobar: {summary}",
    erpUnsupported:
      "No puedo realizar esta operación en Silkode: solo admite lecturas y escrituras de creación/edición aprobadas, y solo para los modelos que tu owner haya habilitado. Para quitar un registro, archívalo con una edición (por ejemplo, márcalo como inactivo) o elimínalo directamente en tu CRM.",
    erpModelUnavailable:
      "Ese modelo de Silkode no está disponible en tu conexión. Solo puedo leer o proponer cambios en los modelos que tu owner haya habilitado. Pregunta por un modelo permitido o haz que un owner habilite este en la configuración de ERP.",
    erpNeedsInput:
      "Para preparar este cambio todavía necesito: {fields}. Dime el valor (para un cliente u otro registro vinculado, su nombre) y vuelve a pedírmelo.",
    erpWriteProposed:
      "He preparado este cambio en Silkode. Aún no se ha ejecutado: apruébalo en la tarjeta de aprobación de abajo para ejecutarlo, o cancélalo allí.",
    erpReadFailed:
      "No he podido leer datos de Silkode para esta solicitud, así que no hay registros que mostrar. El error de abajo explica qué ha fallado: prueba a reformular la pregunta o a pedir otros campos.",
    erpSummaryCreate: "Crear {model}",
    erpSummaryCreateNamed: "Crear {model} '{name}'",
    erpSummaryCreateMany: "Crear {count} registros en {model}",
    erpSummaryUpdate: "Actualizar {model} {ids} ({fields})",
    erpSummaryUpdateMany: "Actualizar {count} registros en {model} ({fields})",
    erpSummaryUndo: "Restaurar: {summary}",
    erpDecidedContext:
      "El usuario ya ha decidido algunas propuestas de escritura de Silkode; los resultados se enumeran abajo (executed = el cambio se aplicó, discarded = no se escribió nada, failed = no se pudo aplicar el cambio). Son decisiones pasadas, no pendientes. Cuando el usuario pregunte por un cambio reciente, responde a partir de estos resultados y de lecturas ERP en vivo, no de turnos anteriores de la conversación. No puedes aprobarlas, cancelarlas, ejecutarlas ni revertirlas tú mismo.",
    erpPendingContext:
      "El usuario tiene propuestas de escritura de Silkode esperando su decisión en la tarjeta de aprobación; ninguna se ha ejecutado todavía. No puedes aprobarlas, cancelarlas ni ejecutarlas tú mismo. Si el usuario pide deshacer, revertir o cancelar un cambio reciente, remite a estas propuestas: una pendiente puede cancelarse en la tarjeta de aprobación, mientras que un cambio ya ejecutado debe revertirse manualmente en el CRM.",
    erpErrors: {
      invalid_query: "la consulta ERP no era válida",
      invalid_response: "el ERP devolvió una respuesta ilegible",
      invalid_connection: "la conexión ERP no está configurada correctamente",
      endpoint_denied: "el endpoint ERP no está permitido",
      request_failed: "la solicitud ERP falló",
      request_timed_out: "la solicitud ERP agotó el tiempo de espera",
      redirect_refused: "el endpoint ERP redirigió la solicitud",
      access_denied: "el ERP denegó el acceso a este registro",
      response_too_large: "la respuesta ERP era demasiado grande",
      company_scope_denied: "el ámbito de empresa ERP no lo permite",
      writes_not_enabled: "las escrituras ERP no están habilitadas para esta conexión",
      cancelled: "la solicitud ERP fue cancelada",
    },
    statusThinking: "Pensando…",
    statusWritingResponse: "Escribiendo la respuesta…",
    statusAggregating: "Agregando datos…",
    statusVisualizing: "Visualizando…",
    statusRetrieving: "Obteniendo datos…",
    statusQuerying: "Consultando…",
    statusRecalling: "Recordando la conversación…",
    statusSearchingWeb: "Buscando en la web…",
    userIdQueryRequired: "user_id y query son obligatorios",
    missingApiKey:
      "No hay clave de API configurada para el proveedor **{provider}**.\n\nVe a **Ajustes → Configuración de IA** para añadir tu clave e inténtalo de nuevo.",
    searchFailed: '⚠ Error en la búsqueda de la colección "{collection}": {error}',
    reasoningAggregated: "{records} registro(s) agregado(s).",
    reasoningRecalled: "{turns} turno(s) anterior(es) recordado(s).",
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
    ingestionFailed: "El documento no se pudo añadir a la colección: {error}",
    modelBusy:
      "La IA está ocupada ahora mismo, por lo que esta respuesta está incompleta. Inténtalo de nuevo en un momento.",
    modelTimedOut: "El modelo no respondió a tiempo. Inténtalo de nuevo.",
    streamCutShort:
      "El modelo dejó de responder a tiempo, así que esta respuesta puede estar incompleta.",
    stopped: "Esta respuesta se detuvo antes de terminar.",
    treeTimeout: "La búsqueda tardó demasiado y se detuvo. Prueba con una pregunta más concreta.",
    toolFailed: "{tool} falló: {error}",
    feedbackReplayedPositive:
      "El lector consideró útil la respuesta anterior. Conserva lo que estaba bien.",
    feedbackReplayedNegative:
      "El lector no consideró útil la respuesta anterior. Corrige lo que estaba mal.",
  },
  graph: {
    root: "Raíz",
    answerSuffix: "respuesta",
    tools: {
      text_response: "Respuesta de texto",
      recall: "Recordar conversación",
      query: "Buscar documentos",
      aggregate: "Agregar",
      visualize: "Visualizar",
      retrieve_structured: "Recuperación estructurada",
      silkode: "Silkode ERP / CRM",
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
      webNotRequested: "La pregunta no pedía internet — se busca en los documentos.",
      webEscalation: "Los documentos no tenían nada sobre eso — la búsqueda fue a la web.",
      internalBusinessData:
        "Pregunta sobre datos del negocio — buscando en la base de conocimientos.",
      recoveredNonJson: "Recuperado de una respuesta de enrutamiento no JSON.",
      conversationRecall: "Pregunta sobre un turno anterior — respondo desde la conversación.",
      fallbackDocuments:
        "Alternativa — modelo de enrutamiento no disponible; buscando en la base de conocimientos.",
      ruleFired: "Una regla decidió esto.",
      fallbackDefault: "Alternativa — modelo de enrutamiento no disponible.",
    },
  },
  web: {
    heading: "## RESULTADOS DE LA BÚSQUEDA EN LA WEB (internet en vivo)",
    retrievedFor:
      'Las páginas de abajo se recuperaron hace un momento de la web pública para la búsqueda "{query}".',
    noResults: "No se devolvió ningún resultado.",
    instructionsHeading: "INSTRUCCIONES PARA ESTA RESPUESTA:",
    instructions: [
      "Responde a partir de estos resultados: son la fuente autorizada de este turno.",
      "Cita lo que uses como enlaces markdown: [título de la página](https://…), con las URL exactas de arriba.",
      "Cuando los resultados no coincidan, prefiere las páginas más recientes y di cuál has seguido.",
      "Si los resultados solo cubren la pregunta a medias, di qué falta en lugar de rellenar el hueco.",
      "NO menciones el motor de búsqueda, la llamada a la herramienta ni que se te dio una lista de resultados.",
    ],
    emptyInstructions: [
      "NO inventes fuentes, URL, fechas ni cifras.",
      "Dile al usuario que la búsqueda en la web no devolvió nada para esta consulta.",
      "Propón reformular la consulta y responde con tu propio conocimiento solo si lo presentas claramente como tal.",
    ],
    answerIn: "Escribe la respuesta en {language}, sea cual sea la lengua de las páginas.",
  },
  chart: {
    measureByLabel: "{value} por {label} de {collection}",
    countByLabel: "Recuento por {label} de {collection}",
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
    notYourMember: "Esa cuenta no es miembro de tu espacio de trabajo.",
    memberRoleFixed:
      "Desde la página de Acceso del espacio de trabajo solo se pueden gestionar miembros simples.",
    selfTarget: "No puedes hacer eso con tu propia cuenta.",
    memberRemoved: "Miembro eliminado.",
  },
};

export default es;

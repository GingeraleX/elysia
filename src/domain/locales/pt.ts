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
    registrationPending:
      "Conta criada. Um administrador tem de a aprovar antes de poder iniciar sessão.",
    registrationPendingInvite:
      "Conta criada. O administrador do espaço de trabalho precisa aprová-la antes que você possa entrar.",
    inviteInvalid:
      "Este link de convite é inválido, expirou ou já foi usado. Peça um novo ao administrador do espaço de trabalho.",
    accountPending: "Esta conta está à espera de aprovação.",
    accountRejected:
      "Esta conta não foi aprovada. Contacte o administrador se achar que é um erro.",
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
    cloudKeysRequired:
      "O modo Cloud requer estas chaves de API: {keys}. Adicione-as em Configurações → Chaves de API ou mude para o modo Local.",
  },
  ocr: {
    visionModelNotRunning:
      "⚠ O modelo de visão (slot OCR) não está em execução. A qualidade de extração de imagens/PDF será reduzida. Mude para o modo Ingestão ou Brain nas Configurações para melhores resultados.",
  },
  collections: {
    collectionNameRequired: "collection_name é obrigatório",
  },
  chat: {
    /** Shown in the trace when a requested preset was rejected and canonical ran. */
    presetUnavailable: "Esse preset não está disponível — a usar o grafo padrão.",
    statusReadingErp: "A ler dados do Silkode…",
    reasoningErpRead: "{records} resultados de {model} em {connection}.",
    reasoningErpReadShown: "Mostrando {shown} de {records} resultados de {model} em {connection}.",
    erpCount: {
      partners: "O número de clientes em {connection} é {records}.",
      leads: "O número de oportunidades em {connection} é {records}.",
      orders: "O número de pedidos em {connection} é {records}.",
      invoices: "O número de faturas em {connection} é {records}.",
      products: "O número de produtos em {connection} é {records}.",
      generic: "O número de registos de {model} em {connection} é {records}.",
    },
    statusProposingErp: "A preparar uma escrita Silkode para aprovação…",
    reasoningErpWrite: "Escrita preparada em {model} de {connection} para aprovação: {summary}",
    erpUnsupported:
      "Não posso realizar esta operação no Silkode — apenas suporta leituras e escritas de criação/edição aprovadas, e só para os modelos que o teu owner ativou. Para remover um registo, arquive-o com uma edição (por exemplo, marcando-o como inativo) ou elimine-o diretamente no seu CRM.",
    erpModelUnavailable:
      "Esse modelo do Silkode não está disponível na tua ligação. Só posso ler ou propor alterações nos modelos que o teu owner ativou. Pergunta por um modelo permitido ou pede a um owner que ative este nas definições de ERP.",
    erpNeedsInput:
      "Para preparar esta alteração ainda preciso de: {fields}. Diz-me o valor (para um cliente ou outro registo ligado, o seu nome) e pede-me novamente.",
    erpWriteProposed:
      "Preparei esta alteração no Silkode. Ainda não foi executada: aprova-a no cartão de aprovação abaixo para a executar, ou cancela-a lá.",
    erpReadFailed:
      "Não consegui ler dados do Silkode para este pedido, por isso não há registos para mostrar. O erro abaixo explica o que correu mal — tenta reformular a pergunta ou pedir outros campos.",
    erpSummaryCreate: "Criar {model}",
    erpSummaryCreateNamed: "Criar {model} '{name}'",
    erpSummaryCreateMany: "Criar {count} registros em {model}",
    erpSummaryUpdate: "Atualizar {model} {ids} ({fields})",
    erpSummaryUpdateMany: "Atualizar {count} registros em {model} ({fields})",
    erpSummaryUndo: "Restaurar: {summary}",
    erpDecidedContext:
      "O utilizador já decidiu algumas propostas de escrita Silkode; os resultados estão listados abaixo (executed = a alteração foi aplicada, discarded = nada foi escrito, failed = não foi possível aplicar a alteração). São decisões passadas, não pendentes. Quando o utilizador perguntar sobre uma alteração recente, responde a partir destes resultados e de leituras ERP em tempo real, não de turnos anteriores da conversa. Não podes aprová-las, cancelá-las, executá-las ou revertê-las tu próprio.",
    erpPendingContext:
      "O utilizador tem propostas de escrita do Silkode a aguardar a sua decisão no cartão de aprovação; nenhuma foi ainda executada. Não pode aprová-las, cancelá-las ou executá-las você mesmo. Se o utilizador pedir para desfazer, reverter ou cancelar uma alteração recente, remeta para estas propostas: uma pendente pode ser cancelada no cartão de aprovação, enquanto uma alteração já executada deve ser revertida manualmente no CRM.",
    erpErrors: {
      invalid_query: "a consulta ERP não era válida",
      invalid_response: "o ERP devolveu uma resposta ilegível",
      invalid_connection: "a ligação ERP não está configurada corretamente",
      endpoint_denied: "o endpoint ERP não é permitido",
      request_failed: "o pedido ERP falhou",
      request_timed_out: "o pedido ERP excedeu o tempo limite",
      redirect_refused: "o endpoint ERP redirecionou o pedido",
      access_denied: "o ERP negou o acesso a este registo",
      response_too_large: "a resposta ERP era demasiado grande",
      company_scope_denied: "o âmbito de empresa ERP não o permite",
      writes_not_enabled: "as escritas ERP não estão ativadas para esta ligação",
      cancelled: "o pedido ERP foi cancelado",
    },
    statusThinking: "Pensando…",
    statusWritingResponse: "Escrevendo a resposta…",
    statusAggregating: "Agregando dados…",
    statusVisualizing: "Visualizando…",
    statusRetrieving: "Recuperando dados…",
    statusQuerying: "Consultando…",
    statusRecalling: "A recordar a conversa…",
    statusSearchingWeb: "Pesquisando na web…",
    userIdQueryRequired: "user_id e query são obrigatórios",
    missingApiKey:
      "Nenhuma chave de API configurada para o provedor **{provider}**.\n\nVai a **Definições → Configuração de IA** para adicionar a tua chave e tenta novamente.",
    searchFailed: '⚠ Falha na pesquisa na coleção "{collection}": {error}',
    reasoningAggregated: "{records} registo(s) agregado(s).",
    reasoningRecalled: "{turns} turno(s) anterior(es) recordado(s).",
    reasoningVisualized: "{records} registo(s) visualizados de {collections} coleção(ões).",
    reasoningRetrievedAs: "{records} registo(s) recuperados como {type}.",
    reasoningRetrieved: "{records} registo(s) recuperados de {collections} coleção(ões).",
    reasoningWebSearched: "Pesquisa na web por «{query}»: {results} resultado(s).",
    reasoningWebNone: "Pesquisa na web por «{query}»: sem resultados.",
    webSearchFailed: "⚠ A pesquisa na web falhou: {error}",
    suggestionInsights: "Quais são as principais ideias de {collections}?",
    suggestionSummarize: "Podes resumir os dados mais importantes?",
    suggestionTrends: "Que tendências consegues identificar neste conjunto de dados?",
    suggestionHelp: "Em que me podes ajudar?",
    suggestionOverview: "Podes mostrar uma vista geral dos dados disponíveis?",
    suggestionAnalysis: "Que tipo de análises podes fazer?",
    respondInLanguage: "Responde em {language}.",
    guestLimitReached:
      "You have used all {limit} guest messages for today. It resets at {resets} (UTC). Create an account to continue.",
    guestIngestionBlocked:
      "Document ingestion requires an approved account. You can still chat as a guest.",
    ingestionFailed: "O documento não pôde ser adicionado à coleção: {error}",
    modelBusy:
      "A IA está ocupada neste momento, por isso esta resposta está incompleta. Tente novamente daqui a pouco.",
    modelTimedOut: "O modelo não respondeu a tempo. Tente novamente.",
    streamCutShort:
      "O modelo parou de responder a tempo, então esta resposta pode estar incompleta.",
    stopped: "Esta resposta foi interrompida antes de terminar.",
    treeTimeout:
      "A pesquisa demorou demasiado e foi interrompida. Tente uma pergunta mais específica.",
    toolFailed: "{tool} falhou: {error}",
    feedbackReplayedPositive:
      "O leitor achou a resposta anterior útil. Mantenha o que estava certo.",
    feedbackReplayedNegative:
      "O leitor achou a resposta anterior não útil. Corrija o que estava errado.",
  },
  graph: {
    root: "Raiz",
    answerSuffix: "resposta",
    tools: {
      text_response: "Resposta de texto",
      recall: "Recordar conversa",
      query: "Pesquisar documentos",
      aggregate: "Agregar",
      visualize: "Visualizar",
      retrieve_structured: "Recuperação estruturada",
      silkode: "Silkode ERP / CRM",
      web_search: "Pesquisa web",
    },
    reasoning: {
      aggregateKeyword: "Palavra-chave de agregação detectada.",
      visualizeKeyword: "Palavra-chave de visualização detectada.",
      tableRequest: "Pedido de tabela/lista detectado.",
      ticketRetrieval: "Recuperação de ticket/incidente detectada.",
      productRetrieval: "Recuperação de produto/ecommerce detectada.",
      documentRetrieval: "Recuperação de documento detectada.",
      threadRetrieval: "Recuperação de thread/conversa detectada.",
      messageRetrieval: "Recuperação de uma mensagem individual detectada.",
      noCollections: "Nenhuma coleção selecionada — resposta direta.",
      identityGreeting: "Identidade ou saudação — nenhuma recuperação necessária.",
      conversationalMeta: "Pedido conversacional ou meta — nenhuma recuperação necessária.",
      explicitWeb: "Pedido explícito de pesquisa na internet.",
      webNotRequested: "A pergunta não pedia internet — a procurar nos documentos.",
      webEscalation: "Os documentos não tinham nada sobre isso — a pesquisa foi para a web.",
      internalBusinessData:
        "Pergunta sobre dados do negócio — pesquisando na base de conhecimento.",
      recoveredNonJson: "Recuperado de uma resposta de roteamento não JSON.",
      conversationRecall: "Pergunta sobre um turno anterior — respondo a partir da conversa.",
      fallbackDocuments:
        "Alternativa — modelo de roteamento indisponível; pesquisando na base de conhecimento.",
      ruleFired: "Uma regra decidiu isto.",
      fallbackDefault: "Alternativa — modelo de roteamento indisponível.",
    },
  },
  web: {
    heading: "## RESULTADOS DA PESQUISA NA WEB (internet ao vivo)",
    retrievedFor:
      'As páginas abaixo foram recuperadas da web pública agora mesmo para a pesquisa "{query}".',
    noResults: "Nenhum resultado foi devolvido.",
    instructionsHeading: "INSTRUÇÕES PARA ESTA RESPOSTA:",
    instructions: [
      "Responda a partir destes resultados: são a fonte autorizada deste turno.",
      "Cite o que usar como links markdown: [título da página](https://…), com as URL exatas acima.",
      "Quando os resultados divergirem, prefira as páginas mais recentes e diga qual você seguiu.",
      "Se os resultados cobrem a pergunta só em parte, diga o que falta em vez de preencher a lacuna.",
      "NÃO mencione o motor de busca, a chamada da ferramenta nem que lhe deram uma lista de resultados.",
    ],
    emptyInstructions: [
      "NÃO invente fontes, URL, datas ou números.",
      "Diga ao utilizador que a pesquisa na web não devolveu nada para esta consulta.",
      "Proponha reformular a consulta e responda com o seu próprio conhecimento só se o apresentar claramente como tal.",
    ],
    answerIn: "Escreva a resposta em {language}, seja qual for a língua das páginas.",
  },
  chart: {
    measureByLabel: "{value} por {label} de {collection}",
    countByLabel: "Contagem por {label} de {collection}",
  },
  audit: {
    signInRequired: "A auditoria bruta só está disponível para contas autenticadas e aprovadas.",
    notApproved: "A auditoria bruta só está disponível para contas aprovadas.",
    noTenant: "Esta conta não está associada a nenhum tenant.",
    tenantMismatch: "Acesso negado — a auditoria bruta está limitada ao seu próprio tenant.",
    disabled: "A auditoria bruta está desativada para este tenant.",
    expired:
      "Não há auditoria bruta disponível para este turno. As auditorias brutas expiram 30 minutos após o turno.",
  },
  presets: {
    canonicalName: "Padrão (todas as ferramentas)",
    signInRequired: "Inicie sessão para usar presets.",
    notApproved: "A sua conta está à espera de aprovação.",
    tenantMismatch: "Acesso negado — esse preset pertence a outro tenant.",
    roleRequired: "Apenas um OWNER ou um ADMIN do tenant pode alterar presets.",
    defaultOnly: "Os convidados só podem usar o preset padrão do tenant.",
    notFound: "Preset não encontrado.",
    invalid: "O grafo do preset é inválido.",
    nameRequired: "É necessário um nome de preset.",
    readOnly: "O preset canónico não pode ser modificado.",
  },
  users: {
    ownerOnly: "Acesso negado — este endpoint exige a função OWNER.",
    userNotFound: "Usuário não encontrado.",
    invalidRole: "Função inválida. Funções permitidas: USER, ADMIN, OWNER.",
    ownerAllowlistOnly:
      "A função OWNER só pode ser atribuída a contas da lista de superadministradores (OWNER_EMAILS).",
    superAdminRoleFixed:
      "Esta conta está na lista de superadministradores — a função OWNER não pode ser alterada.",
    selfRoleChange: "Você não pode alterar a própria função.",
    roleUpdated: "Função atualizada.",
    statusUpdated: "Account status updated.",
    invalidStatus: "Invalid status. Use APPROVED, PENDING or REJECTED.",
    notYourMember: "Essa conta não é membro do seu espaço de trabalho.",
    memberRoleFixed:
      "Apenas membros simples podem ser gerenciados na página de Acesso do espaço de trabalho.",
    selfTarget: "Você não pode fazer isso com a sua própria conta.",
    memberRemoved: "Membro removido.",
  },
};

export default pt;

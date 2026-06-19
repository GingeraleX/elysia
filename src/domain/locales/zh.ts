import type { Messages } from "./types";

const zh: Messages = {
  auth: {
    emailPasswordRequired: "电子邮件和密码为必填项",
    passwordTooShort: "密码至少需要6个字符",
    passwordMustContainLettersAndNumbers: "密码必须同时包含字母和数字",
    userAlreadyExists: "该电子邮件已存在用户",
    registrationSuccessful: "用户注册成功",
    registrationFailed: "注册失败，请重试。",
    invalidEmailOrPassword: "电子邮件或密码无效",
    loginFailed: "登录失败，请重试。",
    userHasNoTenants: "该用户没有租户",
    registrationPending: "Account created. A super-admin must approve it before you can sign in.",
    accountPending: "This account is awaiting super-admin approval.",
    accountRejected: "该账户未获批准。如果您认为这是错误的，请联系管理员。",
  },
  validation: {
    missingRequiredFields: "缺少必填字段",
    missingTenantId: "缺少 tenant_id",
    missingUserId: "缺少 user_id",
    missingCollectionName: "缺少 collection_name",
    invalidJson: "无效的 JSON",
  },
  tenant: {
    couldNotResolve: "无法解析您的租户。请确保您的账户已完全初始化，然后重试。",
  },
  apiKeys: {
    geminiRequired:
      "云模式需要 Gemini API 密钥。请在设置 → API 密钥中添加您的 gemini_api_key，或切换到本地模式。",
    cloudKeysRequired:
      "云模式需要以下 API 密钥：{keys}。请在设置 → API 密钥中添加，或切换到本地模式。",
  },
  ocr: {
    visionModelNotRunning:
      "⚠ 视觉模型（OCR 槽位）未运行。图片/PDF 提取质量将降低。请在设置中切换到摄入或 Brain 模式以获得最佳效果。",
  },
  collections: {
    collectionNameRequired: "collection_name 为必填项",
  },
  // NOTE: chat section intentionally untranslated (frontend picker exposes
  // en/it/de/fr/es/pt only) — falls back to English until translated.
  chat: {
    /** Shown in the trace when a requested preset was rejected and canonical ran. */
    presetUnavailable: "该预设不可用 — 使用默认图。",
    statusThinking: "Thinking…",
    statusWritingResponse: "Writing response…",
    statusAggregating: "Aggregating…",
    statusVisualizing: "Visualizing…",
    statusRetrieving: "Retrieving…",
    statusQuerying: "Querying…",
    statusSearchingWeb: "Searching the web…",
    userIdQueryRequired: "user_id and query are required",
    missingApiKey:
      "No API key configured for provider **{provider}**.\n\nGo to **Settings → AI Configuration** to add your API key, then try again.",
    searchFailed: '⚠ Search failed for collection "{collection}": {error}',
    reasoningAggregated: "Aggregated {records} record(s).",
    reasoningVisualized: "Visualized {records} record(s) from {collections} collection(s).",
    reasoningRetrievedAs: "Retrieved {records} record(s) as {type}.",
    reasoningRetrieved: "Retrieved {records} record(s) from {collections} collection(s).",
    reasoningWebSearched: "Found {results} web result(s) for “{query}”.",
    reasoningWebNone: "No web results found for “{query}”.",
    webSearchFailed: "⚠ Web search failed: {error}",
    suggestionInsights: "What are the key insights from {collections}?",
    suggestionSummarize: "Can you summarize the most important data points?",
    suggestionTrends: "What trends can you identify in this dataset?",
    suggestionHelp: "What can you help me with?",
    suggestionOverview: "Can you show me an overview of the available data?",
    suggestionAnalysis: "What kind of analysis can you perform?",
    respondInLanguage: "Respond in {language}.",
    guestLimitReached:
      "You have used all {limit} guest messages for today. It resets at {resets} (UTC). Create an account to continue.",
    guestIngestionBlocked:
      "Document ingestion requires an approved account. You can still chat as a guest.",
    modelTimedOut: "模型未能及时响应，请重试。",
    streamCutShort: "模型未能及时完成响应，此回答可能不完整。",
  },
  graph: {
    root: "根节点",
    answerSuffix: "回答",
    tools: {
      text_response: "文本回答",
      query: "搜索文档",
      aggregate: "聚合",
      visualize: "可视化",
      retrieve_structured: "结构化检索",
      web_search: "网络搜索",
    },
    reasoning: {
      aggregateKeyword: "检测到聚合关键词。",
      visualizeKeyword: "检测到可视化关键词。",
      tableRequest: "检测到表格/列表请求。",
      ticketRetrieval: "检测到工单/问题检索。",
      productRetrieval: "检测到产品/电商检索。",
      documentRetrieval: "检测到文档检索。",
      threadRetrieval: "检测到线程/对话检索。",
      messageRetrieval: "检测到单条消息检索。",
      noCollections: "未选择集合 — 直接回答。",
      identityGreeting: "身份或问候 — 无需检索。",
      conversationalMeta: "对话或元请求 — 无需检索。",
      explicitWeb: "明确的互联网请求。",
      internalBusinessData: "业务数据问题 — 正在搜索知识库。",
      recoveredNonJson: "从非 JSON 路由回答中恢复。",
      fallbackDocuments: "回退 — 路由模型不可用；正在搜索知识库。",
      fallbackDefault: "回退 — 路由模型不可用。",
    },
  },
  audit: {
    signInRequired: "原始审计仅对已登录且已批准的账户开放。",
    notApproved: "原始审计仅对已批准的账户开放。",
    noTenant: "此账户未关联任何租户。",
    tenantMismatch: "禁止访问 — 原始审计仅限您所属的租户。",
    disabled: "此租户已禁用原始审计。",
    expired: "本轮没有可用的原始审计。原始审计在轮次结束后 30 分钟过期。",
  },
  presets: {
    canonicalName: "默认（所有工具）",
    signInRequired: "请登录后使用预设。",
    notApproved: "您的账户正在等待审核。",
    tenantMismatch: "禁止访问 — 该预设属于其他租户。",
    roleRequired: "只有 OWNER 或租户 ADMIN 才能修改预设。",
    defaultOnly: "访客只能使用租户的默认预设。",
    notFound: "未找到预设。",
    invalid: "预设图无效。",
    nameRequired: "预设名称是必填项。",
    readOnly: "规范预设不可修改。",
  },
  users: {
    ownerOnly: "Forbidden — this endpoint requires the OWNER role.",
    userNotFound: "User not found.",
    invalidRole: "Invalid role. Allowed roles: USER, ADMIN, OWNER.",
    ownerAllowlistOnly:
      "The OWNER role can only be assigned to super-admin allowlisted accounts (OWNER_EMAILS).",
    superAdminRoleFixed:
      "This account is on the super-admin allowlist — its OWNER role cannot be changed.",
    selfRoleChange: "You cannot change your own role.",
    roleUpdated: "Role updated.",
    statusUpdated: "Account status updated.",
    invalidStatus: "Invalid status. Use APPROVED, PENDING or REJECTED.",
  },
};

export default zh;

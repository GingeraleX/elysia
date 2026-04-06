import type { Messages } from "./types";

const ja: Messages = {
  auth: {
    emailPasswordRequired: "メールアドレスとパスワードが必要です",
    passwordTooShort: "パスワードは6文字以上である必要があります",
    passwordMustContainLettersAndNumbers: "パスワードには英字と数字の両方を含める必要があります",
    userAlreadyExists: "このメールアドレスのユーザーは既に存在します",
    registrationSuccessful: "ユーザーが正常に登録されました",
    registrationFailed: "登録に失敗しました。再度お試しください。",
    invalidEmailOrPassword: "メールアドレスまたはパスワードが無効です",
    loginFailed: "ログインに失敗しました。再度お試しください。",
    userHasNoTenants: "ユーザーにテナントがありません",
    registrationPending: "Account created. A super-admin must approve it before you can sign in.",
    accountPending: "This account is awaiting super-admin approval.",
    accountRejected:
      "このアカウントは承認されませんでした。誤りだと思われる場合は管理者に連絡してください。",
  },
  validation: {
    missingRequiredFields: "必須フィールドが不足しています",
    missingTenantId: "tenant_id がありません",
    missingUserId: "user_id がありません",
    missingCollectionName: "collection_name がありません",
    invalidJson: "無効なJSON",
  },
  tenant: {
    couldNotResolve:
      "テナントを解決できませんでした。アカウントが完全に初期化されていることを確認して、再度お試しください。",
  },
  apiKeys: {
    geminiRequired:
      "クラウドモードにはGemini APIキーが必要です。設定 → APIキーにgemini_api_keyを追加するか、ローカルモードに切り替えてください。",
    cloudKeysRequired:
      "クラウドモードには次のAPIキーが必要です：{keys}。設定 → APIキーに追加するか、ローカルモードに切り替えてください。",
  },
  ocr: {
    visionModelNotRunning:
      "⚠ ビジョンモデル（OCRスロット）が実行されていません。画像/PDF抽出の品質が低下します。最良の結果を得るには、設定でインジェストまたはBrainモードに切り替えてください。",
  },
  collections: {
    collectionNameRequired: "collection_name は必須です",
  },
  // NOTE: chat section intentionally untranslated (frontend picker exposes
  // en/it/de/fr/es/pt only) — falls back to English until translated.
  chat: {
    /** Shown in the trace when a requested preset was rejected and canonical ran. */
    presetUnavailable: "そのプリセットは利用できません — デフォルトのグラフを使用します。",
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
    modelTimedOut: "モデルが時間内に応答しませんでした。もう一度お試しください。",
    streamCutShort: "モデルが時間内に応答を打ち切ったため、この回答は不完全な可能性があります。",
  },
  graph: {
    root: "ルート",
    answerSuffix: "の回答",
    tools: {
      text_response: "テキスト回答",
      query: "ドキュメント検索",
      aggregate: "集計",
      visualize: "可視化",
      retrieve_structured: "構造化取得",
      web_search: "ウェブ検索",
    },
    reasoning: {
      aggregateKeyword: "集計キーワードを検出しました。",
      visualizeKeyword: "可視化キーワードを検出しました。",
      tableRequest: "表／一覧の要求を検出しました。",
      ticketRetrieval: "チケット／課題の取得を検出しました。",
      productRetrieval: "商品／ECの取得を検出しました。",
      documentRetrieval: "ドキュメントの取得を検出しました。",
      threadRetrieval: "スレッド／会話の取得を検出しました。",
      messageRetrieval: "個別メッセージの取得を検出しました。",
      noCollections: "コレクションが未選択のため、直接回答します。",
      identityGreeting: "自己紹介や挨拶のため、検索は不要です。",
      conversationalMeta: "会話的・メタ的な要求のため、検索は不要です。",
      explicitWeb: "明示的なインターネット検索の要求です。",
      internalBusinessData: "業務データに関する質問のため、ナレッジベースを検索します。",
      recoveredNonJson: "JSON以外のルーティング回答から復元しました。",
      fallbackDocuments:
        "フォールバック — ルーティングモデルを利用できないため、ナレッジベースを検索します。",
      fallbackDefault: "フォールバック — ルーティングモデルを利用できません。",
    },
  },
  audit: {
    signInRequired: "生の監査は、サインイン済みで承認されたアカウントでのみ利用できます。",
    notApproved: "生の監査は承認済みアカウントでのみ利用できます。",
    noTenant: "このアカウントはテナントに属していません。",
    tenantMismatch: "アクセス拒否 — 生の監査は自テナントに限定されます。",
    disabled: "このテナントでは生の監査が無効です。",
    expired: "このターンの生の監査はありません。生の監査はターン後30分で失効します。",
  },
  presets: {
    canonicalName: "デフォルト（すべてのツール）",
    signInRequired: "プリセットを使うにはサインインしてください。",
    notApproved: "アカウントは承認待ちです。",
    tenantMismatch: "アクセス拒否 — そのプリセットは別のテナントのものです。",
    roleRequired: "プリセットを変更できるのは OWNER またはテナントの ADMIN だけです。",
    defaultOnly: "ゲストはテナントのデフォルトプリセットのみ利用できます。",
    notFound: "プリセットが見つかりません。",
    invalid: "プリセットのグラフが無効です。",
    nameRequired: "プリセット名は必須です。",
    readOnly: "カノニカルプリセットは変更できません。",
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

export default ja;

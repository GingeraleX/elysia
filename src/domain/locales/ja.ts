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
    registrationPending:
      "Account created. An administrator has to approve it before you can sign in.",
    registrationPendingInvite:
      "アカウントを作成しました。サインインするにはワークスペース管理者の承認が必要です。",
    inviteInvalid:
      "この招待リンクは無効か、期限切れか、すでに使用されています。ワークスペース管理者に新しいリンクを依頼してください。",
    accountPending: "This account is waiting for approval.",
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
    statusReadingErp: "Silkodeのデータを読み取り中…",
    reasoningErpRead: "{connection} の {model} に {records} 件の結果があります。",
    reasoningErpReadShown:
      "{connection} の {model} の {records} 件のうち {shown} 件を表示しています。",
    erpCount: {
      partners: "{connection} の顧客数は {records} 件です。",
      leads: "{connection} のリード数は {records} 件です。",
      orders: "{connection} の注文数は {records} 件です。",
      invoices: "{connection} の請求書数は {records} 件です。",
      products: "{connection} の製品数は {records} 件です。",
      generic: "{connection} の {model} のレコード数は {records} 件です。",
    },
    statusProposingErp: "Silkodeの書き込みを承認用に準備中…",
    reasoningErpWrite: "{connection} の {model} への書き込みを承認用に準備しました: {summary}",
    erpUnsupported:
      "Silkode ではこの操作を実行できません。対応しているのは読み取りと承認済みの作成／編集のみで、オーナーが有効にしたモデルに限られます。レコードを削除するには、編集でアーカイブする（例：非アクティブに設定）か、CRM 側で直接削除してください。",
    erpModelUnavailable:
      "その Silkode モデルはご利用の接続では利用できません。オーナーが有効にしたモデルのみ読み取りや変更の提案ができます。許可されたモデルについてお尋ねいただくか、オーナーに ERP 設定でこのモデルを有効にしてもらってください。",
    erpNeedsInput:
      "この変更を準備するには、まだ次の情報が必要です: {fields}。値（顧客などの関連レコードの場合はその名前）を教えて、再度ご依頼ください。",
    erpWriteProposed:
      "Silkode にこの変更を準備しました。まだ実行されていません。下の承認カードで承認すると実行されます。そこでキャンセルすることもできます。",
    erpReadFailed:
      "このリクエストでは Silkode からデータを読み取れなかったため、表示できるレコードがありません。下のエラーが原因を説明しています。質問を言い換えるか、他のフィールドについて尋ねてみてください。",
    erpSummaryCreate: "{model}を作成",
    erpSummaryCreateNamed: "{model} '{name}'を作成",
    erpSummaryCreateMany: "{model}に{count}件のレコードを作成",
    erpSummaryUpdate: "{model} {ids}を更新（{fields}）",
    erpSummaryUpdateMany: "{model}の{count}件のレコードを更新（{fields}）",
    erpSummaryUndo: "元に戻す: {summary}",
    erpDecidedContext:
      "ユーザーはすでに一部の Silkode 書き込み提案を決定しています。結果は以下のとおりです（executed = 変更が適用された、discarded = 何も書き込まれなかった、failed = 変更を適用できなかった）。これらは保留中ではなく過去の決定です。ユーザーが最近の変更について尋ねた場合は、以前の会話ターンではなく、これらの結果とライブ ERP 読み取りに基づいて回答してください。あなた自身はそれらを承認、取消、実行、または元に戻すことはできません。",
    erpPendingContext:
      "ユーザーには承認カードで決定を待っている Silkode の書き込み提案があります。まだ実行されたものはありません。あなた自身がそれらを承認・取消・実行することはできません。ユーザーが最近の変更を取り消・差し戻し・キャンセルしたいと言った場合は、これらの提案を参照してください。保留中の提案は承認カードで取消でき、すでに実行された変更は CRM 側で手動で差し戻す必要があります。",
    erpErrors: {
      invalid_query: "ERP クエリが不正でした",
      invalid_response: "ERP が読み取れない応答を返しました",
      invalid_connection: "ERP 接続が正しく構成されていません",
      endpoint_denied: "ERP エンドポイントは許可されていません",
      request_failed: "ERP リクエストが失敗しました",
      request_timed_out: "ERP リクエストがタイムアウトしました",
      redirect_refused: "ERP エンドポイントがリクエストをリダイレクトしました",
      access_denied: "ERP がこのレコードへのアクセスを拒否しました",
      response_too_large: "ERP 応答が大きすぎました",
      company_scope_denied: "ERP 会社スコープでは許可されていません",
      writes_not_enabled: "この接続では ERP 書き込みが有効になっていません",
      cancelled: "ERP リクエストがキャンセルされました",
    },
    statusThinking: "Thinking…",
    statusWritingResponse: "Writing response…",
    statusAggregating: "Aggregating…",
    statusVisualizing: "Visualizing…",
    statusRetrieving: "Retrieving…",
    statusQuerying: "Querying…",
    statusRecalling: "会話を呼び出しています…",
    statusSearchingWeb: "Searching the web…",
    userIdQueryRequired: "user_id and query are required",
    missingApiKey:
      "No API key configured for provider **{provider}**.\n\nGo to **Settings → AI Configuration** to add your API key, then try again.",
    searchFailed: '⚠ Search failed for collection "{collection}": {error}',
    reasoningAggregated: "Aggregated {records} record(s).",
    reasoningRecalled: "過去のやり取り {turns} 件を呼び出しました。",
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
    ingestionFailed: "ドキュメントをコレクションに追加できませんでした: {error}",
    modelBusy:
      "現在AIが混み合っています。そのため、この回答は不完全です。片刻してからもう一度お試しください。",
    modelTimedOut: "モデルが時間内に応答しませんでした。もう一度お試しください。",
    streamCutShort: "モデルが時間内に応答を打ち切ったため、この回答は不完全な可能性があります。",
    stopped: "この回答は完了前に停止されました。",
    treeTimeout: "検索に時間がかかりすぎたため中止しました。もう少し絞った質問をお試しください。",
    toolFailed: "{tool} が失敗しました: {error}",
    feedbackReplayedPositive:
      "読者は前回の回答を有益と判断しました。うまくいった点を残してください。",
    feedbackReplayedNegative:
      "読者は前回の回答を有益でないと判断しました。間違っている点を直してください。",
  },
  graph: {
    root: "ルート",
    answerSuffix: "の回答",
    tools: {
      text_response: "テキスト回答",
      recall: "会話の呼び出し",
      query: "ドキュメント検索",
      aggregate: "集計",
      visualize: "可視化",
      retrieve_structured: "構造化取得",
      silkode: "Silkode ERP / CRM",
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
      webNotRequested: "質問はインターネットを求めていません — ドキュメントを検索します。",
      webEscalation: "ドキュメントにはその情報がなかったため — 検索はウェブに切り替えられました。",
      internalBusinessData: "業務データに関する質問のため、ナレッジベースを検索します。",
      recoveredNonJson: "JSON以外のルーティング回答から復元しました。",
      conversationRecall: "前のやり取りに関する質問 — 会話から回答します。",
      fallbackDocuments:
        "フォールバック — ルーティングモデルを利用できないため、ナレッジベースを検索します。",
      ruleFired: "ルールによって決定されました。",
      fallbackDefault: "フォールバック — ルーティングモデルを利用できません。",
    },
  },
  web: {
    heading: "## WEB検索結果（ライブのインターネット）",
    retrievedFor: "以下のページは、先ほど公開ウェブから検索「{query}」で取得されました。",
    noResults: "結果が返りませんでした。",
    instructionsHeading: "この回答への指示:",
    instructions: [
      "これらの結果から回答してください。このターンではこれらが正式な情報源です。",
      "使用したものは markdown リンクで引用してください: [ページタイトル](https://…)、URL は上記のものをそのまま使います。",
      "結果が食い違う場合は、より新しいページを選び、どのページに従ったかを明記してください。",
      "結果が質問の一部しかカバーしていない場合は、埋めるのではなく不足している内容を述べてください。",
      "検索エンジン、ツールの呼び出し、結果一覧を渡されたことについては言及しないでください。",
    ],
    emptyInstructions: [
      "情報源、URL、日付、数字を捏造しないでください。",
      "この検索ではウェブ検索が何も返さなかったことをユーザーに伝えてください。",
      "質問の言い換えを提案し、明らかに自身の知識に基づく回答として提示した場合にのみ、それで答えてください。",
    ],
    answerIn: "ページの言語がどうであれ、回答は{language}で書いてください。",
  },
  chart: {
    measureByLabel: "{collection} の {value}（{label} 別）",
    countByLabel: "{collection} の件数（{label} 別）",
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
    notYourMember: "そのアカウントはワークスペースのメンバーではありません。",
    memberRoleFixed: "ワークスペースのアクセスページで管理できるのは一般メンバーのみです。",
    selfTarget: "自分のアカウントに対してこの操作はできません。",
    memberRemoved: "メンバーを削除しました。",
  },
};

export default ja;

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
  },
  ocr: {
    visionModelNotRunning:
      "⚠ ビジョンモデル（OCRスロット）が実行されていません。画像/PDF抽出の品質が低下します。最良の結果を得るには、設定でインジェストまたはBrainモードに切り替えてください。",
  },
  collections: {
    collectionNameRequired: "collection_name は必須です",
  },
};

export default ja;


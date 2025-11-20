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
  },
  validation: {
    missingRequiredFields: "缺少必填字段",
    missingTenantId: "缺少 tenant_id",
    missingUserId: "缺少 user_id",
    missingCollectionName: "缺少 collection_name",
    invalidJson: "无效的 JSON",
  },
  tenant: {
    couldNotResolve:
      "无法解析您的租户。请确保您的账户已完全初始化，然后重试。",
  },
  apiKeys: {
    geminiRequired:
      "云模式需要 Gemini API 密钥。请在设置 → API 密钥中添加您的 gemini_api_key，或切换到本地模式。",
  },
  ocr: {
    visionModelNotRunning:
      "⚠ 视觉模型（OCR 槽位）未运行。图片/PDF 提取质量将降低。请在设置中切换到摄入或 Brain 模式以获得最佳效果。",
  },
  collections: {
    collectionNameRequired: "collection_name 为必填项",
  },
};

export default zh;


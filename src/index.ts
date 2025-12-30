import Elysia, { t } from "elysia";
import { jwt } from "@elysiajs/jwt";
import { cors } from "@elysiajs/cors";
import * as bcrypt from "bcrypt";
import { WeaviateService } from "./weaviate/service";
import { createSettingsRoutes } from "./routes/settings";
import { createAdminUsersRoutes } from "./routes/admin-users";
import { createModelCatalogRoutes } from "./routes/model-catalog";
import { createThemeRoutes } from "./routes/theme";
import { createSystemConfigRoutes } from "./routes/system-config";
import createCollectionRoutes from "./routes/collections";
import createDataImportRoutes from "./routes/data-import";
import createFeedbackRoutes from "./routes/feedback";
import createUtilRoutes from "./routes/util";
import createToolsRoutes from "./routes/tools";
import { createDiagnosticsRoutes } from "./routes/diagnostics";
import { createApiRoutes, applyModelConfig, syncSlotState, processingMode, stackMode } from "./routes/api";
import createTreeConfigRoutes, { peekTreeConfig } from "./routes/tree-config";
import createDbRoutes from "./routes/db";
import { buildModelsResponse } from "./services/modelRegistry";
import { buildSystemMessage, type AgentPersona } from "./services/brain/BrainService";
import type { EnvRecord } from "./services/brain/BrainService";
import { decideIntent } from "./services/AgentService";
import { searchWeb, buildWebSearchContext, toWebSourceCard, isWebSearchConfigured, type WebSearchResult } from "./services/SearxngService";
import { extractPage, detectGlobalContext, detectLocalContext, sleep, RouterConnectionError, type ExtractedRecord } from "./services/ingestion/IngestionEngine";
import { sanitizeTitle } from "./services/ConversationTitle";
import { toolLabel, leafNodeId, type GraphNode, type GraphPayload, type EdgePayload } from "./services/turnGraph";
import { reasoningText } from "./services/graphModel";
import { retrievalQuery } from "./services/queryContext";
import { preprocessFile } from "./services/ingestion/FilePreprocessor";
import { analyseCollection } from "./services/CollectionAnalysisService";
import { EmbeddingService } from "./services/EmbeddingService";
import { setIngestionActive } from "./services/slotState";
import type { ProcessingMode } from "./services/modelRegistry";
import { resolveEmbedModel, resolveModelEndpoint, getMaxOutputTokens, LOCAL_EMBED_MODELS, CLOUD_EMBED_MODELS } from "./services/modelRegistry";
import type { ModelEndpoint } from "./services/modelRegistry";
import {
  defaultBackendConfig,
  defaultFrontendConfig,
  checkSettings,
} from "./config/defaults";
import type { FrontendConfig } from "./config/defaults";

import prisma from "./services/prisma";
import { toWeaviateClassName } from "./services/collectionNameUtils";
import { plog, plogSection, fmtBytes, b64Bytes, logInfo } from "./services/PipelineLogger";
import { detectLocale, getMessages } from "./locales";
import { isSuperAdminEmail } from "./middleware/super-admin";
import { consumeGuestMessage, clientIp } from "./services/guestQuota";

// Validate JWT_SECRET at startup — fail fast, never use a default
const jwtSecret = process.env.JWT_SECRET;
if (!jwtSecret || jwtSecret.length < 32) {
  console.error("FATAL: JWT_SECRET must be set and be at least 32 characters.");
  console.error("  Set it in backend/.env: JWT_SECRET=<random-32+-chars>");
  process.exit(1);
}

// Initialize services
const weaviateService = new WeaviateService();

// ── Smart conversation recall helper ────────────────────────────────────────
// Only injects history when the user's query references prior context
// (pronouns, "again", "continue", "that", etc.). Fresh questions get 0 history tokens.
const REFERENTIAL_PATTERNS =
  /\b(that|this|those|these|it|they|them|again|continue|more|previous|earlier|above|before|last|you said|you mentioned|follow.?up|the others?|the differences?|differences? between|compared?)\b/i;

function buildConversationMessages(
  query: string,
  history: Array<{ role?: string; content?: string; type?: string; text?: string }>
): Array<{ role: string; content: string }> {
  if (!history || history.length === 0) return [];
  if (!REFERENTIAL_PATTERNS.test(query)) return [];

  // Include last 4 turns max (2 user + 2 assistant) to stay token-efficient
  const recent = history.slice(-4);
  return recent
    .map((t) => ({
      role: (t.role === "assistant" || t.type === "system") ? "assistant" : "user",
      content: (t.content || t.text || "").slice(0, 500),
    }))
    .filter((m) => m.content.length > 0);
}

// ============================================
// BACKEND SETUP
// ============================================

logInfo("\n📡 BACKEND STARTING UP");
logInfo("============================================================");
logInfo("🔗 Connecting to Weaviate...");

// Initialize Weaviate
weaviateService.initializeSchema().then(() => {
  logInfo("✅ SCHEMA INITIALIZATION COMPLETE");
  logInfo("✅ Weaviate ready");
  logInfo("============================================================");
}).catch(err => {
  console.error("❌ Weaviate initialization failed:", err);
  logInfo("⚠️  Backend starting anyway, but Weaviate operations will fail");
});

// ─── Chart-building helper ────────────────────────────────────────────────
// Used by the visualize branch in /ws/query.
// Tries to build a BarPayload from arbitrary Weaviate records.
// Strategy 1: if there's a label field + numeric field → plot label→value.
// Strategy 2: count occurrences of a categorical field.
// Returns null when records have no usable fields.
function tryBuildBarChart(
  items: unknown[],
  collectionName: string,
  query: string
): { title: string; description: string; x_axis_label: string; y_axis_label: string; data: { x_labels: (string | number)[]; y_values: { [k: string]: number[] } } } | null {
  if (!items || items.length === 0) return null;

  const SKIP = new Set(["uuid", "_REF_ID", "ELYSIA_SUMMARY", "chunk_spans", "raw_details"]);
  const sample = items[0] as Record<string, unknown>;
  const keys = Object.keys(sample).filter((k) => !SKIP.has(k) && !k.startsWith("_"));

  // Find numeric fields (values that parse as finite numbers)
  const numericKeys = keys.filter((k) => {
    const v = sample[k];
    return typeof v === "number" && isFinite(v as number);
  });

  // Find short string label fields (categorical, not long-form text)
  const labelKeys = keys.filter((k) => {
    const v = sample[k];
    return typeof v === "string" && (v as string).length <= 60 && (v as string).length > 0;
  });

  // Strategy 1: label + numeric → scatter/bar of value per label
  if (labelKeys.length > 0 && numericKeys.length > 0) {
    const labelKey = labelKeys[0];
    const valueKey = numericKeys[0];
    const slice = (items as Record<string, unknown>[]).slice(0, 20);
    const x_labels = slice.map((i) => String(i[labelKey] ?? ""));
    const y_values: { [k: string]: number[] } = {};
    y_values[valueKey] = slice.map((i) => Number(i[valueKey] ?? 0));
    return {
      title: query.slice(0, 60),
      description: `${valueKey} by ${labelKey} from ${collectionName}`,
      x_axis_label: labelKey,
      y_axis_label: valueKey,
      data: { x_labels, y_values },
    };
  }

  // Strategy 2: count by a categorical label field
  if (labelKeys.length > 0) {
    const labelKey = labelKeys[0];
    const counts: Record<string, number> = {};
    for (const item of items as Record<string, unknown>[]) {
      const val = String(item[labelKey] ?? "unknown");
      counts[val] = (counts[val] ?? 0) + 1;
    }
    const sorted = Object.entries(counts)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 15);
    const x_labels = sorted.map(([k]) => k);
    const y_values: { [k: string]: number[] } = { count: sorted.map(([, v]) => v) };
    return {
      title: query.slice(0, 60),
      description: `Count by ${labelKey} from ${collectionName}`,
      x_axis_label: labelKey,
      y_axis_label: "count",
      data: { x_labels, y_values },
    };
  }

  return null;
}

// ─── DocumentPayload mapper ───────────────────────────────────────────────
// Transforms a raw Weaviate record into the DocumentPayload shape that
// DocumentDisplay expects. Works for any collection schema — uses best-effort
// field extraction for title, author, date, content.
function toDocumentPayload(
  item: Record<string, unknown>,
  collectionName: string
): Record<string, unknown> {
  const str = (v: unknown): string =>
    typeof v === "string" ? v : typeof v === "number" ? String(v) : "";

  // Title: try common field names in priority order
  const title =
    str(item.doc_title ?? item.title ?? item.name ?? item.subject ??
        item.product_name ?? item.service_name ?? item.service ?? item.heading) ||
    str(item.content).slice(0, 80) ||
    str(item.ELYSIA_SUMMARY).slice(0, 80) ||
    "Document";

  // Author: try common author fields
  const author = str(
    item.doc_author ?? item.author ?? item.ticket_author ??
    item.message_author ?? item.created_by ?? item.owner
  );

  // Date: try common date fields
  const date = str(
    item.doc_date ?? item.primary_date ?? item.created_at ??
    item.ticket_updated_at ?? item.date
  );

  // Content preview: main text field
  const content = str(
    item.content ?? item.ELYSIA_SUMMARY ?? item.description ??
    item.product_description ?? item.summary ?? item.body
  );

  return {
    title,
    author,
    date,
    content,
    category: str(item.category),
    collection_name: collectionName,
    chunk_spans: [],
    _REF_ID: str(item._uuid ?? item._REF_ID),
  };
}

// ─── Collection list mapper ───────────────────────────────────────────────
// Shared by /collections/:user_id/list and /guest/collections so both the
// signed-in tenant view and the guest showcase render identical payloads.
/** A stored Collection row as returned by WeaviateService.getTenantCollections. */
interface CollectionListRow {
  uuid?: string;
  name?: string;
  weaviate_collection_name?: string;
  record_count?: number;
  status?: string;
  embedder_model?: string;
  embedder_provider?: string;
  metadata_json?: string;
  created_at?: string;
  [key: string]: unknown;
}

/** Inbound WebSocket message payload — parsed JSON of unknown shape. */
type WsInbound = Record<string, unknown>;

function formatCollectionList(collections: CollectionListRow[]): Record<string, unknown>[] {
  return collections.map((col) => {
    let embedModel = col.embedder_model || "";
    const embedProvider = col.embedder_provider || "";
    // Fallback: extract from metadata_json if the direct field is empty
    if (!embedModel && col.metadata_json) {
      try {
        const meta = JSON.parse(col.metadata_json);
        if (meta.embedder_model) embedModel = meta.embedder_model;
      } catch { /* ignore parse errors */ }
    }
    return {
      id: col.uuid,
      name: col.name,
      display_name: col.name,
      weaviate_collection_name: col.weaviate_collection_name,
      total: col.record_count ?? 0,
      record_count: col.record_count,
      status: col.status,
      processed: col.status === "analyzed",
      embedder_provider: embedProvider,
      embedder_model: embedModel,
      metadata_json: col.metadata_json || null,
      created_at: col.created_at,
    };
  });
}

// Create app
const app = new Elysia()
  .use(cors())
  .use(jwt({
    name: "jwt",
    secret: jwtSecret,
  }))
  .decorate("prisma", prisma)
  .decorate("weaviateService", weaviateService)

  // ============================================
  // AUTHENTICATION ENDPOINTS
  // ============================================

  // Register endpoint
  .post("/auth/register", async ({ body, prisma, weaviateService, set, headers }) => {
    // Detect locale from Accept-Language header (outside try block for error handling)
    const locale = detectLocale(headers["accept-language"]);
    const msg = getMessages(locale);
    
    try {
      const { email, password, company_name } = body;

      // Validate input
      if (!email || !password) {
        set.status = 400;
        return {
          success: false,
          message: msg.auth.emailPasswordRequired,
        };
      }

      if (password.length < 6) {
        set.status = 400;
        return {
          success: false,
          message: msg.auth.passwordTooShort,
        };
      }

      if (!/(?=.*[a-zA-Z])(?=.*\d)/.test(password)) {
        set.status = 400;
        return {
          success: false,
          message: msg.auth.passwordMustContainLettersAndNumbers,
        };
      }

      // Check if user already exists
      const existingUser = await prisma.user.findUnique({
        where: { email },
      });

      if (existingUser) {
        set.status = 400;
        return {
          success: false,
          message: msg.auth.userAlreadyExists,
        };
      }

      // Hash password
      const passwordHash = await bcrypt.hash(password, 10);

      // Generate tenant ID first
      const tenantId = `tenant-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
      const tenantName = company_name || email.split("@")[0];

      // Create user in PostgreSQL with tenantId.
      // `status` starts PENDING: registration is open to the internet, so a new
      // account cannot reach any AI feature (or GPU budget) until an OWNER
      // approves it. Allowlisted super-admins skip the queue.
      const autoApproved = isSuperAdminEmail(email);
      const user = await prisma.user.create({
        data: {
          email,
          passwordHash,
          name: tenantName,
          tenantId: tenantId,
          role: "ADMIN",
          status: autoApproved ? "APPROVED" : "PENDING",
          approvedAt: autoApproved ? new Date() : null,
          approvedBy: autoApproved ? "allowlist" : null,
        },
      });

      // Create tenant in Weaviate

      await weaviateService.createTenant(tenantId, tenantName, user.id);

      // Create default ADMIN role in Weaviate
      const adminRoleId = `role-admin-${tenantId}`;
      await weaviateService.createRole(adminRoleId, tenantId, "admin", [
        "read_collections",
        "write_collections",
        "delete_collections",
        "manage_users",
        "manage_roles",
      ]);

      // Assign user to tenant with ADMIN role
      await weaviateService.assignUserToTenant(user.id, tenantId, adminRoleId);

      // Create default config with placeholder/working data
      const defaultConfigId = `config-${tenantId}-default`;
      await weaviateService.saveTenantConfig({
        id: defaultConfigId,
        tenant_id: tenantId,
        user_id: user.id,
        name: "Default Config",
        is_default: true,
      });

      return {
        success: true,
        // The UI renders `message` verbatim, so a pending signup explains itself
        // without needing a new screen.
        message: autoApproved ? msg.auth.registrationSuccessful : msg.auth.registrationPending,
        status: user.status,
        tenant_id: tenantId,
        user_id: user.id,
        user: {
          id: user.id,
          email: user.email,
          name: user.name,
        },
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : "Registration failed";
      console.error("[AUTH] Registration error:", message);
      set.status = 500;
      return {
        success: false,
        message: msg.auth.registrationFailed,
      };
    }
  }, {
    body: t.Object({
      email: t.String({ format: "email" }),
      password: t.String(),
      company_name: t.Optional(t.String()),
    }),
  })

  // Login endpoint
  .post("/auth/login", async ({ body, jwt, prisma, weaviateService, set, headers }) => {
    // Detect locale from Accept-Language header
    const locale = detectLocale(headers["accept-language"]);
    const msg = getMessages(locale);
    
    try {
      const { email, password } = body;

      // Validate input
      if (!email || !password) {
        set.status = 400;
        return {
          success: false,
          message: msg.auth.emailPasswordRequired,
        };
      }

      // Find user by email
      const user = await prisma.user.findUnique({
        where: { email },
      });

      if (!user) {
        set.status = 401;
        return {
          success: false,
          message: msg.auth.invalidEmailOrPassword,
        };
      }

      // Verify password
      const isPasswordValid = await bcrypt.compare(password, user.passwordHash);
      if (!isPasswordValid) {
        set.status = 401;
        return {
          success: false,
          message: msg.auth.invalidEmailOrPassword,
        };
      }

      // ── Approval gate ──────────────────────────────────────────────────
      // A self-registered account cannot sign in until a super-admin approves
      // it. Allowlisted emails auto-approve here too, which heals accounts that
      // were created before this gate existed.
      let accountStatus = String(user.status || "APPROVED").toUpperCase();
      if (isSuperAdminEmail(user.email) && accountStatus !== "APPROVED") {
        await prisma.user.update({
          where: { id: user.id },
          data: { status: "APPROVED", approvedAt: new Date(), approvedBy: "allowlist" },
        });
        accountStatus = "APPROVED";
      }
      if (accountStatus !== "APPROVED") {
        set.status = 403;
        return {
          success: false,
          status: accountStatus,
          message:
            accountStatus === "REJECTED"
              ? msg.auth.accountRejected
              : msg.auth.accountPending,
        };
      }

      // Get user's tenant - prefer PostgreSQL, fallback to Weaviate
      let primaryTenantId = user.tenantId;
      let userRole = user.role || "USER";

      // Super-admin allowlist always holds OWNER — force-promote on login
      // (this is the only path to the Users & Roles management screens)
      if (isSuperAdminEmail(user.email) && userRole !== "OWNER") {
        await prisma.user.update({
          where: { id: user.id },
          data: { role: "OWNER" },
        });
        userRole = "OWNER";
      }
      
      // If no tenantId in PostgreSQL, check Weaviate (for legacy users)
      if (!primaryTenantId) {
        const userTenants = await weaviateService.getUserTenants(user.id);
        primaryTenantId = userTenants[0]?.tenant_id || null;
        
        // Update user with tenantId from Weaviate if found
        if (primaryTenantId) {
          await prisma.user.update({
            where: { id: user.id },
            data: { tenantId: primaryTenantId },
          });
        }
      }

      // Create JWT token. `exp` is mandatory: tokens used to be issued with no
      // expiry at all, so a leaked token stayed valid forever.
      const tokenTtlHours = Math.max(1, parseInt(process.env.JWT_TTL_HOURS ?? "24", 10) || 24);
      const token = await jwt.sign({
        userId: user.id,
        email: user.email,
        tenantId: primaryTenantId,
        role: userRole,
        exp: Math.floor(Date.now() / 1000) + tokenTtlHours * 3600,
      });

      set.status = 200;
      return {
        success: true,
        access_token: token,
        token_type: "Bearer",
        expires_in: tokenTtlHours * 3600,
        user: {
          id: user.id,
          email: user.email,
          name: user.name,
          tenantId: primaryTenantId,
          role: userRole,
        },
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : "Login failed";
      console.error("[AUTH] Login error:", message);
      set.status = 500;
      return {
        success: false,
        message: msg.auth.loginFailed,
      };
    }
  }, {
    body: t.Object({
      email: t.String({ format: "email" }),
      password: t.String(),
    }),
  })

  // ============================================
  // USER INITIALIZATION
  // ============================================

  .post("/init/user/:user_id", async ({ params, prisma, weaviateService, set }) => {
    try {
      const { user_id } = params;

      logInfo(`\n🔧 INITIALIZING USER: ${user_id}`);

      // Check if user exists in PostgreSQL
      const user = await prisma.user.findUnique({
        where: { id: user_id },
      });

      if (user) {
        logInfo(`✅ User found in PostgreSQL: ${user.email}`);
        
        // Real authenticated user - get their tenants from Weaviate
        let userTenants = await weaviateService.getUserTenants(user_id);
        let primaryTenant = userTenants?.[0];

        // If user has no tenant, create one
        if (!primaryTenant) {
          console.warn(`⚠️  User has no tenant, creating one...`);
          
          let tenantId = user.tenantId;
          
          if (!tenantId) {
            tenantId = `tenant-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
            await prisma.user.update({
              where: { id: user_id },
              data: { tenantId: tenantId },
            });
            logInfo(`✅ Updated PostgreSQL user with tenantId: ${tenantId}`);
          }

          const tenantName = user.name || user.email.split("@")[0];
          await weaviateService.createTenant(tenantId, tenantName, user.id);
          logInfo(`✅ Created tenant in Weaviate: ${tenantId}`);

          const adminRoleId = `role-admin-${tenantId}`;
          await weaviateService.createRole(adminRoleId, tenantId, "admin", [
            "read_collections", "write_collections", "delete_collections",
            "manage_users", "manage_roles",
          ]);

          await weaviateService.assignUserToTenant(user.id, tenantId, adminRoleId);

          // Create default config
          const defaultConfigId = `config-${tenantId}-default`;
          await weaviateService.saveTenantConfig({
            id: defaultConfigId,
            tenant_id: tenantId,
            user_id: user_id,
            name: "Default Config",
            is_default: true,
          });
          logInfo(`✅ Created default config: ${defaultConfigId}`);

          userTenants = await weaviateService.getUserTenants(user_id);
          primaryTenant = userTenants?.[0];
        }

        if (primaryTenant) {
          logInfo(`✅ User initialized with tenant: ${primaryTenant.tenant_id}`);

          // Load the user's default config
          const tenantId = primaryTenant.tenant_id;
          const configs = await weaviateService.getTenantConfigs(tenantId);
          const defaultConfigMeta = configs.find((c: { is_default?: boolean }) => c.is_default) || configs[0];
          
          let backendCfg = defaultBackendConfig(
            defaultConfigMeta?.uuid || `config-${tenantId}-default`
          );
          let frontendCfg = defaultFrontendConfig();

          if (defaultConfigMeta?.uuid) {
            const loaded = await weaviateService.getTenantConfig(defaultConfigMeta.uuid);
            if (loaded) {
              backendCfg = loaded.backend;
              frontendCfg = loaded.frontend;
            }
          }

          return {
            success: true,
            error: "",
            user_exists: true,
            user_id: user.id,
            tenant_id: tenantId,
            config: backendCfg,
            frontend_config: frontendCfg,
            correct_settings: checkSettings(backendCfg.settings),
          };
        }
      }

      // Guest mode or user not found
      const guestConfig = defaultBackendConfig(`guest-config-${user_id}`);
      const guestFrontend = defaultFrontendConfig();
      return {
        success: true,
        error: "",
        user_exists: false,
        config: guestConfig,
        frontend_config: guestFrontend,
        correct_settings: checkSettings(guestConfig.settings),
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : "Initialization failed";
      console.error("[INIT] User initialization error:", message);
      set.status = 500;
      return {
        success: false,
        error: message,
        user_exists: false,
        config: null,
        frontend_config: null,
        correct_settings: {
          base_model: false,
          base_provider: false,
          complex_model: false,
          complex_provider: false,
          wcd_url: false,
          wcd_api_key: false,
        },
      };
    }
  })

  // ============================================
  // TREE/CONVERSATION INITIALIZATION
  // ============================================

  /**
   * Initialize a conversation tree for a user
   * This is called when starting a new conversation or loading an existing one
   */
  .post("/init/tree/:user_id/:conversation_id", async ({ params, body, weaviateService, set }) => {
    try {
      const { user_id, conversation_id } = params;
      const requestData = body;

      logInfo(`\n🌳 INITIALIZING TREE FOR CONVERSATION: ${conversation_id}`);
      logInfo(`   User: ${user_id}`);
      logInfo(`   Low memory: ${requestData?.low_memory || false}`);

      // Get user's tenant to verify access
      const userTenants = await weaviateService.getUserTenants(user_id);
      let tenantId: string | null = userTenants?.[0]?.tenant_id ?? null;

      // Fallback: if Weaviate has no tenant for this user, check PostgreSQL
      // (handles fresh deployments, migrated users, or Weaviate data loss)
      if (!tenantId) {
        console.warn(`⚠️  getUserTenants empty for ${user_id}, falling back to PostgreSQL`);
        const pgUser = await prisma.user.findUnique({ where: { id: user_id } });
        if (pgUser?.tenantId) {
          tenantId = pgUser.tenantId;
          logInfo(`[init/tree] Resolved tenantId from PostgreSQL: ${tenantId}`);
        }
      }

      if (!tenantId) {
        // Guest (device fingerprint): no UserTenantRole and no Postgres user. The
        // tree itself is tenant-independent, so let guests create conversations
        // against the showcase tenant instead of refusing outright.
        tenantId = await weaviateService.getShowcaseTenantId();
        if (tenantId) logInfo(`[init/tree] Guest session — using showcase tenant: ${tenantId}`);
      }

      if (!tenantId) {
        console.warn(`⚠️  User has no tenants: ${user_id}`);
        set.status = 401;
        return {
          conversation_id: conversation_id,
          error: "User has no associated tenants",
          tree: null,
        };
      }
      logInfo(`✅ User authenticated with tenant: ${tenantId}`);

      // Return a DecisionTreeNode tree that matches frontend/app/types/objects.ts DecisionTreeNode
      // Mirrors the tree structure returned by remote/elysia init/tree/:user_id/:conversation_id
      // FlowDisplay uses this as base_tree; updateTree() traverses it on each tree_update message.
      // Node IDs must match the decision keys used in /ws/query tree_update payloads.
      // Registered tools are unique per branch: React Flow maps React nodes by
      // id, so duplicated ids (every branch used to own a "text_response"
      // child) made the flow view highlight the wrong Write Response node and
      // broke the turn-to-turn leaf lookup.
      const baseTree = {
        id: "root",
        name: "Query Router",
        description: "Routes your query to the most appropriate tool",
        instruction: "",
        reasoning: "",
        branch: false,
        options: {
          text_response: {
            id: "text_response",
            name: "Text Response",
            description: "Answers conversational questions and greetings directly",
            instruction: "",
            reasoning: "",
            branch: false,
            options: {},
          },
          query: {
            id: "query",
            name: "Search Documents",
            description: "Retrieves relevant records via vector search, then synthesises an answer",
            instruction: "",
            reasoning: "",
            branch: false,
            options: {
              query_text_response: {
                id: "query_text_response",
                name: "Write Response",
                description: "Generates a direct answer from the retrieved documents",
                instruction: "",
                reasoning: "",
                branch: false,
                options: {},
              },
            },
          },
          aggregate: {
            id: "aggregate",
            name: "Aggregate",
            description: "Performs statistical aggregation: count, sum, average, group-by",
            instruction: "",
            reasoning: "",
            branch: false,
            options: {
              aggregate_text_response: {
                id: "aggregate_text_response",
                name: "Write Response",
                description: "Summarises the aggregated statistics",
                instruction: "",
                reasoning: "",
                branch: false,
                options: {},
              },
            },
          },
          visualize: {
            id: "visualize",
            name: "Visualise",
            description: "Retrieves data and renders it as a bar chart, line chart, or scatter plot",
            instruction: "",
            reasoning: "",
            branch: false,
            options: {
              visualize_text_response: {
                id: "visualize_text_response",
                name: "Write Response",
                description: "Describes the visualised data in natural language",
                instruction: "",
                reasoning: "",
                branch: false,
                options: {},
              },
            },
          },
          retrieve_structured: {
            id: "retrieve_structured",
            name: "Base.query",
            description: "Retrieves and displays records as structured cards (tickets, products, documents)",
            instruction: "",
            reasoning: "",
            branch: false,
            options: {
              retrieve_structured_text_response: {
                id: "retrieve_structured_text_response",
                name: "Write Response",
                description: "Generates context around the retrieved records",
                instruction: "",
                reasoning: "",
                branch: false,
                options: {},
              },
            },
          },
          // Registered whenever the deployment has SearXNG credentials; there is
          // no UI toggle and the decision agent picks it on its own.
          web_search: {
            id: "web_search",
            name: "Web Search",
            description:
              "Searches the live internet through the SearXNG instance (search.arcanode.io) " +
              "and answers from the pages found, with citations.",
            instruction: "",
            reasoning: "",
            branch: false,
            options: {
              web_search_text_response: {
                id: "web_search_text_response",
                name: "Write Response",
                description: "Writes the answer from the web results, with citations",
                instruction: "",
                reasoning: "",
                branch: false,
                options: {},
              },
            },
          },
        },
      };

      logInfo(`✅ Tree initialized for conversation`);

      return {
        conversation_id: conversation_id,
        tree: baseTree,
        error: "",
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : "Failed to initialize tree";
      console.error("❌ Error initializing tree:", message);
      set.status = 500;
      return {
        conversation_id: params.conversation_id,
        error: message,
        tree: null,
      };
    }
  }, {
    body: t.Object({
      low_memory: t.Optional(t.Boolean()),
    }),
  })

  // ============================================
  // COLLECTIONS ENDPOINTS
  // ============================================

  .get("/collections/:user_id/list", async ({ params, weaviateService, headers }) => {
    try {
      const { user_id } = params;

      // Detect locale from Accept-Language header
      const locale = detectLocale(headers["accept-language"]);
      const msg = getMessages(locale);

      logInfo(`\n📋 FETCHING COLLECTIONS FOR USER: ${user_id}`);

      // Get user's tenants from Weaviate
      const userTenants = await weaviateService.getUserTenants(user_id);
      
      if (!userTenants || userTenants.length === 0) {
        console.warn(`⚠️  User has no tenants: ${user_id}`);
        return { 
          success: true,
          collections: [],
          message: msg.auth.userHasNoTenants,
        };
      }

      // Get primary tenant (first one)
      const primaryTenantId = userTenants[0].tenant_id;
      logInfo(`✅ User belongs to tenant: ${primaryTenantId}`);

      // Get all collections for this tenant from Weaviate
      const collections = await weaviateService.getTenantCollections(primaryTenantId);
      
      logInfo(`✅ Found ${collections.length} collections`);

      return {
        success: true,
        collections: formatCollectionList(collections),
        tenant_id: primaryTenantId,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : "Error fetching collections";
      console.error("❌ Error fetching collections:", message);
      return { success: false, error: message, collections: [] };
    }
  })

  // Guest showcase — the Data page has no tenant of its own, so guest mode
  // reads the collections of the demo/showcase tenant instead of an empty list.
  // Resolved via GUEST_TENANT_ID, or the tenant with the most collections.
  .get("/guest/collections", async ({ weaviateService, headers }) => {
    try {
      const locale = detectLocale(headers["accept-language"]);
      const msg = getMessages(locale);

      const showcaseTenantId = await weaviateService.getShowcaseTenantId();
      if (!showcaseTenantId) {
        console.warn("⚠️  Guest collections requested but no showcase tenant exists");
        return { success: true, collections: [], message: msg.auth.userHasNoTenants };
      }

      logInfo(`\n📋 FETCHING GUEST COLLECTIONS FROM TENANT: ${showcaseTenantId}`);
      const collections = await weaviateService.getTenantCollections(showcaseTenantId);
      logInfo(`✅ Found ${collections.length} guest collections`);

      return {
        success: true,
        collections: formatCollectionList(collections),
        tenant_id: showcaseTenantId,
        guest: true,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : "Error fetching guest collections";
      console.error("❌ Error fetching guest collections:", message);
      return { success: false, error: message, collections: [] };
    }
  })

  // ============================================
  // CONFIG MANAGEMENT ENDPOINTS
  // ============================================

  // Get available models (including embed model catalog)
  .get("/user/config/models", async () => {
    return {
      success: true,
      error: "",
      models: buildModelsResponse(),
      embed_models: {
        local: LOCAL_EMBED_MODELS.map(m => ({ value: m.value, label: m.label, dims: m.dims })),
        cloud: CLOUD_EMBED_MODELS.map(m => ({ value: m.value, label: m.label, dims: m.dims, provider: m.provider })),
      },
    };
  })

  // Get user config list
  .get("/user/config/:user_id/list", async ({ params, weaviateService, set }) => {
    try {
      const { user_id } = params;
      logInfo(`\n📋 FETCHING CONFIGS FOR USER: ${user_id}`);

      const userTenants = await weaviateService.getUserTenants(user_id);
      if (!userTenants || userTenants.length === 0) {
        return { success: true, error: "", configs: [], warnings: ["User has no tenants"] };
      }

      const tenantId = userTenants[0].tenant_id;
      const configs = await weaviateService.getTenantConfigs(tenantId);

      const formattedConfigs = configs.map((cfg: { uuid?: string; config_name?: string; is_default?: boolean; updated_at?: string }) => ({
        config_id: cfg.uuid,
        name: cfg.config_name || "Default Configuration",
        default: cfg.is_default ?? false,
        last_update_time: cfg.updated_at || new Date().toISOString(),
      }));

      // Deduplicate by config_id
      const seen = new Set();
      const unique = formattedConfigs.filter((c) => {
        if (seen.has(c.config_id)) return false;
        seen.add(c.config_id);
        return true;
      });

      return { success: true, error: "", configs: unique, warnings: [] };
    } catch (error) {
      const message = error instanceof Error ? error.message : "Failed to get configs";
      console.error("❌ Error fetching configs:", message);
      set.status = 500;
      return { success: false, error: message, configs: [], warnings: [] };
    }
  })

  // Get current user config (default/active)
  .get("/user/config/:user_id", async ({ params, weaviateService, set }) => {
    try {
      const { user_id } = params;
      logInfo(`\n📖 FETCHING CURRENT CONFIG FOR USER: ${user_id}`);

      const userTenants = await weaviateService.getUserTenants(user_id);
      if (!userTenants || userTenants.length === 0) {
        const cfg = defaultBackendConfig(`guest-config-${user_id}`);
        const fe = defaultFrontendConfig();
        return { error: "", config: cfg, frontend_config: fe };
      }

      const tenantId = userTenants[0].tenant_id;
      const configs = await weaviateService.getTenantConfigs(tenantId);
      const defaultMeta = configs.find((c: { is_default?: boolean }) => c.is_default) || configs[0];

      if (defaultMeta?.uuid) {
        const loaded = await weaviateService.getTenantConfig(defaultMeta.uuid);
        if (loaded) {
          syncSlotState(loaded.backend?.settings as unknown as Record<string, unknown> | undefined);
          return { error: "", config: loaded.backend, frontend_config: loaded.frontend };
        }
      }

      const cfg = defaultBackendConfig(`config-${tenantId}-default`);
      const fe = defaultFrontendConfig();
      return { error: "", config: cfg, frontend_config: fe };
    } catch (error) {
      const message = error instanceof Error ? error.message : "Failed to get config";
      console.error("❌ Error fetching current config:", message);
      set.status = 500;
      return { error: message, config: null, frontend_config: null };
    }
  })

  // Get single config by ID
  .get("/user/config/:user_id/:config_id", async ({ params, weaviateService, set }) => {
    try {
      const { config_id } = params;
      logInfo(`\n📖 FETCHING CONFIG: ${config_id}`);

      const loaded = await weaviateService.getTenantConfig(config_id);
      if (!loaded) {
        set.status = 404;
        return { success: false, error: "Config not found", config: null, frontend_config: null, warnings: [] };
      }

      syncSlotState(loaded.backend?.settings as unknown as Record<string, unknown> | undefined);
      return { success: true, error: "", config: loaded.backend, frontend_config: loaded.frontend, warnings: [] };
    } catch (error) {
      const message = error instanceof Error ? error.message : "Failed to get config";
      console.error("❌ Error fetching config:", message);
      set.status = 500;
      return { success: false, error: message, config: null, frontend_config: null, warnings: [] };
    }
  })

  // Load config endpoint (alias - loads and returns full config)
  .get("/user/config/:user_id/:config_id/load", async ({ params, weaviateService, set }) => {
    try {
      const { user_id, config_id } = params;
      logInfo(`\n📖 LOADING CONFIG: ${config_id} for user: ${user_id}`);

      const loaded = await weaviateService.getTenantConfig(config_id);
      if (!loaded) {
        set.status = 404;
        return { success: false, error: "Config not found", config: null, frontend_config: null, warnings: ["Config not found"] };
      }

      syncSlotState(loaded.backend?.settings as unknown as Record<string, unknown> | undefined);
      return { success: true, error: "", config: loaded.backend, frontend_config: loaded.frontend, warnings: [] };
    } catch (error) {
      const message = error instanceof Error ? error.message : "Failed to load config";
      console.error("❌ Error loading config:", message);
      set.status = 500;
      return { success: false, error: message, config: null, frontend_config: null, warnings: [message] };
    }
  })

  // Save/update config
  .post("/user/config/:user_id/:config_id", async ({ params, body, weaviateService, prisma, set }) => {
    try {
      const { user_id } = params;
      let { config_id } = params;
      const data = body;

      if (!config_id || config_id === "undefined" || config_id === "null") {
        config_id = `config-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
      }

      logInfo(`\n💾 SAVING CONFIG: ${config_id} FOR USER: ${user_id}`);

      let userTenants = await weaviateService.getUserTenants(user_id);

      if (!userTenants || userTenants.length === 0) {
        const user = await prisma.user.findUnique({ where: { id: user_id } });
        if (!user) {
          set.status = 404;
          return { success: false, error: "User not found", config: null, frontend_config: null, warnings: [] };
        }
        const tenantId = user.tenantId || `tenant-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
        if (!user.tenantId) {
          await prisma.user.update({ where: { id: user_id }, data: { tenantId } });
        }
        await weaviateService.createTenant(tenantId, user.name || user.email.split("@")[0], user.id);
        const adminRoleId = `role-admin-${tenantId}`;
        await weaviateService.createRole(adminRoleId, tenantId, "admin", ["read_collections","write_collections","delete_collections","manage_users","manage_roles"]);
        await weaviateService.assignUserToTenant(user.id, tenantId, adminRoleId);
        userTenants = await weaviateService.getUserTenants(user_id);
      }

      if (!userTenants || userTenants.length === 0) {
        set.status = 400;
        return { success: false, error: "User has no tenants", config: null, frontend_config: null, warnings: [] };
      }

      const tenantId = userTenants[0].tenant_id;

      // Extract BackendConfig and FrontendConfig from request body
      // The frontend sends { name, config: BackendConfig, frontend_config: FrontendConfig, default: bool }
      const backendData = data?.config || data;
      const frontendData = data?.frontend_config;
      const configName = data?.name || backendData?.name || "Configuration";
      const isDefault = data?.default ?? false;

      // Ensure at most one config is the default for this tenant.
      // Before writing, clear the is_default flag on all other configs.
      if (isDefault) {
        await weaviateService.clearDefaultConfigs(tenantId, config_id);
      }

      await weaviateService.saveTenantConfig({
        id: config_id,
        tenant_id: tenantId,
        user_id: user_id,
        name: configName,
        is_default: isDefault,
        backend: backendData,
        frontend: frontendData,
      });

      // ── Auto-apply local model config ─────────────────────────────────────
      // When the user saves Settings while in local mode, immediately hot-swap
      // any slots whose model changed — only changed slots are restarted.
      if (processingMode === "local") {
        const s = backendData?.settings ?? {};
        // Sync slotState first so applyModelConfig can correctly detect unchanged slots
        syncSlotState(s as Record<string, unknown>);
        const flash = (s.LOCAL_BASE_MODEL    as string | undefined) || undefined;
        const brain = (s.LOCAL_COMPLEX_MODEL as string | undefined) || undefined;
        const ocr   = (s.LOCAL_OCR_MODEL     as string | undefined) || undefined;
        if (flash || brain || ocr) {
          applyModelConfig({ flash, brain, ocr })
            .then((swaps) => {
              const changed = swaps.filter(r => r.spawned).map(r => r.slot);
              if (changed.length > 0)
                logInfo(`🔄  Config save triggered model swap: [${changed.join(", ")}]`);
            })
            .catch((e) => console.warn("⚠️  applyModelConfig after config save failed:", e));
        }
      }

      // Return the saved config
      const saved = await weaviateService.getTenantConfig(config_id);
      const backend = saved?.backend || defaultBackendConfig(config_id);
      const frontend = saved?.frontend || defaultFrontendConfig();

      return { success: true, error: "", config: backend, frontend_config: frontend, warnings: [] };
    } catch (error) {
      const message = error instanceof Error ? error.message : "Failed to save config";
      console.error("❌ Error saving config:", message);
      set.status = 500;
      return { success: false, error: message, config: null, frontend_config: null, warnings: [] };
    }
  }, {
    body: t.Optional(t.Object({
      name: t.Optional(t.String()),
      config: t.Optional(t.Any()),
      frontend_config: t.Optional(t.Any()),
      default: t.Optional(t.Boolean()),
    })),
  })

  // Create new config
  .post("/user/config/:user_id/new", async ({ params, weaviateService, set }) => {
    try {
      const { user_id } = params;
      const newConfigId = `config-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
      logInfo(`\n✨ CREATING NEW CONFIG: ${newConfigId} FOR USER: ${user_id}`);

      const userTenants = await weaviateService.getUserTenants(user_id);
      if (!userTenants || userTenants.length === 0) {
        set.status = 400;
        return { success: false, error: "User has no tenants", config: null, frontend_config: null, warnings: [] };
      }

      const tenantId = userTenants[0].tenant_id;

      await weaviateService.saveTenantConfig({
        id: newConfigId,
        tenant_id: tenantId,
        user_id: user_id,
        name: "New Config",
        is_default: false,
      });

      const saved = await weaviateService.getTenantConfig(newConfigId);
      const backend = saved?.backend || defaultBackendConfig(newConfigId);
      const frontend = saved?.frontend || defaultFrontendConfig();

      return { success: true, error: "", config: backend, frontend_config: frontend, warnings: [] };
    } catch (error) {
      const message = error instanceof Error ? error.message : "Failed to create config";
      console.error("❌ Error creating config:", message);
      set.status = 500;
      return { success: false, error: message, config: null, frontend_config: null, warnings: [] };
    }
  })

  // Delete config
  .delete("/user/config/:user_id/:config_id", async ({ params, weaviateService, set }) => {
    try {
      const { user_id, config_id } = params;
      logInfo(`\n🗑️  DELETING CONFIG: ${config_id} FOR USER: ${user_id}`);

      await weaviateService.deleteTenantConfig(config_id);
      return { success: true, error: "", warnings: [] };
    } catch (error) {
      const message = error instanceof Error ? error.message : "Failed to delete config";
      console.error("❌ Error deleting config:", message);
      set.status = 500;
      return { success: false, error: message, warnings: [message] };
    }
  })

  // Update frontend config only (save_trees_to_weaviate, timeouts, etc.)
  // Mirrors: remote/elysia/elysia/api/routes/user_config.py update_frontend_config
  .patch("/user/config/frontend_config/:user_id", async ({ params, body, weaviateService, set }) => {
    try {
      const { user_id } = params;

      const userTenants = await weaviateService.getUserTenants(user_id);
      if (!userTenants || userTenants.length === 0) {
        set.status = 400;
        return { error: "User has no tenants" };
      }

      const tenantId = userTenants[0].tenant_id;
      const configs = await weaviateService.getTenantConfigs(tenantId);
      const defaultMeta = configs.find((c: { is_default?: boolean }) => c.is_default) || configs[0];

      if (!defaultMeta?.uuid) {
        set.status = 404;
        return { error: "No config found for user" };
      }

      await weaviateService.saveTenantConfig({
        id: defaultMeta.uuid,
        tenant_id: tenantId,
        user_id,
        frontend: body as Partial<FrontendConfig>,
      });

      return { error: "" };
    } catch (error) {
      const message = error instanceof Error ? error.message : "Failed to update frontend config";
      set.status = 500;
      return { error: message };
    }
  }, {
    body: t.Object({
      save_trees_to_weaviate: t.Optional(t.Boolean()),
      save_configs_to_weaviate: t.Optional(t.Boolean()),
      tree_timeout: t.Optional(t.Number()),
      client_timeout: t.Optional(t.Number()),
      save_location_weaviate_is_local: t.Optional(t.Boolean()),
      save_location_weaviate_is_custom: t.Optional(t.Boolean()),
      save_location_wcd_url: t.Optional(t.String()),
      save_location_wcd_api_key: t.Optional(t.String()),
      save_location_local_weaviate_port: t.Optional(t.Number()),
      save_location_local_weaviate_grpc_port: t.Optional(t.Number()),
      save_location_custom_http_host: t.Optional(t.String()),
      save_location_custom_http_port: t.Optional(t.Number()),
      save_location_custom_http_secure: t.Optional(t.Boolean()),
      save_location_custom_grpc_host: t.Optional(t.String()),
      save_location_custom_grpc_port: t.Optional(t.Number()),
      save_location_custom_grpc_secure: t.Optional(t.Boolean()),
    }),
  })

  // ============================================
  // DB / CONVERSATION TREE ENDPOINTS
  // ============================================

  // Get saved trees (conversations) for a user
  .get("/db/:user_id/saved_trees", async ({ params, weaviateService, set }) => {
    try {
      const { user_id } = params;
      logInfo(`\n🌳 FETCHING SAVED TREES FOR USER: ${user_id}`);

      // Get user's tenant — guests fall back to the showcase tenant
      const tenantId = await weaviateService.resolveTenantForUser(user_id);

      if (!tenantId) {
        // No tenants at all = no conversations, return empty (not an error)
        return { trees: {}, error: "" };
      }
      const trees = await weaviateService.getSavedTrees(user_id, tenantId);

      logInfo(`✅ Found ${Object.keys(trees).length} saved trees`);
      return { trees, error: "" };
    } catch (error) {
      const message = error instanceof Error ? error.message : "Failed to get saved trees";
      console.error("❌ Error fetching saved trees:", message);
      set.status = 500;
      return { trees: {}, error: message };
    }
  })

  // Load a specific conversation tree
  .get("/db/:user_id/load_tree/:conversation_id", async ({ params, weaviateService, set }) => {
    try {
      const { user_id, conversation_id } = params;
      logInfo(`\n📖 LOADING TREE: ${conversation_id} FOR USER: ${user_id}`);

      const rebuild = await weaviateService.loadTree(user_id, conversation_id);

      logInfo(`✅ Tree loaded with ${rebuild.length} messages`);
      return { rebuild, error: "" };
    } catch (error) {
      const message = error instanceof Error ? error.message : "Failed to load tree";
      console.error("❌ Error loading tree:", message);
      set.status = 500;
      return { rebuild: [], error: message };
    }
  })

  // Save a conversation tree
  .post("/db/:user_id/save_tree/:conversation_id", async ({ params, body, weaviateService, set }) => {
    try {
      const { user_id, conversation_id } = params;
      const data = (body ?? {}) as { title?: string; rebuild?: unknown[]; tree_data?: unknown[] };
      logInfo(`\n💾 SAVING TREE: ${conversation_id} FOR USER: ${user_id}`);

      // Get user's tenant — guests persist under the showcase tenant, keyed by
      // their device fingerprint, so their history never leaks between visitors.
      const tenantId = await weaviateService.resolveTenantForUser(user_id);

      if (!tenantId) {
        set.status = 400;
        return { error: "User has no associated tenants" };
      }

      await weaviateService.saveTree(
        conversation_id,
        user_id,
        tenantId,
        data?.title || "Untitled",
        data?.rebuild || data?.tree_data || []
      );

      logInfo(`✅ Tree saved`);
      return { error: "" };
    } catch (error) {
      const message = error instanceof Error ? error.message : "Failed to save tree";
      console.error("❌ Error saving tree:", message);
      set.status = 500;
      return { error: message };
    }
  })

  // Delete a conversation tree
  .delete("/db/:user_id/delete_tree/:conversation_id", async ({ params, weaviateService, set }) => {
    try {
      const { user_id, conversation_id } = params;
      logInfo(`\n🗑️  DELETING TREE: ${conversation_id} FOR USER: ${user_id}`);

      await weaviateService.deleteTree(user_id, conversation_id);

      logInfo(`✅ Tree deleted`);
      return { error: "" };
    } catch (error) {
      const message = error instanceof Error ? error.message : "Failed to delete tree";
      console.error("❌ Error deleting tree:", message);
      set.status = 500;
      return { error: message };
    }
  })

  // ============================================
  // DIAGNOSTIC ENDPOINT
  // ============================================

  // List all registered routes
  .get("/api/routes", async () => {
    return {
      success: true,
      timestamp: new Date().toISOString(),
      routes: {
        auth: [
          "POST /auth/register",
          "POST /auth/login",
        ],
        initialization: [
          "POST /init/user/:user_id",
          "POST /init/tree/:user_id/:conversation_id",
        ],
        collections: [
          "GET /collections/:user_id/list",
          "GET /api/collections/:user_id",
          "POST /api/import/upload",
          "POST /api/import/analyze",
          "POST /api/import/confirm",
          "POST /api/import/discard",
        ],
        dataImport: [
          "POST /api/import/start",
          "POST /api/import/analyze",
          "GET /api/import/status/:importId",
          "GET /api/import/supported-types",
        ],
        config: [
          "GET /user/config/models",
          "GET /user/config/:user_id/list",
          "GET /user/config/:user_id/:config_id",
          "GET /user/config/:user_id/:config_id/load",
          "POST /user/config/:user_id/:config_id",
          "POST /user/config/:user_id/new",
          "DELETE /user/config/:user_id/:config_id",
          "PATCH /user/config/frontend_config/:user_id",
        ],
        db: [
          "GET /db/:user_id/saved_trees",
          "GET /db/:user_id/load_tree/:conversation_id",
          "POST /db/:user_id/save_tree/:conversation_id",
          "DELETE /db/:user_id/delete_tree/:conversation_id",
        ],
        settings: [
          "GET /settings/user/:userId",
          "PATCH /settings/user/:userId",
          "GET /settings/admin/:tenantId",
          "PATCH /settings/admin/:tenantId",
          "GET /settings/owner",
          "PATCH /settings/owner",
        ],
        system: [
          "GET /system/config",
          "GET /system/config/:section",
          "PATCH /system/config/:section",
          "POST /system/config/validate",
          "GET /system/health",
          "GET /system/config/schema",
        ],
        websocket: [
          "WS /ws/query",
        ],
        diagnostic: [
          "GET /api/routes",
          "GET /api/health",
        ],
      },
      info: {
        backend: "Elysia + Node.js",
        authentication: "PostgreSQL (users, sessions)",
        data_storage: "Weaviate (everything else)",
        embeddings: "Local Transformers (Xenova)",
        multi_tenancy: "Enabled (automatic filtering)",
        version: "1.0.0",
      },
    };
  })

  // Health check endpoint
  .get("/api/health", async ({ weaviateService, set }) => {
    try {
      // Check Weaviate
      await weaviateService.waitForWeaviate(2, 500);
      
      return {
        success: true,
        status: "healthy",
        services: {
          backend: "running",
          weaviate: "running",
          database: "postgresql",
        },
        timestamp: new Date().toISOString(),
      };
    } catch (error) {
      set.status = 503;
      return {
        success: false,
        status: "unhealthy",
        services: {
          backend: "running",
          weaviate: "not responding",
          database: "postgresql",
        },
        error: error instanceof Error ? error.message : "Unknown error",
        timestamp: new Date().toISOString(),
      };
    }
  })

  // WebSocket endpoints

  // ─── Inline NER helper (used by /ws/query without an HTTP round-trip) ────
  // Regex port of remote/elysia/elysia/api/utils/ner.py
  // Full spaCy-backed version lives in POST /util/ner (routes/util.ts)

  // WS /ws/query — full brain-enhanced query pipeline
  // Mirrors: remote/elysia/elysia/api/routes/query.py process()
  // Message contract: { type:"query", user_id, conversation_id, query_id, query, collection_names, route?, tree_index? }
  // `web_search` may still arrive from a cached client; it is ignored — the
  // tool is registered from server config, not from a UI toggle.
  .ws("/ws/query", {
    open(ws) {
      ws.send(JSON.stringify({ type: "connected", status: "ready" }));
      // Heartbeat every 55s — mirrors help_websocket() in remote/elysia/api/utils/websocket.py
      // Prevents browser WS timeout on long LLM calls (browser default is ~60s idle)
      const hb = setInterval(() => {
        try { ws.send(JSON.stringify({ type: "heartbeat" })); } catch { clearInterval(hb); }
      }, 55_000);
      (ws as { _hb?: ReturnType<typeof setInterval> })._hb = hb;
    },
    async message(ws, message) {
      const send = (msg: object) => {
        try { ws.send(JSON.stringify(msg)); } catch { /* client disconnected */ }
      };

      let data: WsInbound;
      try {
        data = (typeof message === "string" ? JSON.parse(message) : message) as WsInbound;
      } catch {
        send({ type: "error", id: "", user_id: "", conversation_id: "", query_id: "", payload: { text: "Invalid JSON" } });
        return;
      }

      // Legacy brain_context path — pre-existing pipeline that pre-fetches
      // Weaviate results client-side and sends them here for system-message building.
      if (Array.isArray(data?.weaviate_results)) {
        const results = data.weaviate_results as EnvRecord[];
        send({ type: "brain_context", status: "success", system_message: buildSystemMessage(results), record_count: results.length });
        return;
      }

      // Standard query path — frontend sends { user_id, query, query_id, conversation_id, ... }
      // Note: no `type` field is set by the frontend — the old `type !== "query"` guard was wrong.
      if (!data?.query) {
        // Not a query message and not a weaviate_results message — ignore
        return;
      }

      const { user_id, conversation_id, query_id, query, collection_names: request_collection_names = [], tree_index: treeIdx = 0, processing_mode: msgMode, locale = "" } = data as {
        user_id: string;
        conversation_id: string;
        query_id: string;
        query: string;
        collection_names: string[];
        route?: string;
        mimick?: boolean;
        tree_index?: number;
        processing_mode?: string;
        locale?: string;
      };

      // ── Collection resolution ────────────────────────────────────────────
      // An empty list is not "search nothing". The chat selector sends [] when it
      // has nothing selected yet (fresh tab), and it can keep names that were
      // renamed or dropped after its cached list was built. Retrieval then ran
      // over zero collections and the model answered "the knowledge base does not
      // contain documents about that" for data that is plainly there. Resolve to
      // what the caller can actually see: drop unknown names, and fall back to the
      // visible set when nothing valid is left.
      let collection_names: string[] = Array.isArray(request_collection_names)
        ? request_collection_names.filter((n) => typeof n === "string" && n.trim()).map((n) => n.trim())
        : [];
      try {
        const scopeTenant = await weaviateService.resolveTenantForUser(user_id);
        if (scopeTenant) {
          const visible: string[] = (await weaviateService.getTenantCollections(scopeTenant))
            .map((c: { weaviate_collection_name?: string; name?: string }) => c.weaviate_collection_name || c.name || "")
            .filter(Boolean);
          const visibleSet = new Set(visible);
          const kept = collection_names.filter((n) => visibleSet.has(n));
          const dropped = collection_names.filter((n) => !visibleSet.has(n));
          if (dropped.length > 0) {
            console.warn(`[query] dropping ${dropped.length} collection(s) not visible to ${user_id}: ${dropped.join(", ")}`);
          }
          if (kept.length === 0 && visible.length > 0) {
            logInfo(`[query] no usable collection selected — defaulting to all ${visible.length} visible: ${visible.join(", ")}`);
            collection_names = visible;
          } else {
            collection_names = kept;
          }
        }
      } catch (scopeErr) {
        // Never break chat over this — keep whatever the client sent.
        console.warn("[query] collection scope resolution failed:", (scopeErr as Error).message);
      }

      // Wall-clock start of the turn. Persisted with the answer so the
      // evaluation view can report how long the query took.
      const queryStartedAt = Date.now();

      // UI locale sent by the frontend (SocketContext.sendQuery) — every
      // user-facing status/error in this pipeline resolves through it,
      // mirroring the /ws/process_collection precedent. The same value is handed
      // to the system prompt so the answer language follows the interface rather
      // than whatever language the question happened to be typed in.
      const uiLocale = detectLocale(locale);
      const wsMsg = getMessages(uiLocale);

      // Honour the per-message processing_mode if provided by the frontend.
      // Falls back to the module-level processingMode (set by the mode toggle) when absent.
      const effectiveMode: "cloud" | "local" =
        (msgMode === "local" || msgMode === "cloud") ? msgMode : processingMode;

      plogSection("CHAT QUERY");
      plog("QUERY_RECEIVED", {
        user_id,
        query_id,
        conversation_id,
        mode: effectiveMode,
        collections: collection_names.join(", ") || "(none)",
        webSearchAvailable: isWebSearchConfigured(),
        queryLen: query.length,
        queryPreview: query.slice(0, 80),
      });

      if (!user_id || !query) {
        send({ type: "error", id: "", user_id: user_id || "", conversation_id: conversation_id || "", query_id: query_id || "", payload: { text: wsMsg.chat.userIdQueryRequired } });
        return;
      }

      // ── Guest quota ─────────────────────────────────────────────────────
      // `user_id` is a device fingerprint for unauthenticated visitors and a
      // real UUID for signed-in ones. Only the latter exists in Postgres, so a
      // lookup miss means "guest" — capped per device AND per client IP. A row
      // that exists but is no longer APPROVED (revoked after login, still
      // holding an unexpired JWT) is capped the same way.
      try {
        const knownUser = await prisma.user.findUnique({
          where: { id: user_id },
          select: { id: true, status: true },
        });
        const approved =
          !!knownUser &&
          String(knownUser.status || "APPROVED").toUpperCase() === "APPROVED";
        if (!approved) {
          const ip = clientIp((ws as { data?: { request?: { headers?: unknown } } })?.data?.request?.headers);
          const quota = await consumeGuestMessage({ prisma, fingerprint: user_id, ip });
          if (!quota.allowed) {
            plog("GUEST_LIMIT", { used: quota.used, limit: quota.limit, scope: quota.scope }, "warn");
            send({
              type: "error", id: query_id, user_id, conversation_id, query_id,
              payload: {
                text: wsMsg.chat.guestLimitReached
                  .replace("{limit}", String(quota.limit))
                  .replace("{resets}", quota.resetsAt.slice(11, 16)),
                error: "guest_limit_reached",
              },
            });
            return;
          }
        }
      } catch (quotaErr) {
        // Never break chat because the counter failed.
        console.warn("[guest-quota] check failed, allowing request:", (quotaErr as Error).message);
      }

      send({ type: "status", id: query_id, user_id, conversation_id, query_id, payload: { text: wsMsg.chat.statusThinking, error: "" } });

      // ── NER pre-response (immediate, no LLM needed) ──────────────────────
      // Simple regex NER — same logic as POST /util/ner
      const NER_STOP = new Set(["a","an","the","and","or","but","in","on","at","to","for","of","with","by","from","is","are","was","were"]);
      const nerEntityRe = /\b([A-Z][a-z]+(?:\s+[A-Z][a-z]+)+|[A-Z]{2,})\b/g;
      const nerNounRe = /\b([a-zA-Z]{3,})\b/g;
      const entity_spans: [number, number][] = [];
      const noun_spans: [number, number][] = [];
      let m: RegExpExecArray | null;
      while ((m = nerEntityRe.exec(query)) !== null) entity_spans.push([m.index, m.index + m[0].length]);
      while ((m = nerNounRe.exec(query)) !== null) {
        if (!NER_STOP.has(m[1].toLowerCase())) noun_spans.push([m.index, m.index + m[1].length]);
      }
      send({ type: "ner", id: query_id, user_id, conversation_id, query_id, payload: { text: query, entity_spans, noun_spans, error: "" } });

      // ── Resolve LLM endpoints — one per model, provider-aware ───────────
      // resolveModelEndpoint() handles every combination automatically:
      //   - mode=cloud, base=openai, complex=gemini → different URL+key per call
      //   - mode=local, custom API base + optional key → fully respected
      //   - azure per-deployment URL → reads MODEL_API_BASE
      //   - ollama / no-key providers → no key, local URL
      let rawSettings: Record<string, unknown> | undefined;
      // Agent persona (style / description / end goal) — the TS counterpart of
      // the Python tree's Atlas. The Settings config seeds it; the per-chat
      // panel (POST /tree/config) overrides it. /ws/query injects both into
      // the answering prompt via buildSystemMessage.
      let agentPersona: AgentPersona = {};
      try {
        // Guests carry only a device fingerprint — getUserTenants comes back
        // empty, so fall back to the showcase tenant (resolveTenantForUser), the
        // same tenant /init/tree and /guest/collections use. Without this a
        // guest in local mode hits the dead temp_router default → ECONNREFUSED.
        const tenantId = await weaviateService.resolveTenantForUser(user_id);
        if (tenantId) {
          const configs = await weaviateService.getTenantConfigs(tenantId);
          const defaultCfg = configs.find((c: { is_default?: boolean }) => c.is_default) || configs[0];
          if (defaultCfg?.uuid) {
            const loaded = await weaviateService.getTenantConfig(defaultCfg.uuid);
            rawSettings = loaded?.backend?.settings as Record<string, unknown> | undefined;
            agentPersona = {
              style: loaded?.backend?.style ?? "",
              description: loaded?.backend?.agent_description ?? "",
              endGoal: loaded?.backend?.end_goal ?? "",
            };
          }
        }
      } catch {
        // Config unavailable — resolveModelEndpoint falls back to env / LOCAL_CONFIG
      }

      // Per-conversation override from the chat configuration panel — same
      // process, so the tree-config module cache is authoritative.
      const chatConfig = peekTreeConfig(user_id, conversation_id);
      if (chatConfig) {
        agentPersona = {
          style: chatConfig.style ?? agentPersona.style,
          description: chatConfig.agent_description ?? agentPersona.description,
          endGoal: chatConfig.end_goal ?? agentPersona.endGoal,
        };
      }

      // base  = fast/cheap model (decisions, NER, titles, suggestions)
      // complex = high-quality model (query answering, analysis)
      // Inject the per-message effectiveMode so resolveModelEndpoint picks the right
      // provider/URL even if the user's stored settings have a different PROCESSING_MODE.
      const settingsWithMode: Record<string, unknown> = {
        ...(rawSettings ?? {}),
        PROCESSING_MODE: effectiveMode,
      };
      const baseEp:    ModelEndpoint = resolveModelEndpoint("base",    settingsWithMode);
      const complexEp: ModelEndpoint = resolveModelEndpoint("complex", settingsWithMode);

      plog("QUERY_ENDPOINTS", {
        mode: effectiveMode,
        baseModel: baseEp.model,
        baseProvider: baseEp.provider,
        baseUrl: baseEp.url,
        complexModel: complexEp.model,
        complexProvider: complexEp.provider,
        complexUrl: complexEp.url,
      });

      // ── AgentService: intent routing (Fix 7 — plan_chat.md) ─────────────
      // Mirrors DecisionPrompt in remote/elysia/elysia/tree/prompt_templates.py
      // Fast heuristics first, then a cheap base-model call if needed.
      // Decides: "text_response" | "query" | "aggregate" before any retrieval.
      let conversationHistoryText = "";
      let conversationHistory: Array<{ role?: string; content?: string }> = [];
      try {
        const turns = await weaviateService.loadTree(user_id, conversation_id);
        conversationHistory = Array.isArray(turns) ? turns : [];
        conversationHistoryText = conversationHistory
          .slice(-4)
          .map((t) => `${t?.role ?? "user"}: ${t?.content ?? ""}`)
          .filter(Boolean)
          .join("\n");
      } catch { /* non-fatal */ }

      // Retrieval text for this turn. Follow-ups ("create a sheet of the
      // differences", "and the others?") carry no subject of their own, so the
      // previous question is folded in — otherwise retrieval returns unrelated
      // rows and the answer claims the knowledge base lacks the topic even
      // though the turn before had it.
      const previousUserQuery =
        [...conversationHistory].reverse().find((t) => (t?.role ?? "") === "user")?.content ?? "";
      const searchQuery = retrievalQuery(query, previousUserQuery);

      // In big_brain mode the flash slot (8082) is not running — use the complex endpoint
      // (brain/8081) for intent routing so decideIntent doesn't time out waiting for flash.
      const decisionEp = stackMode === "big_brain" ? complexEp : baseEp;
      // web_search is registered as a tool whenever this deployment has SearXNG
      // credentials — the decision agent then routes to the internet on its own.
      const webSearchAvailable = isWebSearchConfigured();
      const decision = await decideIntent(
        query,
        collection_names.length > 0,
        conversationHistoryText,
        decisionEp,
        { webSearch: webSearchAvailable, userId: user_id }
      );

      // System-authored routing reasons resolve through the locale; when the
      // routing model answered with its own prose, that text is used verbatim.
      const decisionReasoning = decision.reasoningKey
        ? reasoningText(decision.reasoningKey, uiLocale)
        : decision.reasoning;

      plog("INTENT_DECIDED", {
        tool: decision.tool,
        displayHint: decision.displayHint,
        fallback: decision.fallback,
        reasoning: decisionReasoning.slice(0, 120),
        decisionModel: decisionEp.model,
        collections: collection_names.length,
      });

      // ── Graph + thinking emission, for the 0.3 frontend ───────────────────
      // `tree_update` (sent per tool below) stays the source our own flow view
      // reads. These two additions let the 0.3 frontend draw the same turn: it
      // dropped tree_update in favour of `graph` / `edge`, and fills its
      // thinking panel from text messages flagged `metadata.reasoning`.
      const turnNodes: Record<string, GraphNode> = {
        root: { id: "root", name: toolLabel("root"), description: null,
          instruction: null, is_branch: true, is_root: true },
      };
      const turnEdges: [string, string][] = [];
      const sendEdge = (from: string, to: string, reasoning: string, resetTree: boolean) => {
        turnEdges.push([from, to]);
        send({ type: "edge", id: query_id, user_id, conversation_id, query_id,
          payload: { from, to, reasoning, tree_index: treeIdx, reset_tree: resetTree } as EdgePayload });
      };
      const sendThinking = (text: string, tool: string) => {
        if (!text) return;
        // payload.type "text", not "response": our renderer only paints
        // "response" payloads, so a thinking line cannot leak into the answer
        // body while both frontends read this socket.
        send({ type: "text", id: query_id, user_id, conversation_id, query_id,
          payload: { type: "text", metadata: { reasoning: true, tool_name: tool, title: null },
            objects: [{ text, ref_ids: [] }] } });
      };
      turnNodes[decision.tool] = { id: decision.tool, name: toolLabel(decision.tool),
        description: decisionReasoning || null, instruction: null,
        is_branch: decision.tool !== "text_response", is_root: false };
      sendThinking(decisionReasoning, "decision");
      // text_response answers on this same node, so its single hop is also its last.
      sendEdge("root", decision.tool, decisionReasoning, decision.tool === "text_response");

      // ── Step 1: Tool execution — status → fetch/aggregate → tree_update ──
      // Mirrors: Tool.status sent before each tool runs, TreeUpdate sent after.
      const envRecords: EnvRecord[] = [];
      // Web search results, when the decision agent routed this turn to the internet.
      let webResults: WebSearchResult[] = [];
      let webSearchError = "";
      // Outcome text shown on the tool node (also persisted, so the flow view of
      // a reloaded conversation explains the branch the same way it did live).
      let toolMessage = "";

      if (decision.tool === "text_response") {
        // Conversational / identity path — no Weaviate, direct to LLM
        // Mirrors: FakeTextResponse tool (status: "Writing response…")
        send({ type: "status", id: query_id, user_id, conversation_id, query_id,
          payload: { text: wsMsg.chat.statusWritingResponse, error: "" } });
        send({ type: "tree_update", id: query_id, user_id, conversation_id, query_id,
          payload: { node: "root", tree_index: treeIdx, decision: "text_response",
            reasoning: decisionReasoning, reset: false } });

      } else if (decision.tool === "aggregate") {
        // Aggregation path — mirrors Aggregate tool (status: "Aggregating…")
        // Fetches larger page and lets the LLM summarize statistics.
        send({ type: "status", id: query_id, user_id, conversation_id, query_id,
          payload: { text: wsMsg.chat.statusAggregating, error: "" } });
        send({ type: "tree_update", id: query_id, user_id, conversation_id, query_id,
          payload: { node: "root", tree_index: treeIdx, decision: "aggregate",
            reasoning: decisionReasoning, reset: false } });

        for (const colName of collection_names) {
          try {
            plog("RAG_RETRIEVE", { tool: "aggregate", collection: colName, pageSize: 50 });
            const retrieveTs = Date.now();
            const { items } = await weaviateService.getPaginatedCollectionData({
              collection_name: colName, page_size: 50, query: searchQuery,
            });
            plog("RAG_RETRIEVE_DONE", { tool: "aggregate", collection: colName, records: items.length, durationMs: Date.now() - retrieveTs });
            for (const item of items) envRecords.push(item as EnvRecord);
            if (items.length > 0) {
              send({ type: "result", id: `agg-${query_id}-${colName}`, user_id, conversation_id, query_id,
                payload: { type: "table", objects: items.slice(0, 50),
                  metadata: { collection_name: colName, query_text: query,
                    return_type: "aggregation", output_type: "original" } } });
            }
          } catch (e) {
            plog("RAG_RETRIEVE_ERROR", { tool: "aggregate", collection: colName, error: (e as Error).message }, "error");
          }
        }

        toolMessage = wsMsg.chat.reasoningAggregated.replace("{records}", String(envRecords.length));
        send({ type: "tree_update", id: query_id, user_id, conversation_id, query_id,
          payload: { node: "aggregate", tree_index: treeIdx, decision: "aggregate_text_response",
            reasoning: toolMessage, reset: false } });
        send({ type: "status", id: query_id, user_id, conversation_id, query_id,
          payload: { text: wsMsg.chat.statusWritingResponse, error: "" } });

      } else if (decision.tool === "visualize") {
        // Visualize path — mirrors Visualise tool (status: "Visualizing…")
        // Fetches records, tries to build a bar chart; falls back to table.
        send({ type: "status", id: query_id, user_id, conversation_id, query_id,
          payload: { text: wsMsg.chat.statusVisualizing, error: "" } });
        send({ type: "tree_update", id: query_id, user_id, conversation_id, query_id,
          payload: { node: "root", tree_index: treeIdx, decision: "visualize",
            reasoning: decisionReasoning, reset: false } });

        for (const colName of collection_names) {
          try {
            plog("RAG_RETRIEVE", { tool: "visualize", collection: colName, pageSize: 40 });
            const retrieveTs = Date.now();
            const { items } = await weaviateService.getPaginatedCollectionData({
              collection_name: colName, page_size: 40, query: searchQuery,
            });
            plog("RAG_RETRIEVE_DONE", { tool: "visualize", collection: colName, records: items.length, durationMs: Date.now() - retrieveTs });
            for (const item of items) envRecords.push(item as EnvRecord);
            if (items.length > 0) {
              // Try to build a bar chart from the records
              const chart = tryBuildBarChart(items, colName, query);
              if (chart) {
                send({ type: "result", id: `viz-${query_id}-${colName}`, user_id, conversation_id, query_id,
                  payload: { type: "bar_chart", objects: [chart],
                    metadata: { collection_name: colName, query_text: query,
                      return_type: "visualization", output_type: "chart" } } });
              } else {
                // Fallback: table display
                send({ type: "result", id: `viz-${query_id}-${colName}`, user_id, conversation_id, query_id,
                  payload: { type: "table", objects: items.slice(0, 20),
                    metadata: { collection_name: colName, query_text: query,
                      return_type: "visualization", output_type: "original" } } });
              }
            }
          } catch (e) {
            plog("RAG_RETRIEVE_ERROR", { tool: "visualize", collection: colName, error: (e as Error).message }, "error");
          }
        }

        toolMessage = wsMsg.chat.reasoningVisualized
          .replace("{records}", String(envRecords.length))
          .replace("{collections}", String(collection_names.length));
        send({ type: "tree_update", id: query_id, user_id, conversation_id, query_id,
          payload: { node: "visualize", tree_index: treeIdx, decision: "visualize_text_response",
            reasoning: toolMessage, reset: false } });
        send({ type: "status", id: query_id, user_id, conversation_id, query_id,
          payload: { text: wsMsg.chat.statusWritingResponse, error: "" } });

      } else if (decision.tool === "retrieve_structured") {
        // Structured retrieval — mirrors Base.query tool (status: "Retrieving…")
        // Returns records as typed cards: tickets, products, documents, messages, conversations.
        send({ type: "status", id: query_id, user_id, conversation_id, query_id,
          payload: { text: wsMsg.chat.statusRetrieving, error: "" } });
        send({ type: "tree_update", id: query_id, user_id, conversation_id, query_id,
          payload: { node: "root", tree_index: treeIdx, decision: "retrieve_structured",
            reasoning: decisionReasoning, reset: false } });

        const resultType = decision.displayHint ?? "document";
        for (const colName of collection_names) {
          try {
            plog("RAG_RETRIEVE", { tool: "retrieve_structured", collection: colName, pageSize: 20, resultType });
            const retrieveTs = Date.now();
            const { items } = await weaviateService.getPaginatedCollectionData({
              collection_name: colName, page_size: 20, query: searchQuery,
            });
            plog("RAG_RETRIEVE_DONE", { tool: "retrieve_structured", collection: colName, records: items.length, resultType, durationMs: Date.now() - retrieveTs });
            for (const item of items) envRecords.push(item as EnvRecord);
            if (items.length > 0) {
              // "table" hint → raw flat objects (BoringGenericDisplay / DataTable)
              // "document" hint → map to DocumentPayload for richer card display
              // Everything else → pass raw objects (ticket, product shapes expected by UI)
              const objects = resultType === "document"
                ? items.slice(0, 10).map(i => toDocumentPayload(i as Record<string, unknown>, colName))
                : items.slice(0, 50); // table can show more rows
              send({ type: "result", id: `str-${query_id}-${colName}`, user_id, conversation_id, query_id,
                payload: { type: resultType, objects,
                  metadata: { collection_name: colName, query_text: query,
                    return_type: "objects", output_type: "original" } } });
            }
          } catch (e) {
            plog("RAG_RETRIEVE_ERROR", { tool: "retrieve_structured", collection: colName, error: (e as Error).message }, "error");
          }
        }

        toolMessage = wsMsg.chat.reasoningRetrievedAs
          .replace("{records}", String(envRecords.length))
          .replace("{type}", resultType);
        send({ type: "tree_update", id: query_id, user_id, conversation_id, query_id,
          payload: { node: "retrieve_structured", tree_index: treeIdx, decision: "retrieve_structured_text_response",
            reasoning: toolMessage, reset: false } });
        send({ type: "status", id: query_id, user_id, conversation_id, query_id,
          payload: { text: wsMsg.chat.statusWritingResponse, error: "" } });

      } else if (decision.tool === "web_search") {
        // Web search path — the decision agent chose the internet for this turn.
        // SearXNG is called from here, never from the browser: the instance is
        // gated by Basic auth and its credential must not leave the server.
        send({ type: "status", id: query_id, user_id, conversation_id, query_id,
          payload: { text: wsMsg.chat.statusSearchingWeb, error: "" } });

        const searchTs = Date.now();
        const outcome = await searchWeb(query, { locale: uiLocale });
        webResults = outcome.results;
        webSearchError = outcome.error;
        plog("WEB_SEARCH", {
          query: query.slice(0, 100),
          results: webResults.length,
          error: webSearchError || undefined,
          durationMs: Date.now() - searchTs,
        }, webSearchError ? "warn" : "info");

        // The tree update follows the search because its reasoning is the search
        // itself — what was sent to SearXNG and how many pages came back. That
        // text is what the node's details panel shows; a generic "route chosen"
        // line would leave the new branch unexplained in the flow view.
        // Truncated: the panel is 24rem wide.
        const searchedFor = query.length > 80 ? `${query.slice(0, 77)}…` : query;
        const searchReasoning = (webResults.length > 0
          ? wsMsg.chat.reasoningWebSearched.replace("{results}", String(webResults.length))
          : wsMsg.chat.reasoningWebNone
        ).replace("{query}", () => searchedFor);
        toolMessage = searchReasoning;
        send({ type: "tree_update", id: query_id, user_id, conversation_id, query_id,
          payload: { node: "root", tree_index: treeIdx, decision: "web_search",
            reasoning: searchReasoning,
            reset: false } });

        if (webSearchError) {
          // Degrade, don't break: the answer is written from the model's own
          // knowledge and the user is told the web was unavailable.
          send({ type: "status", id: query_id, user_id, conversation_id, query_id,
            payload: { text: wsMsg.chat.webSearchFailed.replace("{error}", webSearchError.slice(0, 120)), error: webSearchError } });
        }

        // Source cards — one per page, so the answer's citations are inspectable.
        if (webResults.length > 0) {
          send({ type: "result", id: `web-${query_id}`, user_id, conversation_id, query_id,
            payload: { type: "document", objects: webResults.map(toWebSourceCard),
              metadata: { collection_name: "Web", query_text: query,
                return_type: "objects", output_type: "original" } } });
        }

        // Marks the branch complete so consecutive turns link up in the flow.
        // No reasoning here: the tool node above already carries the outcome.
        send({ type: "tree_update", id: query_id, user_id, conversation_id, query_id,
          payload: { node: "web_search", tree_index: treeIdx, decision: "web_search_text_response",
            reasoning: "", reset: false } });
        send({ type: "status", id: query_id, user_id, conversation_id, query_id,
          payload: { text: wsMsg.chat.statusWritingResponse, error: "" } });

      } else {
        // "query" path — mirrors Query tool (status: "Querying…") + Retrieval objects
        send({ type: "status", id: query_id, user_id, conversation_id, query_id,
          payload: { text: wsMsg.chat.statusQuerying, error: "" } });
        send({ type: "tree_update", id: query_id, user_id, conversation_id, query_id,
          payload: { node: "root", tree_index: treeIdx, decision: "query",
            reasoning: decisionReasoning, reset: false } });

        // ── Pre-embed the query for hybrid vector search ───────────────────
        // Collections ingested with vectorizer:"none" + explicit vectors need the
        // query vector provided explicitly — otherwise Weaviate uses BM25 only.
        // We embed once and reuse across all collection searches in this turn.
        let queryVector: number[] | undefined;
        try {
          const embedModelId = resolveEmbedModel("local", rawSettings ?? {});
          const embedTs = Date.now();
          const vecs = await EmbeddingService.forModel(embedModelId).embed([searchQuery]);
          queryVector = vecs[0];
          plog("QUERY_EMBED_DONE", { model: embedModelId, dims: queryVector?.length, durationMs: Date.now() - embedTs });
        } catch (embedErr) {
          plog("QUERY_EMBED_SKIP", { reason: (embedErr as Error).message }, "warn");
          // Non-fatal: hybrid search falls back to BM25-only
        }

        for (const colName of collection_names) {
          try {
            plog("RAG_RETRIEVE", { tool: "query", collection: colName, method: "hybrid", limit: 20 });
            const retrieveTs = Date.now();
            // Use semantic (hybrid) search for RAG — combines BM25 keywords + vector similarity.
            // This returns only the truly relevant records rather than broad BM25 matches.
            // 20 rather than 10: on a real corpus a specific row (a price, a single incident)
            // often ranks 11–20 and was silently missing from the context. Local models run
            // with a 160K window, so the extra records cost nothing.
            const { items } = await weaviateService.semanticSearch({
              collection_name: colName, query: searchQuery, limit: 20, alpha: 0.6,
              queryVector,
            });
            plog("RAG_RETRIEVE_DONE", { tool: "query", collection: colName, records: items.length, method: "hybrid", durationMs: Date.now() - retrieveTs });
            for (const item of items) envRecords.push(item as EnvRecord);
            // Show only top 5 as source cards in the UI — the rest still feed the LLM context
            // but don't clutter the chat with low-relevance document cards.
            if (items.length > 0) {
              send({ type: "result", id: `res-${query_id}-${colName}`, user_id, conversation_id, query_id,
                payload: { type: "document", objects: items.slice(0, 5).map(i => toDocumentPayload(i as Record<string, unknown>, colName)),
                  metadata: { collection_name: colName, query_text: query,
                    return_type: "objects", output_type: "original" } } });
            }
          } catch (e) {
            const errMsg = (e as Error).message;
            plog("RAG_RETRIEVE_ERROR", { tool: "query", collection: colName, error: errMsg }, "error");
            // Surface search errors as status warnings so the user knows why data is missing
            send({ type: "status", id: query_id, user_id, conversation_id, query_id,
              payload: { text: wsMsg.chat.searchFailed.replace("{collection}", colName).replace("{error}", errMsg.slice(0, 120)), error: errMsg } });
          }
        }

        // If no records at all were retrieved, hint the user — avoids confusing "Data not available" responses
        if (envRecords.length === 0 && collection_names.length > 0) {
          plog("RAG_EMPTY", { collections: collection_names, query: query.slice(0, 100) }, "warn");
        }

        toolMessage = wsMsg.chat.reasoningRetrieved
          .replace("{records}", String(envRecords.length))
          .replace("{collections}", String(collection_names.length));
        send({ type: "tree_update", id: query_id, user_id, conversation_id, query_id,
          payload: { node: "query", tree_index: treeIdx, decision: "query_text_response",
            reasoning: toolMessage,
            reset: false } });
        send({ type: "status", id: query_id, user_id, conversation_id, query_id,
          payload: { text: wsMsg.chat.statusWritingResponse, error: "" } });
      }

      // ── Build LLM system message from retrieved records ───────────────────
      // For retrieve_structured, the data has already been sent to the frontend
      // as a typed result message — tell the LLM NOT to emit a display_payload
      // block to avoid rendering the table twice.
      //
      // A web_search turn has no knowledge-base records at all, so the "no
      // documents found" notice is suppressed and the pages are passed as the
      // only context section.
      const systemMessage = decision.tool === "web_search"
        ? buildSystemMessage([], uiLocale, agentPersona, {
            emptyNotice: "",
            extraContext: buildWebSearchContext(webResults, { query, error: webSearchError }),
          })
        : buildSystemMessage(envRecords, uiLocale, agentPersona) +
          (decision.tool === "retrieve_structured"
            ? "\n\n**IMPORTANT: The records above have already been rendered as a structured display component in the UI. Do NOT include a display_payload or chart_payload code block in your response. Write a concise text-only summary.**"
            : "");

      // ── Pre-flight: fail fast if no API key is configured ────────────────
      if (!complexEp.apiKey && complexEp.provider !== "local" && complexEp.provider !== "ollama") {
        send({
          type: "error", id: query_id, user_id, conversation_id, query_id,
          payload: {
            text: wsMsg.chat.missingApiKey.replace("{provider}", complexEp.provider),
            error: "missing_api_key",
          },
        });
        return;
      }

      // ── Call LLM with streaming — uses complex endpoint ──────────────────
      let fullResponse = "";
      // Track whether we're inside a <think>...</think> block so we can strip
      // reasoning tokens that local models (Qwen3, DeepSeek-R1) emit before the
      // actual answer. Without this, the user sees the raw thinking chain or
      // gets an empty response when thinking exhausts max_tokens.
      let insideThinkBlock = false;
      // Track if the model sent reasoning_content (pure-thinking model with no content)
      let sawReasoningContentOnly = false;
      let reasoningContentChars = 0;

      // Timeout policy: generous windows for a queued local stack — 5 min to
      // first byte (the gpu gatekeeper may park the request), 2 min between
      // stream chunks. The previous single AbortSignal.timeout(60_000) covered
      // the whole request, so long answers were killed mid-stream at exactly
      // 60s wall-clock ("The operation timed out. Finished in 1m").
      const llmAbort = new AbortController();
      let llmTimer: ReturnType<typeof setTimeout> | undefined;
      const armLlmTimeout = (ms: number) => {
        clearTimeout(llmTimer);
        llmTimer = setTimeout(
          () => llmAbort.abort(new DOMException("The operation timed out.", "TimeoutError")),
          ms,
        );
      };
      let llmStreamTimedOut = false;

      try {
        // Dynamic max_tokens based on the model's actual context window.
        // Cap local-model chat responses at 2048 tokens — 4096 lets repetition
        // collapse loops run for minutes burning tokens on repeated paragraphs.
        // Cloud providers (OpenAI, OpenRouter, Anthropic) keep the full 4096 budget.
        const isLocalProvider = complexEp.provider === "local" || complexEp.provider === "ollama";
        const chatBudget = isLocalProvider ? 2048 : 4096;
        const chatMaxTokens = getMaxOutputTokens(complexEp.model, "chat", chatBudget);
        const contextRecordCount = envRecords.length;
        const contextChars = envRecords.reduce((s, r) => s + String(r.content ?? "").length, 0);

        plog("LLM_CALL_START", {
          model: complexEp.model,
          provider: complexEp.provider,
          url: complexEp.url,
          maxTokens: chatMaxTokens,
          contextRecords: contextRecordCount,
          contextChars,
          tool: decision.tool,
        });
        const llmTs = Date.now();

        const llmHeaders: Record<string, string> = { "Content-Type": "application/json" };
        if (complexEp.apiKey) llmHeaders["Authorization"] = `Bearer ${complexEp.apiKey}`;

        armLlmTimeout(300_000); // time to first byte (queue wait + prefill)
        const llmRes = await fetch(complexEp.url, {
          method: "POST",
          headers: llmHeaders,
          body: JSON.stringify({
            model: complexEp.model, // complex model for actual query answering
            messages: [
              { role: "system", content: systemMessage },
              // ── Smart conversation recall (token-efficient) ─────────────────────
              // Only injects history messages when the user's query references prior context.
              // Fresh questions get zero history tokens. Follow-ups get last 2-4 turns.
              ...buildConversationMessages(query, conversationHistory),
              // /no_think: disables Qwen3/DeepSeek thinking chain — saves tokens for the actual answer.
              // Without this, thinking models fill max_tokens with <think>...</think>
              // and may return empty content.
              { role: "user", content: `/no_think\n${query}` },
            ],
            stream: true,
            max_tokens: chatMaxTokens,
            temperature: 0.5, // Disable thinking mode for local Qwen3/DeepSeek models (llama-server ≥ b4500).
            // Prevents the model from filling max_tokens with <think>...</think> chains
            // and returning empty content. Silently ignored by non-thinking models.
            ...(isLocalProvider ? {
              enable_thinking: false,
              chat_template_kwargs: { enable_thinking: false },
            } : {}),
            // ── Repetition collapse prevention ───────────────────────────────────
            // Local models (Qwen3, DeepSeek) can enter degenerate loops where they
            // repeat the same bullet point 50+ times until max_tokens is exhausted.
            // repetition_penalty > 1.0 penalises re-using the same tokens; supported
            // by llama-server and Ollama — cloud APIs silently ignore unknown fields.
            // frequency_penalty provides a complementary cumulative penalty.
            ...(isLocalProvider
              ? { repetition_penalty: 1.15, frequency_penalty: 0.1 }
              : {}),
          }),
          signal: llmAbort.signal,
        });

        if (!llmRes.ok || !llmRes.body) {
          // Read response body for richer error details
          let errorBody = "";
          try { errorBody = await llmRes.text(); } catch { /* ignore */ }

          if (llmRes.status === 429) {
            const retryAfter = llmRes.headers.get("retry-after") || llmRes.headers.get("x-ratelimit-reset-requests");
            const hint = retryAfter ? ` Retry in ${retryAfter}s.` : " Please wait a moment and try again.";
            throw new Error(`Rate limit reached (429).${hint}\n\nIf this keeps happening, check your API quota in **Settings → AI Configuration**.`);
          } else if (llmRes.status === 401 || llmRes.status === 403) {
            throw new Error(`API authentication failed (${llmRes.status}). Please verify your **${complexEp.provider}** API key in **Settings → AI Configuration**.`);
          } else if (llmRes.status >= 500) {
            throw new Error(`The **${complexEp.provider}** service is temporarily unavailable (${llmRes.status}). Please try again in a moment.`);
          } else {
            const bodyHint = errorBody ? `: ${errorBody.slice(0, 200)}` : "";
            throw new Error(`AI request failed (${llmRes.status})${bodyHint}`);
          }
        }

        // Stream SSE chunks
        const reader = llmRes.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";

        for (;;) {
          armLlmTimeout(120_000); // idle: only abort when the stream truly stalls
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";
          for (const line of lines) {
            const stripped = line.replace(/^data:\s*/, "").trim();
            if (!stripped || stripped === "[DONE]") continue;
            try {
              const chunk = JSON.parse(stripped);
              // Some servers (qwen3-thinking, DeepSeek-R1 via OpenRouter) emit the actual
              // answer in `reasoning_content` when thinking is separated from content.
              // Fall back to reasoning_content only when content is absent.
              const rawDelta = chunk?.choices?.[0]?.delta;
              // NEVER stream reasoning_content — it is the model's internal thinking chain.
              // Using it as a delta fallback causes the reasoning to appear in the chat.
              // Only use content. If the model exclusively uses reasoning_content (very rare),
              // it will be caught in the post-stream fullResponse-empty fallback below.
              let delta: string = rawDelta?.content ?? "";
              // Track reasoning_content for diagnostics (never stream it — it's internal chain-of-thought)
              if (rawDelta?.reasoning_content) {
                reasoningContentChars += rawDelta.reasoning_content.length;
                if (!delta) sawReasoningContentOnly = true;
              }
              if (delta) {
                // Strip <think>...</think> blocks from the delta stream.
                // Thinking models may emit these even with /no_think.
                // We track state across chunks since <think> and </think> may
                // arrive in different SSE frames.
                let cleanDelta = "";
                for (let ci = 0; ci < delta.length; ci++) {
                  if (!insideThinkBlock && delta.startsWith("<think>", ci)) {
                    insideThinkBlock = true;
                    ci += "<think>".length - 1; // skip the tag
                    continue;
                  }
                  if (insideThinkBlock && delta.startsWith("</think>", ci)) {
                    insideThinkBlock = false;
                    ci += "</think>".length - 1;
                    continue;
                  }
                  if (!insideThinkBlock) {
                    cleanDelta += delta[ci];
                  }
                }
                delta = cleanDelta;

                if (delta) {
                  fullResponse += delta;
                  // Payload must match ResponsePayload shape for RenderChat to render it
                  send({
                    type: "text",
                    id: query_id,
                    user_id,
                    conversation_id,
                    query_id,
                    payload: {
                      type: "response",
                      metadata: null,
                      objects: [{ text: delta }],
                    },
                  });
                }
              }
            } catch {
              // Malformed SSE chunk — skip
            }
          }
        }
        clearTimeout(llmTimer);
        plog("LLM_CALL_DONE", {
          model: complexEp.model,
          durationMs: Date.now() - llmTs,
          responseLen: fullResponse.length,
          thinkingStripped: insideThinkBlock,
          sawReasoningContentOnly,
          reasoningContentChars,
        });
        // If the model exhausted max_tokens inside a <think> block, the actual answer
        // was never emitted. Distinguish this from a generic empty response so the
        // fallback message can give a more actionable hint.
        if (!fullResponse.trim() && insideThinkBlock) {
          plog("LLM_THINK_OVERFLOW", { model: complexEp.model, maxTokens: chatMaxTokens, reasoningContentChars }, "warn");
        }
        if (!fullResponse.trim() && sawReasoningContentOnly) {
          plog("LLM_REASONING_ONLY", { model: complexEp.model, reasoningContentChars, hint: "Model used reasoning_content but no content — thinking mode not disabled" }, "warn");
        }
      } catch (llmErr) {
        clearTimeout(llmTimer);
        const errMsg = (llmErr as Error).message;
        // Our own abort (connect or idle timeout) sets signal.aborted — handle
        // it apart from provider/auth errors so a stalled-but-partial answer
        // keeps whatever was already streamed.
        if (llmAbort.signal.aborted) {
          if (fullResponse.trim()) {
            llmStreamTimedOut = true;
            plog("LLM_TIMEOUT_PARTIAL", { model: complexEp.model, responseLen: fullResponse.length }, "warn");
          } else {
            plog("LLM_CALL_TIMEOUT", { model: complexEp.model, error: errMsg.slice(0, 200) }, "error");
            send({ type: "error", id: query_id, user_id, conversation_id, query_id, payload: { text: wsMsg.chat.modelTimedOut, error: "model_timeout" } });
            return;
          }
        } else {
          plog("LLM_CALL_ERROR", { model: complexEp.model, error: errMsg.slice(0, 200) }, "error");
          send({ type: "error", id: query_id, user_id, conversation_id, query_id, payload: { text: errMsg, error: errMsg } });
          return;
        }
      }

      // Mid-stream timeout with partial content: keep the answer visible and
      // say it was cut short, before it is finalized/persisted below.
      if (llmStreamTimedOut) {
        const cutNote = `\n\n> ⚠️ ${wsMsg.chat.streamCutShort}`;
        fullResponse += cutNote;
        send({
          type: "text",
          id: query_id,
          user_id,
          conversation_id,
          query_id,
          payload: { type: "response", metadata: null, objects: [{ text: cutNote }] },
        });
      }

      // ── Fallback: empty response guard ────────────────────────────────────
      // If the LLM spent all tokens on thinking or returned nothing, send
      // a visible message so the user doesn't see a blank reply.
      if (!fullResponse.trim()) {
        const fallbackMsg = insideThinkBlock
          ? "The model spent its entire token budget on reasoning and did not produce a final answer. Try switching to a **non-thinking model** in **Settings → AI Configuration**, or ask a shorter question."
          : sawReasoningContentOnly
            ? "The model returned its response in the reasoning channel only (thinking-only output). Please **disable thinking mode** in your local stack or switch to a non-thinking model variant."
            : "I wasn't able to generate a response. This can happen when the model doesn't output to the content channel. Please try again, or **switch to a different model** in **Settings → AI Configuration**.";
        fullResponse = fallbackMsg;
        send({
          type: "text",
          id: query_id,
          user_id,
          conversation_id,
          query_id,
          payload: {
            type: "response",
            metadata: null,
            objects: [{ text: fallbackMsg }],
          },
        });
      }
      // The answer is final from here on (title generation and persistence
      // happen afterwards), so this is the honest end-of-answer timestamp.
      const answeredAt = Date.now();
      // Final tree_update — mirrors the last TreeUpdate before Completed() in tree.py async_run()
      // reset:true signals end of tree iteration; ConversationContext uses this to push new tree copy
      // Target the leaf that actually answered. Node ids are unique per branch, so
      // this cannot land on a sibling the way the old shared "text_response" id
      // did (which marked Text Response as the chosen path on every turn).
      const answeredLeafId =
        leafNodeId(decision.tool);
      send({
        type: "tree_update",
        id: query_id,
        user_id,
        conversation_id,
        query_id,
        payload: {
          node: answeredLeafId,
          tree_index: treeIdx,
          decision: "end",
          reasoning: "Response complete.",
          reset: true,
        },
      });

      // Leaf hop + the turn's graph. A text_response turn already closed on its
      // single hop, so only the retrieval tools add `<tool>` → `<tool>_text_response`
      // here, with the outcome text as the edge reasoning and as a thinking line.
      if (decision.tool !== "text_response") {
        turnNodes[answeredLeafId] = {
          id: answeredLeafId,
          name: `${toolLabel(decision.tool)} answer`,
          description: toolMessage || null,
          instruction: null,
          is_branch: false,
          is_root: false,
        };
        sendThinking(toolMessage, decision.tool);
        sendEdge(decision.tool, answeredLeafId, toolMessage || decisionReasoning, true);
      }
      send({ type: "graph", id: query_id, user_id, conversation_id, query_id,
        payload: { nodes: turnNodes, edges: turnEdges } as GraphPayload });

      // ── Title: generated once on the first turn, preserved afterwards ─────
      // Generated AFTER the answer so it can name the topic rather than echo the
      // prompt, and persisted with the transcript below. Persisting it matters:
      // the transcript used to be saved under the first five words of the latest
      // query, so the sidebar showed a truncated sentence ("chi ha vinto il")
      // that also changed on every turn.
      let storedTitle = "";
      let previousTurns: unknown[] = [];
      try {
        const meta = await weaviateService.loadConversationMeta(user_id, conversation_id);
        storedTitle = meta.title ?? "";
        previousTurns = meta.rebuild;
      } catch { /* non-fatal: treated as a first turn */ }

      const isFirstQuery = previousTurns.length === 0;
      let conversationTitle = storedTitle;
      try {
        // Generate on the first turn — and whenever the stored title is
        // unusable (legacy "Untitled" rows) — but never on later turns, so a
        // good title survives follow-ups and manual renames.
        const needsTitle = isFirstQuery || !storedTitle || storedTitle === "Untitled";
        if (needsTitle) {
          // Build the exchange summary: user Q + AI answer (truncated to save tokens)
          const userExcerpt = query.slice(0, 200);
          const aiExcerpt = fullResponse.slice(0, 300);
          const exchangeSummary = `User: ${userExcerpt}\nAssistant: ${aiExcerpt}`;

          // One title attempt. The cheap model is tried first; a tenant whose
          // base model answers "..." (or parrots the instruction) gets one
          // retry on the capable model rather than a question-echo in the
          // sidebar.
          const askTitle = async (ep: typeof baseEp): Promise<string> => {
            const res = await fetch(ep.url, {
              method: "POST",
              headers: { "Content-Type": "application/json", "Authorization": `Bearer ${ep.apiKey}` },
              body: JSON.stringify({
                model: ep.model,
                messages: [
                  {
                    role: "system",
                    // A JSON contract, not a prose instruction: the gateway routes
                    // "auto" to whatever model is free, and some of them parrot
                    // instructions back ("We need answer title only") instead of
                    // following them. A bare JSON field is far harder to echo, and
                    // sanitizeTitle rejects the echo anyway.
                    content: "Name this chat. Reply with a JSON object like {\"title\":\"Pricing comparison\"} and nothing else.",
                  },
                  // /no_think: disables Qwen3 thinking chain — saves tokens for the actual title.
                  { role: "user", content: `/no_think\n${exchangeSummary}` },
                ],
                max_tokens: 40,
                temperature: 0.3,
              }),
              signal: AbortSignal.timeout(10_000),
            });
            if (!res.ok) return "";
            const td = await res.json();
            const raw = td?.choices?.[0]?.message?.content?.trim() ?? "";
            // Accept the JSON contract, or the bare title when the model skipped it.
            const jsonTitle = raw.match(/\{\s*["']title["']\s*:\s*["']([^"']{2,90})["']/i)?.[1];
            return jsonTitle ?? raw;
          };

          let rawTitle = await askTitle(baseEp);
          const usable = sanitizeTitle(rawTitle, "") !== "New chat";
          if (!usable) {
            plog("TITLE_RETRY", { base: baseEp.model, complex: complexEp.model, raw: rawTitle.slice(0, 60) });
            rawTitle = await askTitle(complexEp);
          }
          // Sanitised even on success: models wrap titles in quotes, markdown or
          // a "Title:" label, and the sidebar has room for 7 words.
          conversationTitle = sanitizeTitle(rawTitle, query);
          plog("TITLE_SET", { raw: rawTitle.slice(0, 80), title: conversationTitle, fallback: !usable && sanitizeTitle(rawTitle, "") === "New chat" });
        }
        if (conversationTitle) {
          send({ type: "title", id: query_id, user_id, conversation_id, query_id, payload: { title: conversationTitle, error: "" } });
        }
      } catch {
        // Non-fatal — the turn still persists under the sanitised query.
        conversationTitle = conversationTitle || sanitizeTitle("", query);
      }

      // ── Persist conversation turn ──────────────────────────────────────────
      try {
        // Guests resolve to the showcase tenant so their transcript is persisted
        // like anyone else's — scoped by user_id (their device fingerprint), so
        // it stays private to the device that asked.
        const tenantId = await weaviateService.resolveTenantForUser(user_id);
        if (tenantId) {
          // Turns carry the metadata the flow view is rebuilt from on reload:
          // which tool ran, which leaf it landed on, and the outcome text the
          // node's details panel shows. Readers treat all of it as optional so
          // transcripts saved before these fields existed still load.
          const updatedTree = [
            ...previousTurns,
            { role: "user", content: query, query_id, timestamp: new Date(queryStartedAt).toISOString() },
            {
              role: "assistant",
              content: fullResponse,
              query_id,
              timestamp: new Date(answeredAt).toISOString(),
              tool: decision.tool,
              tool_node: answeredLeafId,
              // Tools that never send a tool-node update (text_response) keep the
              // decision reasoning as their node text, so every turn has one.
              tool_message: toolMessage || decisionReasoning || "",
              reasoning: decisionReasoning,
              base_model: baseEp.model,
              complex_model: complexEp.model,
              collections: collection_names,
              duration_ms: answeredAt - queryStartedAt,
            },
          ];
          await weaviateService.saveTree(
            conversation_id,
            user_id,
            tenantId,
            conversationTitle || sanitizeTitle("", query),
            updatedTree
          );
        }
      } catch {
        // Non-fatal
      }

      send({ type: "completed", id: query_id, user_id, conversation_id, query_id, payload: { error: "" } });
      plogSection("CHAT QUERY COMPLETE");
      plog("QUERY_DONE", {
        query_id,
        tool: decision.tool,
        contextRecords: envRecords.length,
        collections: collection_names.join(", ") || "(none)",
        responseLen: fullResponse.length,
      });
    },
    close(ws) {
      // Clear heartbeat timer to prevent memory leak
      const wsHb = (ws as { _hb?: ReturnType<typeof setInterval> })._hb;
      if (wsHb) clearInterval(wsHb);
    },
  })

  // WS /ws/process_collection — post-ingestion collection analysis
  // Mirrors: remote/elysia/elysia/preprocessing/collection.py preprocess_async()
  // For file OCR/ingestion use POST /api/import/* routes instead.
  // Message contract: { type:"start", user_id, collection_name, mode? }
  .ws("/ws/process_collection", {
    open(ws) {
      ws.send(JSON.stringify({ type: "connected", status: "ready" }));
    },
    async message(ws, message) {
      const send = (msg: object) => {
        try { ws.send(JSON.stringify(msg)); } catch { /* client disconnected */ }
      };

      let data: WsInbound;
      try {
        data = (typeof message === "string" ? JSON.parse(message) : message) as WsInbound;
      } catch {
        // For websockets, use English by default (locale can be sent in message payload)
        send({ type: "error", message: "Invalid JSON" });
        return;
      }

      // Extract locale from message if provided, default to 'en'
      const wsLocale = detectLocale(data?.locale as string | undefined);
      const wsMsg = getMessages(wsLocale);

      // ── Approval gate for ingestion ────────────────────────────────────
      // Guests (unknown `user_id`) and unapproved accounts must not reach the
      // extraction pipeline: one document is hundreds of model calls.
      const ingestActor = String(data?.user_id ?? "");
      if (ingestActor) {
        const actor = await prisma.user.findUnique({
          where: { id: ingestActor },
          select: { status: true },
        });
        const actorStatus = actor ? String(actor.status || "").toUpperCase() : "";
        if (!actor || actorStatus !== "APPROVED") {
          plog("INGEST_BLOCKED", { user_id: ingestActor, status: actorStatus || "guest" }, "warn");
          send({ type: "error", message: wsMsg.chat.guestIngestionBlocked });
          return;
        }
      }

      // ── Legacy file OCR path: type === "start" with files array ──────────
      // Keep backward compatibility with the old file ingestion caller.
      if (data?.type === "start" && Array.isArray(data?.files) && data.files.length > 0) {
        const {
          mode = "cloud",
          collection_name: raw_collection_name,
          context = "General",
          files = [],
          user_id: ingest_user_id,
        } = data as {
          mode?: ProcessingMode;
          collection_name?: string;
          context?: string;
          user_id?: string;
          files?: Array<{ filename: string; content_b64: string; mime_type: string }>;
        };

        // Sanitize to a valid Weaviate class name (must start [A-Z], only [A-Za-z0-9_])
        const collection_name = toWeaviateClassName(raw_collection_name || "");
        if (!raw_collection_name || collection_name !== raw_collection_name) {
          logInfo(`[WS process_collection] Sanitized collection name: "${raw_collection_name}" → "${collection_name}"`);
        }

        plogSection("INGESTION PIPELINE START");
        plog("WS_RECEIVED", {
          mode,
          files: files.length,
          collection: collection_name,
          user_id: ingest_user_id,
          fileNames: files.map(f => f.filename).join(", "),
          fileMimes: files.map(f => f.mime_type).join(", "),
          totalSize: fmtBytes(files.reduce((s, f) => s + b64Bytes(f.content_b64), 0)),
        });

        // Resolve googleApiKey AND actual tenantId from tenant settings
        let googleApiKey = process.env.GOOGLE_API_KEY ?? "";
        // resolvedTenantId must be the real tenant-xxx-xxx value, NOT the user's Postgres ID.
        // Storing Collection metadata with the wrong tenant_id makes it invisible on the Data page.
        let resolvedTenantId: string | null = null;
        let tenantSettings: Record<string, unknown> | undefined;
        if (ingest_user_id) {
          // Step 1: Postgres is the fastest and most reliable source for tenantId
          try {
            const pgUser = await prisma.user.findUnique({ where: { id: ingest_user_id } });
            if (pgUser?.tenantId) {
              resolvedTenantId = pgUser.tenantId;
              logInfo(`[WS process_collection] Resolved tenantId from Postgres: ${resolvedTenantId}`);
            }
          } catch (pgErr) {
            console.warn("[WS process_collection] Postgres tenantId lookup failed:", (pgErr as Error).message);
          }

          // Step 2: Weaviate UserTenantRole — load tenant settings for ALL modes so
          // LOCAL_OCR_MODEL, LOCAL_EMBED_MODEL, etc. from user settings are always respected.
          try {
            const tenants = await weaviateService.getUserTenants(ingest_user_id);
            if (tenants.length > 0) {
              const weaviateTenantId: string = tenants[0].tenant_id;
              resolvedTenantId = weaviateTenantId; // Weaviate value wins if available
              logInfo(`[WS process_collection] Resolved tenantId from Weaviate: ${resolvedTenantId}`);
              plog("TENANT_RESOLVED", { method: "weaviate", tenantId: resolvedTenantId });
              // Load tenant settings regardless of mode — local mode needs them too
              const configs = await weaviateService.getTenantConfigs(weaviateTenantId);
              const defaultCfg = configs.find((c: { is_default?: boolean }) => c.is_default) || configs[0];
              if (defaultCfg?.uuid) {
                const loaded = await weaviateService.getTenantConfig(defaultCfg.uuid);
                const settings = loaded?.backend?.settings as Record<string, unknown> | undefined;
                if (settings) {
                  tenantSettings = settings;
                  plog("SETTINGS_LOADED", {
                    stackMode: settings.STACK_MODE,
                    baseModel: settings.LOCAL_BASE_MODEL,
                    complexModel: settings.LOCAL_COMPLEX_MODEL,
                    ocrModel: settings.LOCAL_OCR_MODEL,
                    embedModel: settings.LOCAL_EMBED_MODEL,
                    apiBase: settings.LOCAL_MODEL_API_BASE,
                    processingMode: settings.PROCESSING_MODE,
                  });
                  // Only extract Google API key in cloud mode
                  if (mode === "cloud") {
                    const apiKeys = (settings.API_KEYS as Record<string, string>) || {};
                    if (apiKeys.gemini_api_key) {
                      googleApiKey = apiKeys.gemini_api_key;
                    }
                  }
                }
              }
            }
          } catch (weaviateErr) {
            console.warn("[WS process_collection] Weaviate getUserTenants failed:", (weaviateErr as Error).message);
            // resolvedTenantId may already be set from Postgres above — that's fine
          }
        }

        // Hard stop: if we couldn't resolve a real tenantId, the Collection metadata would
        // get stored with tenant_id = user_id (wrong), making it invisible on the Data page.
        if (!resolvedTenantId) {
          plog("PIPELINE_ABORT", { reason: "tenant_not_resolved", user_id: ingest_user_id }, "error");
          send({ type: "error", message: wsMsg.tenant.couldNotResolve });
          return;
        }

        if (mode === "cloud" && !googleApiKey) {
          send({ type: "error", message: wsMsg.apiKeys.geminiRequired });
          return;
        }
        const startTs = Date.now();
        const allRecords: unknown[] = [];
        setIngestionActive(true);

        try { // ingestion try/finally — guarantees setIngestionActive(false) on exit

        send({ type: "progress", percent: 2, label: "Initializing…" });

        // ── Warn if OCR slot is needed but not running (conversation mode) ──
        // In conversation mode, only Flash(:8082) + Brain(:8081) are running.
        // If the user imports images or PDFs, vision extraction quality will be
        // reduced without the OCR slot (:8083). Warn but don't block.
        if (mode === "local") {
          const currentStackMode = stackMode;
          const hasImageFiles = files.some(f =>
            f.mime_type.startsWith("image/") ||
            f.mime_type === "application/pdf"
          );
          if (hasImageFiles && currentStackMode === "conversation") {
            const { checkSlotHealth } = await import("./services/ingestion/IngestionEngine");
            const ocrRunning = await checkSlotHealth(8083, tenantSettings);
            if (!ocrRunning) {
              send({
                type: "extraction_warning",
                message: wsMsg.ocr.visionModelNotRunning,
              });
            }
          }
        }

        // ── Pass 1: Auto-detect global context from first image page ──────
        // Mirrors importer.py get_global_context() — runs one fast Gemini call
        // on the first page to extract company name + year as context_label.
        // Only runs in cloud mode and when first file is an image (PDF page).
        let resolvedContext = context;
        if (
          mode === "cloud" &&
          googleApiKey &&
          files.length > 0 &&
          files[0].mime_type.startsWith("image/")
        ) {
          send({ type: "progress", percent: 3, label: "Detecting document context…" });
          try {
            const detected = await detectGlobalContext(
              files[0].content_b64,
              files[0].mime_type,
              googleApiKey,
              tenantSettings
            );
            if (detected) {
              resolvedContext = detected;
              logInfo(`[WS process_collection] Auto-detected context: "${detected}"`);
            }
          } catch (ctxErr) {
            console.warn("[WS process_collection] Context detection failed (non-fatal):", (ctxErr as Error).message);
          }
        }

        // ── Pass 1b: Local mode context detection ─────────────────────────
        // Same purpose as cloud detection but uses the local vision model (OCR :8083)
        // with /no_think prefix. Only runs when cloud detection didn't run.
        // Skip for tiny files (< 10 KB) — they rarely have a parseable document header.
        const firstFileBytes = files.length > 0 ? Math.round(files[0].content_b64.length * 0.75) : 0;
        if (
          mode === "local" &&
          !resolvedContext &&
          files.length > 0 &&
          files[0].mime_type.startsWith("image/") &&
          firstFileBytes >= 10_240
        ) {
          send({ type: "progress", percent: 3, label: "Detecting document context (local)…" });
          try {
            const detected = await detectLocalContext(
              files[0].content_b64,
              files[0].mime_type,
              tenantSettings
            );
            if (detected) {
              resolvedContext = detected;
              logInfo(`[WS process_collection] Auto-detected context (local): "${detected}"`);
            }
          } catch (ctxErr) {
            console.warn("[WS process_collection] Local context detection failed (non-fatal):", (ctxErr as Error).message);
          }
        }

        // ── Save original files to disk for source-file download ─────────────
        // Files are saved to ./uploads/<tenantId>/<collectionName>/<filename>
        // so /api/files/download can serve them back later.
        const uploadsDir = `${import.meta.dir}/../../uploads/${resolvedTenantId}/${collection_name}`;
        try {
          const { mkdir } = await import("fs/promises");
          await mkdir(uploadsDir, { recursive: true });
          for (const rawFile of files) {
            try {
              const buf = Buffer.from(rawFile.content_b64, "base64");
              const safeName = rawFile.filename.replace(/[^a-zA-Z0-9._-]/g, "_");
              await Bun.write(`${uploadsDir}/${safeName}`, buf);
            } catch (saveErr) {
              console.warn(`[WS process_collection] Could not save original file "${rawFile.filename}" (non-fatal):`, (saveErr as Error).message);
            }
          }
        } catch (mkdirErr) {
          console.warn("[WS process_collection] Could not create uploads dir (non-fatal):", (mkdirErr as Error).message);
        }

        // ── Pre-process all files (server-side) ──────────────────────────
        // FilePreprocessor decodes each file into LLM-ready payloads:
        //   PDF  (local)  → text/plain chunks via pdf-parse
        //   PDF  (cloud)  → application/pdf pass-through (Gemini reads natively)
        //   DOCX          → text/plain via mammoth
        //   XLSX/XLS      → text/csv per sheet via xlsx
        //   images/text/* → pass-through unchanged
        // This removes all browser-side pdfjs dependency.
        send({ type: "progress", percent: 4, label: "Preprocessing files…" });
        const expandedFiles: Array<{ filename: string; content_b64: string; mime_type: string }> = [];
        for (const rawFile of files) {
          try {
            const expanded = await preprocessFile(rawFile, mode as "cloud" | "local");
            expandedFiles.push(...expanded);
          } catch (ppErr) {
            console.warn(`[WS process_collection] Preprocessor failed for ${rawFile.filename}:`, (ppErr as Error).message);
            expandedFiles.push(rawFile); // fallback: use raw file
          }
        }

        plog("PREPROCESS_SUMMARY", {
          inputFiles: files.length,
          expandedPages: expandedFiles.length,
          mimes: [...new Set(expandedFiles.map(f => f.mime_type))].join(", "),
          pages: expandedFiles.map(f => f.filename).join(" | "),
        });

        // ── Stack mode + slot health summary ────────────────────────────────
        // Logged once before the extraction loop so we can see exactly which
        // models/ports will be used for this ingestion run.
        const currentStackModeLog = stackMode;
        plog("STACK_STATE", {
          stackMode: currentStackModeLog,
          processingMode: mode,
          isBigBrain: currentStackModeLog === "big_brain",
          hasTextFiles: expandedFiles.some(f => f.mime_type.startsWith("text/") || f.mime_type === "application/json"),
          hasImageFiles: expandedFiles.some(f => f.mime_type.startsWith("image/")),
          hasPdfFiles: expandedFiles.some(f => f.mime_type === "application/pdf"),
        });

        if (currentStackModeLog === "big_brain") {
          plog("BRAIN_MODE_INFO", {
            note: "All extraction routes through brain slot :8081 (gemini-big-brain)",
            textModel: "gemini-big-brain",
            visionModel: "gemini-big-brain",
            routerPort: 8090,
          });
        }

        const totalPages = expandedFiles.length;
        let abortIngestion = false;

        for (let i = 0; i < expandedFiles.length; i++) {
          if (abortIngestion) break;
          const file = expandedFiles[i];
          const pageNum = i + 1;
          const percent = 5 + Math.floor((i / totalPages) * 85);

          // Compact X/Y label — matches both FilePreprocessor output patterns:
          //   "Report.pdf (Page 3/10)"  →  "3/10"
          //   "Doc.docx (part 2/4)"     →  "2/4"
          //   plain filename            →  "N/total"
          let pageLabel: string;
          const pageMatch = file.filename.match(/\((?:Page|part|chunk)\s+(\d+)\/(\d+)\)/i);
          if (pageMatch) {
            pageLabel = `${pageMatch[1]}/${pageMatch[2]}`;
          } else {
            pageLabel = `${pageNum}/${totalPages}`;
          }

          // vision = true when this page is routed to the vision model (not text LLM).
          // Cloud: image/* and application/pdf go to Gemini inlineData (vision path).
          // Local standard: image/* — text PDFs are pre-converted to text/plain by FilePreprocessor;
          //   image-only PDFs are converted to image/jpeg by pdftoppm and show as Vision here.
          // Local big_brain: image/* — Qwen3-VL-32B handles vision via brain slot (8081).
          const currentStackMode = stackMode; // capture module-level value at this tick
          const usingVision =
            mode === "cloud"
              ? file.mime_type.startsWith("image/") || file.mime_type === "application/pdf"
              : file.mime_type.startsWith("image/");  // includes pdftoppm-converted PDF pages

          send({ type: "progress", percent, label: `Analyzing ${pageLabel}`, vision: usingVision });
          send({ type: "ingestion_progress", file: file.filename, step: "extracting" });

          // Inject current stack mode so IngestionEngine can make routing decisions
          // (e.g. big_brain: route all content through router→8081, not visionUrl→8083)
          // ALWAYS include STACK_MODE — even in conversation mode with no tenantSettings.
          // If settings is undefined, IngestionEngine defaults to "conversation" and uses
          // LOCAL_CONFIG defaults, which is correct — but loses any user-configured
          // LOCAL_MODEL_API_BASE / LOCAL_BASE_MODEL overrides stored in tenant settings.
          // Spreading tenantSettings (possibly {}) guarantees both STACK_MODE and all
          // model overrides are forwarded in every code path.
          const settingsWithStack: Record<string, unknown> = {
            ...(tenantSettings ?? {}),
            STACK_MODE: currentStackMode,
          };

          try {
            const records = await extractPage(
              file.content_b64,
              file.mime_type,
              file.filename,
              resolvedContext,
              mode as ProcessingMode,
              googleApiKey,
              settingsWithStack   // ← was: tenantSettings (STACK_MODE was computed but never passed)
            );
            send({ type: "ingestion_progress", file: file.filename, step: "parsed", count: records.length });
            // Warn when a file produces 0 records — helps users diagnose model/routing issues
            // without needing to dig through backend logs.
            if (records.length === 0) {
              const modeHint = mode === "local"
                ? `Local ${(settingsWithStack?.STACK_MODE as string) ?? "conversation"} mode — check that the correct AI model is running and restart the stack if needed.`
                : "Cloud mode — check your Gemini API key is valid.";
              console.warn(`[WS process_collection] 0 records from ${file.filename} — ${modeHint}`);
              send({
                type: "extraction_warning",
                file: file.filename,
                message: `⚠ No records extracted from "${file.filename}". ${modeHint}`,
              });
            }
            for (const r of records) {
              // Strip any FilePreprocessor suffix to store clean original filename:
              //   "Report.pdf (Page 3/10)"   → "Report.pdf"
              //   "Doc.docx (part 2/4)"      → "Doc.docx"
              //   "Data.xlsx — Sheet: Sales" → "Data.xlsx"
              r.source_filename = file.filename
                .replace(/\s*\((?:Page|part|chunk)\s+\d+\/\d+\)\s*$/i, "")
                .replace(/\s*—\s*Sheet:.*$/i, "")
                .trim();
              allRecords.push(r);
              send({ type: "record", data: r });
            }
            // Rate-limit: 1s between Gemini calls in cloud mode (mirrors time.sleep(1))
            // Skip delay after the last page to not slow down finalization
            if (mode === "cloud" && i < expandedFiles.length - 1) {
              await sleep(1000);
            }
          } catch (e: unknown) {
            if (e instanceof RouterConnectionError) {
              // If we already have records from earlier pages, or this is not the
              // first page, warn about this file but continue — don't discard everything.
              // Only abort completely when the very first file fails (stack clearly not running).
              if (allRecords.length > 0 || i > 0) {
                console.warn(`[WS process_collection] Skipping ${file.filename} (model unavailable): ${e.message}`);
                send({ type: "progress", percent, label: `⚠ Skipped: ${pageLabel} — model unavailable` });
              } else {
                // First file, no records yet → stack is down → abort with clear message.
                send({ type: "error", message: e.message });
                abortIngestion = true;
              }
            } else {
              send({ type: "error", message: `${file.filename}: ${(e as Error).message}` });
            }
          }
        }

        // ── Embed & store in Weaviate ──────────────────────────────────────
        send({ type: "progress", percent: 92, label: "Embedding records…" });

        // WEAVIATE_URL has the full URL (e.g. "http://localhost:8080")
        const weaviateUrl = process.env.WEAVIATE_URL
          || (process.env.WEAVIATE_HOST
              ? `http://${process.env.WEAVIATE_HOST}:${process.env.WEAVIATE_PORT || "8080"}`
              : "http://localhost:8080");
        let storedCount = 0;
        let embedderProvider = "local";
        // Resolve the embed model from tenant settings so the user's configured
        // LOCAL_EMBED_MODEL is used instead of the hardcoded singleton default.
        const localEmbedModelId = resolveEmbedModel("local", tenantSettings);
        let embedderModel = localEmbedModelId;

        // ── Helper: embed via Gemini Embedding API (cloud mode) ───────────
        const embedWithGemini = async (texts: string[], apiKey: string, settings?: Record<string, unknown>): Promise<number[][]> => {
          const modelId = resolveEmbedModel("cloud", settings) || "gemini-embedding-001";
          const { GoogleGenerativeAI } = await import("@google/generative-ai");
          const genAI = new GoogleGenerativeAI(apiKey);
          const model = genAI.getGenerativeModel({ model: modelId });
          // batchEmbedContents: chunks of 100 (Gemini API limit per batch)
          const BATCH = 100;
          const results: number[][] = [];
          for (let i = 0; i < texts.length; i += BATCH) {
            const chunk = texts.slice(i, i + BATCH);
            send({ type: "progress", percent: 92 + Math.floor((i / texts.length) * 4), label: `Embedding ${Math.min(i + BATCH, texts.length)}/${texts.length}…` });
            const res = await model.batchEmbedContents({
              requests: chunk.map((t) => ({ content: { role: "user", parts: [{ text: t || " " }] } })),
            });
            for (const e of res.embeddings) {
              results.push(e.values);
            }
          }
          return results;
        };

        if (allRecords.length > 0 && collection_name) {
          const typedRecords = allRecords as ExtractedRecord[];
          const texts = typedRecords.map((r) => r.content || " ");

          // 1. Ensure Weaviate class exists
          try {
            const schemaRes = await fetch(`${weaviateUrl}/v1/schema/${collection_name}`);
            if (!schemaRes.ok) {
              await fetch(`${weaviateUrl}/v1/schema`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  class: collection_name,
                  description: `Ingested collection: ${collection_name}`,
                  vectorizer: "none",
                  vectorIndexType: "hnsw",
                  properties: [
                    { name: "content",         dataType: ["text"] },
                    { name: "category",        dataType: ["text"] },
                    { name: "keywords",        dataType: ["text[]"] },
                    { name: "primary_date",    dataType: ["text"] },
                    { name: "primary_value",   dataType: ["number"] },
                    { name: "status",          dataType: ["text"] },
                    { name: "priority",        dataType: ["text"] },
                    { name: "image_url",       dataType: ["text"] },
                    { name: "chart_labels",    dataType: ["text[]"] },
                    { name: "chart_values",    dataType: ["number[]"] },
                    { name: "raw_details",     dataType: ["text"] },
                    { name: "source_filename", dataType: ["text"] },
                    { name: "tenant_id",       dataType: ["text"] },
                  ],
                }),
              });
            }
          } catch (schemaErr) {
            console.warn("[WS process_collection] Schema check/create failed:", (schemaErr as Error).message);
          }

          // 2. Embed — cloud mode uses Gemini Embedding API; local falls back to sentence-transformers
          let vectors: number[][] = [];
          try {
            if (mode === "cloud" && googleApiKey) {
              send({ type: "progress", percent: 93, label: "Generating cloud embeddings…" });
              plog("EMBED_START", { model: "gemini-embedding", provider: "gemini", records: texts.length });
              const embedTs = Date.now();
              vectors = await embedWithGemini(texts, googleApiKey, tenantSettings);
              embedderProvider = "gemini";
              embedderModel = resolveEmbedModel("cloud", tenantSettings) || "gemini-embedding-001";
              plog("EMBED_DONE", { model: embedderModel, provider: "gemini", vectors: vectors.length, dims: vectors[0]?.length, durationMs: Date.now() - embedTs });
            } else {
              send({ type: "progress", percent: 93, label: "Generating local embeddings…" });
              plog("EMBED_START", { model: localEmbedModelId, provider: "local", records: texts.length });
              const embedTs = Date.now();
              // Use the tenant-configured LOCAL_EMBED_MODEL via the per-model cached instance.
              // Falls back to the default (all-MiniLM-L6-v2) when no model is configured.
              vectors = await EmbeddingService.forModel(localEmbedModelId).embed(texts);
              embedderProvider = "local";
              embedderModel = localEmbedModelId;
              plog("EMBED_DONE", { model: embedderModel, provider: "local", vectors: vectors.length, dims: vectors[0]?.length, durationMs: Date.now() - embedTs });
            }
          } catch (embedErr) {
            // Embedding failed — use zero vectors so records still get stored (content searchable)
            console.warn("[WS process_collection] Embedding failed, using zero vectors:", (embedErr as Error).message);
            send({ type: "progress", percent: 94, label: "Embedding unavailable — storing without vectors…" });
            plog("EMBED_WARN", { reason: (embedErr as Error).message, fallback: "zero_vectors" }, "warn");
            // Use the correct dimension for the configured model:
            //   cloud: gemini-embedding-001 = 3072 dims
            //   local: look up from LOCAL_EMBED_MODELS catalog; default 384 (MiniLM)
            const localEmbedDim = LOCAL_EMBED_MODELS.find(m => m.value === localEmbedModelId)?.dims ?? 384;
            const dim = (mode === "cloud") ? 3072 : localEmbedDim;
            vectors = typedRecords.map(() => new Array(dim).fill(0));
            embedderProvider = "none";
            embedderModel = "zero-vector-fallback";
          }

          // 3. Build Weaviate batch objects
          const batchObjects = typedRecords.map((r, i) => ({
            class: collection_name,
            properties: {
              content:         r.content,
              category:        r.category,
              keywords:        r.keywords,
              primary_date:    r.primary_date ?? "",
              primary_value:   typeof r.primary_value === "number" ? r.primary_value : 0,
              status:          r.status,
              priority:        r.priority,
              image_url:       r.image_url,
              chart_labels:    r.chart_labels,
              chart_values:    r.chart_values,
              raw_details:     JSON.stringify(r.raw_details ?? {}),
              source_filename: r.source_filename ?? "",
              tenant_id:       resolvedTenantId,
            },
            vector: vectors[i] ?? new Array(vectors[0]?.length || 384).fill(0),
          }));

          // 4. Batch insert
          send({ type: "progress", percent: 96, label: "Storing in Weaviate…" });
          try {
            plog("WEAVIATE_INSERT_START", { class: collection_name, objects: batchObjects.length, weaviateUrl });
            const insertTs = Date.now();
            const insertRes = await fetch(`${weaviateUrl}/v1/batch/objects`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ objects: batchObjects }),
            });

            if (insertRes.ok) {
              const results = await insertRes.json();
              if (Array.isArray(results)) {
                storedCount = results.filter((r: { id?: unknown; result?: { status?: string } }) => r.id || r.result?.status === "SUCCESS").length;
                if (storedCount === 0 && results.length > 0) storedCount = results.length;
              } else {
                const inner = (results as { results?: unknown })?.results;
                storedCount = Array.isArray(inner) ? inner.length : allRecords.length;
              }
              plog("WEAVIATE_INSERT_DONE", { class: collection_name, stored: storedCount, attempted: batchObjects.length, durationMs: Date.now() - insertTs });
            } else {
              const errText = await insertRes.text();
              console.error(`[WS process_collection] Weaviate batch insert error ${insertRes.status}: ${errText}`);
              plog("WEAVIATE_INSERT_ERROR", { class: collection_name, status: insertRes.status, error: errText.slice(0, 200) }, "error");
              // Fallback: count the records we tried to insert
              storedCount = typedRecords.length;
            }
          } catch (insertErr) {
            console.error("[WS process_collection] Batch insert failed:", (insertErr as Error).message);
            plog("WEAVIATE_INSERT_ERROR", { class: collection_name, error: (insertErr as Error).message }, "error");
            storedCount = 0;
          }

          // 5. Register collection metadata — always attempt, even if insert partially failed
          send({ type: "progress", percent: 98, label: "Registering collection…" });
          // Build source_files list for FilesPage display
          const sourceFiles = [...new Set(
            (allRecords as ExtractedRecord[]).map((r) => r.source_filename).filter(Boolean)
          )];
          const richMetadata = {
            collection_name,
            source_files: sourceFiles,
            record_count: storedCount,
            embedder_model: embedderModel,
            ingested_at: new Date().toISOString(),
          };
          try {
            // ── Duplicate prevention: check if a Collection entry already exists ──
            // When the user adds files to an existing collection, we update it instead
            // of creating a second Collection object in Weaviate.
            let collectionId: string;
            const existingColRes = await weaviateService["client"].graphql
              .get()
              .withClassName("Collection")
              .withWhere({
                operator: "And",
                operands: [
                  { path: ["weaviate_collection_name"], operator: "Equal", valueString: collection_name },
                  { path: ["tenant_id"], operator: "Equal", valueString: resolvedTenantId! },
                ],
              })
              // NOTE: source_files is NOT a top-level Weaviate property — it lives inside metadata_json.
              // Querying it as a field causes "Cannot query field source_files on type Collection".
              .withFields("_additional { id } uuid record_count metadata_json")
              .withLimit(1)
              .do();
            const existingCol = existingColRes?.data?.Get?.Collection?.[0];

            if (existingCol?._additional?.id) {
              // Already exists — merge record count and source_files, don't create duplicate
              collectionId = existingCol.uuid ?? existingCol._additional.id;
              // Parse metadata_json first — source_files lives inside it, not as a top-level field
              let prevMeta: Record<string, unknown> = {};
              try { prevMeta = JSON.parse(existingCol.metadata_json ?? "{}"); } catch { /* */ }
              const prevSourceFiles: string[] = Array.isArray(prevMeta.source_files) ? prevMeta.source_files as string[] : [];
              const mergedSourceFiles = [...new Set([...prevSourceFiles, ...sourceFiles])];
              const mergedMeta = { ...prevMeta, source_files: mergedSourceFiles, record_count: (prevMeta.record_count as number ?? 0) + storedCount, updated_at: new Date().toISOString() };
              await weaviateService["client"].data
                .merger()
                .withClassName("Collection")
                .withId(existingCol._additional.id)
                .withProperties({ record_count: (prevMeta.record_count as number ?? 0) + storedCount, metadata_json: JSON.stringify(mergedMeta), updated_at: new Date().toISOString() })
                .do();
              logInfo(`[WS process_collection] Existing collection updated (no duplicate created): ${collection_name} (id: ${collectionId})`);
            } else {
              // New collection — create the registry entry
              collectionId = `collection-${Date.now()}-${collection_name}`;
              await weaviateService.createCollectionMetadata({
                id: collectionId,
                tenant_id: resolvedTenantId!,
                name: collection_name,
                weaviate_collection_name: collection_name,
                owner_user_id: ingest_user_id ?? resolvedTenantId!,
                embedder_provider: embedderProvider,
                embedder_model: embedderModel,
                vector_field: "vector",
                metadata_json: JSON.stringify(richMetadata),
              });
              logInfo(`[WS process_collection] New collection created: ${collection_name} (id: ${collectionId})`);
            }
            await weaviateService.updateCollectionRecordCount(collectionId, storedCount);

            // Store a basic Analysis placeholder immediately so the collection is visible
            const schemaRes = await fetch(`${weaviateUrl}/v1/schema/${collection_name}`);
            const schemaData = schemaRes.ok ? await schemaRes.json() : null;
            const fieldInfo = (schemaData?.properties || []).map((p: { name?: string; dataType?: unknown; description?: string }) => ({
              name: p.name, dataType: p.dataType, description: p.description || "",
            }));
            await weaviateService.storeAnalysis({
              id: `analysis-${collectionId}`,
              collection_id: collection_name,
              tenant_id: resolvedTenantId!,
              field_metadata: fieldInfo,
              summary: `Collection "${collection_name}" — ${storedCount} records, ${fieldInfo.length} fields.`,
              sample_records: (allRecords as ExtractedRecord[]).slice(0, 5).map((r) => ({
                content: r.content, category: r.category, keywords: r.keywords,
              })),
              field_count: fieldInfo.length,
            }).catch((e: Error) => console.warn("[WS] storeAnalysis placeholder failed (non-fatal):", e.message));
            await weaviateService.updateCollectionStatus(collection_name, "analyzed")
              .catch((e: Error) => console.warn("[WS] updateCollectionStatus failed (non-fatal):", e.message));

            logInfo(`[WS process_collection] Collection metadata registered: ${collection_name} (tenant: ${resolvedTenantId}, records: ${storedCount})`);
            plog("METADATA_REGISTERED", {
              collection: collection_name,
              tenant: resolvedTenantId,
              records: storedCount,
              sourceFiles: sourceFiles,
              embedder: `${embedderProvider}/${embedderModel}`,
            });
          } catch (metaErr) {
            console.error("[WS process_collection] ⚠️ Metadata registration FAILED — collection will not appear on the Data page:", (metaErr as Error).message, metaErr);
            send({ type: "progress", percent: 99, label: `⚠️ Warning: collection metadata not saved (${(metaErr as Error).message}). Data was stored but may not appear in the collections list.` });
          }
        }

        send({ type: "progress", percent: 100, label: "Finalizing…" });
        const duration = (Date.now() - startTs) / 1000;
        send({ type: "done", total: storedCount, duration_s: duration, collection_name, mode });
        plogSection("INGESTION PIPELINE COMPLETE");
        plog("PIPELINE_DONE", {
          collection: collection_name,
          totalRecords: storedCount,
          allExtracted: (allRecords as ExtractedRecord[]).length,
          durationSec: duration.toFixed(1),
          mode,
          tenant: resolvedTenantId,
        });

        // ── Background LLM analysis (fire-and-forget) ────────────────────────
        // Run after "done" so the client doesn't wait for it. Uses the same
        // analyseCollection path as the manual Re-Analyze button.
        // send() calls inside it will silently fail if the WS is already closed.
        if (storedCount > 0) {
          void (async () => {
            try {
              logInfo(`[WS process_collection] Launching background LLM analysis for "${collection_name}"…`);
              await analyseCollection({
                weaviateService,
                collectionName: collection_name,
                mode: mode as ProcessingMode,
                settings: tenantSettings,
                send: (msg: object) => {
                  // Progress from analysis goes to console only — WS may already be closed
                  const m = msg as Record<string, unknown>;
                  if (m.type !== "progress") {
                    logInfo(`[BG analysis] ${JSON.stringify(m).slice(0, 120)}`);
                  }
                },
              });
              logInfo(`[WS process_collection] Background LLM analysis complete for "${collection_name}"`);
            } catch (bgErr) {
              console.warn(`[WS process_collection] Background LLM analysis failed for "${collection_name}" (non-fatal):`, (bgErr as Error).message);
            }
          })();
        }

        } finally {
          setIngestionActive(false);
        }
        return;
      }

      // ── Collection analysis path: type === "start" with collection_name ──
      if (data?.type !== "start") return;

      const { collection_name, user_id: analysis_user_id } = data as { collection_name?: string; user_id?: string };
      if (!collection_name) {
        send({ type: "error", message: wsMsg.collections.collectionNameRequired });
        return;
      }

      // Resolve tenant settings so the analysis uses user-configured models
      let analysisSettings: Record<string, unknown> | undefined;
      if (analysis_user_id) {
        try {
          const tenants = await weaviateService.getUserTenants(analysis_user_id);
          if (tenants.length > 0) {
            const configs = await weaviateService.getTenantConfigs(tenants[0].tenant_id);
            const defaultCfg = configs.find((c: { is_default?: boolean }) => c.is_default) || configs[0];
            if (defaultCfg?.uuid) {
              const loaded = await weaviateService.getTenantConfig(defaultCfg.uuid);
              analysisSettings = loaded?.backend?.settings as Record<string, unknown> | undefined;
            }
          }
        } catch (settingsErr) {
          console.warn("[WS process_collection] Analysis settings lookup failed (non-fatal):", (settingsErr as Error).message);
        }
      }

      try {
        const result = await analyseCollection({
          weaviateService,
          collectionName: collection_name,
          mode: (data?.mode as ProcessingMode) || "cloud",
          settings: analysisSettings,
          send,
        });

        send({
          type: "completed",
          collection_name,
          metadata: result,
        });
      } catch (err) {
        send({ type: "error", message: (err as Error).message });
      }
    },
    close() {
      // intentionally empty
    },
  });

// Add external route modules (they modify the app in place).
// The decorated `app` carries a deep Elysia generic that is not assignable to
// the bare `Elysia` parameter these factories declare, so hand them a typed
// reference to the same instance — the cast is compile-time only, and every
// factory mutates this exact object.
const routeApp = app as unknown as Elysia;
try {
  createSettingsRoutes(routeApp);
  createAdminUsersRoutes(routeApp);
  createModelCatalogRoutes(routeApp);
  createThemeRoutes(routeApp, weaviateService);
  createSystemConfigRoutes(routeApp);
  createCollectionRoutes(routeApp, weaviateService);
  createDataImportRoutes(routeApp, weaviateService);
  createFeedbackRoutes(routeApp, weaviateService);
  createUtilRoutes(routeApp, weaviateService);
  createToolsRoutes(routeApp);
  createDiagnosticsRoutes(routeApp, weaviateService);
  createApiRoutes(routeApp, weaviateService);
  createTreeConfigRoutes(routeApp, weaviateService);
  createDbRoutes(routeApp, weaviateService);
} catch (e) {
  console.warn("Failed to load routes:", e);
}

app.listen(process.env.PORT || 3000);

const PORT = process.env.PORT || 3000;
logInfo("\n============================================================");
logInfo("✅ BACKEND READY");
logInfo(`✅ Server is running at http://localhost:${PORT}`);
logInfo(`🗺️  Route index: http://localhost:${PORT}/api/routes`);
logInfo("🔐 Multi-tenancy enabled with automatic tenant filtering");
logInfo("============================================================\n");

import { Elysia, t } from "elysia";
import { cors } from "@elysiajs/cors";
import { swagger } from "@elysiajs/swagger";
import { jwt } from "@elysiajs/jwt";
import { PrismaClient } from "@prisma/client";
import * as bcrypt from "bcrypt";
import createSettingsRoutes from "./routes/settings";
import createDataImportRoutes from "./routes/data-import";
import { createEmbeddingsRoute } from "./routes/embeddings";
import { IngestionManager } from "./embeddings/IngestionManager";
import { EmbeddingRouter } from "./embeddings/EmbeddingRouter";
import { AuditLogger } from "./audit/AuditLogger";

// Initialize Prisma client
const prisma = new PrismaClient();

// Initialize embedding system
const embeddingRouter = new EmbeddingRouter();
const auditLogger = new AuditLogger(async (record) => {
  // TODO: Persist to audit table if needed
  console.log("[AUDIT]", record);
});
const ingestionManager = new IngestionManager(embeddingRouter, auditLogger);

// JWT Secret from environment
const JWT_SECRET = process.env.JWT_SECRET || "dev-insecure-secret-change-me-in-production";

// Types
interface RegisterRequest {
  email: string;
  password: string;
  company_name?: string;
}

interface LoginRequest {
  email: string;
  password: string;
}

// Create ElysiaJS server
const app = new Elysia()
  .use(cors({
    origin: process.env.NODE_ENV === "production" 
      ? process.env.ALLOWED_ORIGINS?.split(",") || "http://localhost:3000"
      : true
  }))
  .use(swagger())
  .use(jwt({
    name: "jwt",
    secret: JWT_SECRET,
  }))
  .decorate("prisma", prisma)
  
  // ============================================
  // HEALTH CHECK
  // ============================================
  .get("/api/health", () => ({
    status: "ok",
    timestamp: new Date().toISOString(),
  }))

  // ============================================
  // AUTHENTICATION ENDPOINTS
  // ============================================

  // Register endpoint
  .post("/auth/register", async ({ body, prisma, set }) => {
    try {
      const { email, password, company_name } = body as RegisterRequest;

      // Validate input
      if (!email || !password) {
        set.status = 400;
        return {
          success: false,
          message: "Email and password are required",
        };
      }

      if (password.length < 6) {
        set.status = 400;
        return {
          success: false,
          message: "Password must be at least 6 characters",
        };
      }

      if (!/(?=.*[a-zA-Z])(?=.*\d)/.test(password)) {
        set.status = 400;
        return {
          success: false,
          message: "Password must contain both letters and numbers",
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
          message: "User already exists with this email",
        };
      }

      // Hash password
      const passwordHash = await bcrypt.hash(password, 10);

      // Create tenant
      const tenant = await prisma.tenant.create({
        data: {
          name: company_name || email.split("@")[0],
          weaviateTenantId: `tenant-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`,
        },
      });

      // Create tenant config (auto-created with defaults)
      await prisma.tenantConfig.create({
        data: {
          tenantId: tenant.id,
        },
      });

      // Create user with ADMIN role
      const user = await prisma.user.create({
        data: {
          email,
          passwordHash,
          role: "ADMIN",
          tenantId: tenant.id,
        },
      });

      return {
        success: true,
        message: "User registered successfully",
        tenant_id: tenant.id,
        user_id: user.id,
        user: {
          id: user.id,
          email: user.email,
          role: user.role,
          tenantId: user.tenantId,
        },
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : "Registration failed";
      console.error("[AUTH] Registration error:", message);
      set.status = 500;
      return {
        success: false,
        message: "Registration failed. Please try again.",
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
  .post("/auth/login", async ({ body, jwt, prisma, set }) => {
    try {
      const { email, password } = body as LoginRequest;

      // Validate input
      if (!email || !password) {
        set.status = 400;
        return {
          success: false,
          message: "Email and password are required",
        };
      }

      // Find user by email
      const user = await prisma.user.findUnique({
        where: { email },
        include: { tenant: true },
      });

      if (!user) {
        set.status = 401;
        return {
          success: false,
          message: "Invalid email or password",
        };
      }

      // Verify password
      const isPasswordValid = await bcrypt.compare(password, user.passwordHash);
      if (!isPasswordValid) {
        set.status = 401;
        return {
          success: false,
          message: "Invalid email or password",
        };
      }

      // Create JWT token
      const token = await jwt.sign({
        userId: user.id,
        email: user.email,
        role: user.role,
        tenantId: user.tenantId,
      });

      set.status = 200;
      return {
        success: true,
        access_token: token,
        token_type: "Bearer",
        expires_in: 3600,
        user: {
          id: user.id,
          email: user.email,
          role: user.role,
          tenantId: user.tenantId,
        },
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : "Login failed";
      console.error("[AUTH] Login error:", message);
      set.status = 500;
      return {
        success: false,
        message: "Login failed. Please try again.",
      };
    }
  }, {
    body: t.Object({
      email: t.String({ format: "email" }),
      password: t.String(),
    }),
  })

  // ============================================
  // MULTI-TENANCY API ROUTES
  // ============================================
  .get("/api/config", async ({ headers }) => {
    // Get config endpoint (will be enhanced with tenancy middleware in routes)
    return {
      success: true,
      message: "Use authenticated endpoint for full config",
    };
  })

  // Initialize user endpoint - called after registration/login or for guest mode
  .post("/init/user/:user_id", async ({ params, prisma }) => {
    try {
      const { user_id } = params;

      // Try to get real user with tenant
      const user = await prisma.user.findUnique({
        where: { id: user_id },
        include: { tenant: true },
      });

      if (user) {
        // Real authenticated user - get their tenant config (get first/default)
        let config = await prisma.tenantConfig.findFirst({
          where: { tenantId: user.tenantId },
        });

        if (!config) {
          config = await prisma.tenantConfig.create({
            data: {
              tenantId: user.tenantId || "",
            },
          });
        }

        return {
          user_exists: true,
          config: config,
          frontend_config: {
            weaviateUrl: config.weaviateUrl,
            modelProvider: config.modelProvider,
            modelName: config.modelName,
          },
          correct_settings: {
            base_model: !!config.modelName,
            base_provider: !!config.modelProvider,
            complex_model: !!config.modelName,
            complex_provider: !!config.modelProvider,
            wcd_url: !!config.weaviateUrl,
            wcd_api_key: !!config.weaviateApiKey,
          },
        };
      } else {
        // Guest mode - return default configuration
        // This allows guest users to have a working session
        const guestConfigId = `guest-${user_id}-${Date.now()}`;
        return {
          user_exists: false,
          config: {
            id: guestConfigId,
            tenantId: user_id,
            weaviateUrl: process.env.WEAVIATE_URL || "http://localhost:8080",
            weaviateApiKey: process.env.WEAVIATE_API_KEY || null,
            weaviateCollectionName: "documents",
            weaviateTenancyField: "tenant_id",
            modelProvider: process.env.BASE_PROVIDER || "openai",
            modelName: process.env.BASE_MODEL || "gpt-4-turbo",
            modelApiKey: null,
            enableVectorSearch: true,
            enableAiFeatures: true,
            maxTokensPerRequest: 2000,
            maxDocumentsPerQuery: 100,
            canAccessExternalApis: false,
            canInviteUsers: true,
            createdAt: new Date(),
            updatedAt: new Date(),
          },
          frontend_config: {
            weaviateUrl: process.env.WEAVIATE_URL || "http://localhost:8080",
            modelProvider: process.env.BASE_PROVIDER || "openai",
            modelName: process.env.BASE_MODEL || "gpt-4-turbo",
          },
          correct_settings: {
            base_model: !!process.env.BASE_MODEL,
            base_provider: !!process.env.BASE_PROVIDER,
            complex_model: !!process.env.BASE_MODEL,
            complex_provider: !!process.env.BASE_PROVIDER,
            wcd_url: !!process.env.WEAVIATE_URL,
            wcd_api_key: !!process.env.WEAVIATE_API_KEY,
          },
        };
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : "Initialization failed";
      return {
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

  // Initialize tree endpoint - returns collection tree/metadata
  .post("/init/tree/:user_id/:collection_id", async ({ params, prisma }) => {
    try {
      const { user_id, collection_id } = params;

      // Simply return the collection tree structure
      // Don't do any actual loading - this is just for initialization
      return {
        error: "",
        collection_id,
        tree: {
          id: collection_id,
          name: collection_id,
          documents: [],
          metadata: {},
        },
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : "Failed to get tree";
      return { error: message, tree: null };
    }
  })

  // Analyze endpoint - triggers collection analysis and embedding
  .post("/api/analyze/collection", async ({ body, headers }) => {
    try {
      const { userId, collectionId } = body as { userId: string; collectionId: string };
      
      if (!userId || !collectionId) {
        return { success: false, error: "Missing userId or collectionId" };
      }

      console.log(`\n📊 Analyzing collection: ${collectionId} for user: ${userId}`);

      // Get user and collection details
      const user = await prisma.user.findUnique({
        where: { id: userId },
      });

      if (!user) {
        return { success: false, error: "User not found" };
      }

      // TODO: Analyze collection from Weaviate and return insights
      // This is a placeholder - real implementation would:
      // 1. Query Weaviate for collection stats
      // 2. Run semantic analysis
      // 3. Extract key topics
      // 4. Return insights

      return {
        success: true,
        collection_id: collectionId,
        status: "analyzed",
        insights: {
          totalChunks: 0,
          topicsIdentified: [],
          semanticDensity: 0,
        },
      };
    } catch (error) {
      console.error("❌ Analysis failed:", error);
      return {
        success: false,
        error: error instanceof Error ? error.message : "Unknown error",
      };
    }
  })

  // WebSocket endpoint for process_collection
  .ws("/ws/process_collection", {
    open(ws) {
      console.log("✅ WebSocket client connected to /ws/process_collection");
      ws.send(JSON.stringify({ type: "connected", status: "ready" }));
    },
    message(ws, message) {
      try {
        const data = typeof message === "string" ? JSON.parse(message) : message;
        console.log("📩 Process collection message received:", data);

        // Send acknowledgment
        ws.send(
          JSON.stringify({
            type: "ack",
            status: "processing",
            message: "Collection processing started",
          })
        );

        // Simulate processing
        setTimeout(() => {
          ws.send(
            JSON.stringify({
              type: "complete",
              status: "success",
              message: "Collection processing completed",
            })
          );
        }, 1000);
      } catch (error) {
        console.error("❌ Error in process_collection:", error);
        ws.send(
          JSON.stringify({
            type: "error",
            status: "failed",
            message: error instanceof Error ? error.message : "Unknown error",
          })
        );
      }
    },
    close(ws) {
      console.log("🔌 WebSocket client disconnected from /ws/process_collection");
    },
    error(error) {
      console.error("❌ WebSocket error on /ws/process_collection:", error);
    },
  })

  // WebSocket endpoint for queries
  .ws("/ws/query", {
    open(ws) {
      console.log("✅ WebSocket client connected to /ws/query");
      ws.send(JSON.stringify({ type: "connected", status: "ready" }));
    },
    message(ws, message) {
      try {
        const data = typeof message === "string" ? JSON.parse(message) : message;
        console.log("📩 Query message received:", data);

        // Send acknowledgment
        ws.send(
          JSON.stringify({
            type: "ack",
            status: "processing",
            message: "Query processing started",
          })
        );

        // Simulate query response
        setTimeout(() => {
          ws.send(
            JSON.stringify({
              type: "result",
              status: "success",
              data: {
                results: [],
                count: 0,
              },
              message: "Query completed",
            })
          );
        }, 500);
      } catch (error) {
        console.error("❌ Error in query handler:", error);
        ws.send(
          JSON.stringify({
            type: "error",
            status: "failed",
            message: error instanceof Error ? error.message : "Unknown error",
          })
        );
      }
    },
    close(ws) {
      console.log("🔌 WebSocket client disconnected from /ws/query");
    },
    error(error) {
      console.error("❌ WebSocket error on /ws/query:", error);
    },
  })

  // Get saved trees for user
  .get("/db/:user_id/saved_trees", async ({ params, prisma }) => {
    try {
      const { user_id } = params;

      const user = await prisma.user.findUnique({
        where: { id: user_id },
      });

      if (!user) {
        return { error: "User not found", saved_trees: [] };
      }

      // TODO: Implement saved trees retrieval from database
      // For now, return empty array
      return {
        saved_trees: [],
        count: 0,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : "Failed to get saved trees";
      return { error: message, saved_trees: [] };
    }
  })

  // Get collections list for user
  .get("/collections/:user_id/list", async ({ params, prisma }) => {
    try {
      const { user_id } = params;

      console.log(`\n📋 FETCHING COLLECTIONS FOR USER: ${user_id}`);

      const user = await prisma.user.findUnique({
        where: { id: user_id },
        include: { tenant: true },
      });

      if (!user) {
        console.warn(`⚠️  User not found (might be guest): ${user_id}`);
        console.log(`Guest users have no persistent collections`);
        return { 
          error: "", 
          collections: [],
          warnings: ["Guest mode - collections are not persisted"],
        };
      }

      const tenantId = user.tenantId;
      console.log(`✅ User belongs to tenant: ${tenantId}`);

      // Get tenant config to access Weaviate
      const tenantConfig = await prisma.tenantConfig.findFirst({
        where: { tenantId },
      });

      if (!tenantConfig) {
        console.error(`❌ No tenant config for tenant: ${tenantId}`);
        return { error: "Tenant not configured", collections: [] };
      }

      console.log(`📊 Fetching data collections from database...`);

      // Get all data collections for this tenant from our database
      const dataCollections = await prisma.dataCollection.findMany({
        where: { tenantId },
      });

      console.log(`✅ Found ${dataCollections.length} data collections in database`);

      // Transform to response format
      const collections = dataCollections.map((dc) => ({
        collection_id: dc.id,
        weaviate_collection_name: dc.weaviateCollectionName,
        display_name: dc.displayName || dc.weaviateCollectionName,
        record_count: dc.recordCount,
        embedder_provider: dc.embedderProvider,
        embedder_model: dc.embedderModel,
        vector_field: dc.vectorField,
        status: dc.status,
        processed: dc.status === "analyzed", // Mark as processed if analyzed
        created_at: dc.createdAt?.toISOString(),
        updated_at: dc.updatedAt?.toISOString(),
      }));

      const warnings: string[] = [];
      if (collections.length === 0) {
        warnings.push("No collections found for this tenant");
      }

      console.log(`\n${'='.repeat(60)}`);
      console.log(`📋 COLLECTIONS LIST RESPONSE`);
      console.log(`${'='.repeat(60)}`);
      collections.forEach((c, i) => {
        console.log(`[${i + 1}] ${c.display_name}`);
        console.log(`    Weaviate Collection: ${c.weaviate_collection_name}`);
        console.log(`    Records: ${c.record_count}`);
        console.log(`    Status: ${c.status}`);
      });
      console.log(`${'='.repeat(60)}\n`);

      return {
        collections,
        count: collections.length,
        tenant_id: tenantId,
        warnings,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : "Failed to get collections";
      console.error(`❌ Error fetching collections:`, message);
      return { error: message, collections: [] };
    }
  })

  // Get user config models
  .get("/user/config/models", async ({ params, prisma }) => {
    try {
      // Return all available models grouped by provider
      const models = {
        openai: {
          "gpt-4-turbo": { name: "GPT-4 Turbo", api_keys: ["openai_api_key"], speed: "slow", accuracy: "high" },
          "gpt-4": { name: "GPT-4", api_keys: ["openai_api_key"], speed: "medium", accuracy: "high" },
          "gpt-3.5-turbo": { name: "GPT-3.5 Turbo", api_keys: ["openai_api_key"], speed: "fast", accuracy: "medium" },
        },
        anthropic: {
          "claude-3-opus": { name: "Claude 3 Opus", api_keys: ["anthropic_api_key"], speed: "slow", accuracy: "high" },
          "claude-3-sonnet": { name: "Claude 3 Sonnet", api_keys: ["anthropic_api_key"], speed: "medium", accuracy: "high" },
          "claude-3-haiku": { name: "Claude 3 Haiku", api_keys: ["anthropic_api_key"], speed: "fast", accuracy: "medium" },
        },
        google: {
          "gemini-pro": { name: "Gemini Pro", api_keys: ["google_api_key"], speed: "fast", accuracy: "high" },
          "gemini-pro-vision": { name: "Gemini Pro Vision", api_keys: ["google_api_key"], speed: "medium", accuracy: "high" },
        },
      };

      return {
        models: models,
        error: "",
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : "Failed to get models";
      return { error: message, models: {} };
    }
  })

  // Get user config list - MUST come before /:user_id endpoint to avoid route collision
  .get("/user/config/:user_id/list", async ({ params, prisma }) => {
    try {
      const { user_id } = params;

      const user = await prisma.user.findUnique({
        where: { id: user_id },
        include: { tenant: true },
      });

      if (!user) {
        // Guest mode - return default guest config
        return {
          configs: [
            {
              config_id: `guest-${user_id}`,
              name: "Guest Configuration",
              last_update_time: new Date().toISOString(),
              default: true,
            },
          ],
          warnings: ["Running in guest mode - configuration is not persisted"],
        };
      }

      // Authenticated user - get ALL their tenant configs from database
      const configs = await prisma.tenantConfig.findMany({
        where: { tenantId: user.tenantId },
        orderBy: { updatedAt: 'desc' },
      });

      if (configs.length === 0) {
        return {
          configs: [],
          warnings: ["No configs found for this tenant"],
        };
      }

      // Return all configs for this tenant
      return {
        configs: configs.map((config) => ({
          config_id: config.id,
          name: config.name || "Default Configuration",
          last_update_time: config.updatedAt?.toISOString() || new Date().toISOString(),
          default: config.default || false,  // Use actual default field from DB!
        })),
        warnings: [],
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : "Failed to get config list";
      return { error: message, configs: [], warnings: [] };
    }
  })


  // Get user current config
  .get("/user/config/:user_id", async ({ params, prisma }) => {
    try {
      const { user_id } = params;

      const user = await prisma.user.findUnique({
        where: { id: user_id },
      });

      if (!user) {
        // Guest mode - return default config
        const guestConfigId = `guest-${user_id}`;
        return {
          config: {
            id: guestConfigId,
            tenantId: user_id,
            weaviateUrl: process.env.WEAVIATE_URL || "http://localhost:8080",
            weaviateApiKey: process.env.WEAVIATE_API_KEY || null,
            modelProvider: process.env.BASE_PROVIDER || "openai",
            modelName: process.env.BASE_MODEL || "gpt-4-turbo",
            createdAt: new Date(),
            updatedAt: new Date(),
          },
          frontend_config: {
            weaviateUrl: process.env.WEAVIATE_URL || "http://localhost:8080",
            modelProvider: process.env.BASE_PROVIDER || "openai",
            modelName: process.env.BASE_MODEL || "gpt-4-turbo",
          },
          warnings: ["Running in guest mode"],
        };
      }

      // Get tenant config (get first/default)
      let config = await prisma.tenantConfig.findFirst({
        where: { tenantId: user.tenantId },
      });

      if (!config) {
        // Create default config if not exists
        config = await prisma.tenantConfig.create({
          data: {
            tenantId: user.tenantId,
            modelProvider: "openai",
            modelName: "gpt-4-turbo",
            weaviateUrl: "http://localhost:8080",
          },
        });
      }

      // Parse settings if it's stored as JSON string
      const configWithSettings = {
        ...config,
        settings: typeof config.settings === 'string' ? JSON.parse(config.settings) : config.settings,
      };

      return {
        config: configWithSettings,
        frontend_config: {
          weaviateUrl: config.weaviateUrl,
          weaviateApiKey: config.weaviateApiKey,
          modelProvider: config.modelProvider,
          modelName: config.modelName,
        },
        warnings: [],
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : "Failed to get config";
      return {
        error: message,
        config: null,
        frontend_config: null,
        warnings: [],
      };
    }
  })


  // Create new user config
  .post("/user/config/:user_id/new", async ({ params, prisma }) => {
    try {
      const { user_id } = params;

      const user = await prisma.user.findUnique({
        where: { id: user_id },
      });

      if (!user) {
        // Guest mode - create a new guest config with unique ID
        const newConfigId = `guest-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
        return {
          error: "",
          config: {
            id: newConfigId,
            tenantId: user_id,
            weaviateUrl: process.env.WEAVIATE_URL || "http://localhost:8080",
            weaviateApiKey: process.env.WEAVIATE_API_KEY || null,
            modelProvider: process.env.BASE_PROVIDER || "openai",
            modelName: process.env.BASE_MODEL || "gpt-4-turbo",
            createdAt: new Date(),
            updatedAt: new Date(),
          },
          frontend_config: {
            weaviateUrl: process.env.WEAVIATE_URL || "http://localhost:8080",
            modelProvider: process.env.BASE_PROVIDER || "openai",
            modelName: process.env.BASE_MODEL || "gpt-4-turbo",
          },
          warnings: ["Guest mode: configuration is not persisted"],
        };
      }

      // Create new config for authenticated user
      const newConfig = await prisma.tenantConfig.create({
        data: {
          tenantId: user.tenantId,
          name: "Default Configuration",
          modelProvider: "openai",
          modelName: "gpt-4-turbo",
          weaviateUrl: "http://localhost:8080",
          weaviateApiKey: null,
          weaviateCollectionName: "documents",
          weaviateTenancyField: "tenant_id",
          enableVectorSearch: true,
          enableAiFeatures: true,
          maxTokensPerRequest: 2000,
          maxDocumentsPerQuery: 100,
          canAccessExternalApis: false,
          canInviteUsers: true,
        },
      });

      return {
        error: "",
        config: newConfig,
        frontend_config: {
          weaviateUrl: newConfig.weaviateUrl,
          modelProvider: newConfig.modelProvider,
          modelName: newConfig.modelName,
        },
        warnings: [],
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : "Failed to create config";
      return { error: message, config: null, frontend_config: null, warnings: [] };
    }
  })

  // Save/Update user config
  .post("/user/config/:user_id/:config_id", async ({ params, prisma, body }) => {
    try {
      const { user_id, config_id } = params;
      const data = body as any;

      const user = await prisma.user.findUnique({
        where: { id: user_id },
      });

      if (!user) {
        // Guest mode - allow saving but don't persist to DB
        // Just return the config as-is (in-memory only)
        return {
          error: "",
          config: data.config || {
            id: config_id,
            tenantId: user_id,
          },
          frontend_config: data.frontend_config || {},
          warnings: ["Guest mode: configuration is not persisted to database"],
        };
      }

      // Authenticated user - save to database
      const updateData: any = {
        name: data.name || data.config?.name || "Default Configuration",
        modelProvider: data.config?.modelProvider,
        modelName: data.config?.modelName,
        weaviateUrl: data.config?.weaviateUrl,
        weaviateApiKey: data.config?.weaviateApiKey,
        updatedAt: new Date(),
      };

      // Add Elysia Storage Configuration from frontend_config
      if (data.frontend_config) {
        updateData.weaviateStorageUrl = data.frontend_config.save_location_wcd_url;
        updateData.weaviateStorageApiKey = data.frontend_config.save_location_wcd_api_key;
        updateData.saveConfigs = data.frontend_config.save_configs_to_weaviate !== false;
        updateData.saveConversations = data.frontend_config.save_trees_to_weaviate !== false;
        updateData.weaviateGrpcPort = data.frontend_config.save_location_weaviate_grpc_port || 50051;
        updateData.weaviateGrpcHost = data.frontend_config.save_location_weaviate_grpc_host || "localhost";
        updateData.weaviateTreeTimeout = data.frontend_config.save_location_local_weaviate_port || 0;
        updateData.weaviateClientTimeout = data.frontend_config.save_location_local_weaviate_grpc_port || 0;
      }

      // If marking as default, unmark other configs first
      if (data.default === true) {
        await prisma.tenantConfig.updateMany({
          where: { tenantId: user.tenantId },
          data: { default: false },
        });
        updateData.default = true;
      } else if (data.default === false) {
        updateData.default = false;
      }

      // Save settings if provided
      if (data.config?.settings) {
        updateData.settings = JSON.stringify(data.config.settings);
      }

      // Parse and validate numeric fields
      if (data.frontend_config) {
        // Convert string numbers to integers
        const grpcPort = parseInt(String(data.frontend_config.save_location_weaviate_grpc_port)) || 50051;
        const treeTimeout = parseInt(String(data.frontend_config.save_location_local_weaviate_port)) || 0;
        const clientTimeout = parseInt(String(data.frontend_config.save_location_local_weaviate_grpc_port)) || 0;

        updateData.weaviateGrpcPort = grpcPort;
        updateData.weaviateTreeTimeout = treeTimeout;
        updateData.weaviateClientTimeout = clientTimeout;
      }

      // First, try to update existing config by ID
      let config = await prisma.tenantConfig.findUnique({
        where: { id: config_id },
      });

      if (config && config.tenantId === user.tenantId) {
        // Config exists and belongs to this tenant - update it
        config = await prisma.tenantConfig.update({
          where: { id: config_id },
          data: updateData,
        });
      } else {
        // Config doesn't exist or doesn't belong to this tenant
        // Check if there's a config with the same name - if so, replace it
        const existingByName = await prisma.tenantConfig.findFirst({
          where: {
            tenantId: user.tenantId,
            name: updateData.name,
          },
        });

        if (existingByName) {
          // Replace the existing config with same name
          config = await prisma.tenantConfig.update({
            where: { id: existingByName.id },
            data: updateData,
          });
        } else {
          // Create new config - ensure all required fields are present
          const createData = {
            id: config_id,
            tenantId: user.tenantId,
            ...updateData,
            // Set defaults for any missing fields
            weaviateUrl: updateData.weaviateUrl || "http://localhost:8080",
            modelProvider: updateData.modelProvider || "openai",
            modelName: updateData.modelName || "gpt-4-turbo",
            weaviateCollectionName: "documents",
            weaviateTenancyField: "tenant_id",
            enableVectorSearch: true,
            enableAiFeatures: true,
            maxTokensPerRequest: 2000,
            maxDocumentsPerQuery: 100,
            canAccessExternalApis: false,
            canInviteUsers: true,
          };

          config = await prisma.tenantConfig.create({
            data: createData,
          });
        }
      }

      // Parse settings back to object if it's a string
      const configWithParsedSettings = {
        ...config,
        settings: typeof config.settings === 'string' ? JSON.parse(config.settings || '{}') : config.settings,
      };

      return {
        error: "",
        config: configWithParsedSettings,
        frontend_config: {
          weaviateUrl: config.weaviateUrl,
          weaviateApiKey: config.weaviateApiKey,
          modelProvider: config.modelProvider,
          modelName: config.modelName,
          // Elysia Storage Configuration
          save_location_weaviate_is_local: config.weaviateStorageUrl?.includes("localhost") || false,
          save_location_weaviate_is_custom: config.weaviateStorageUrl ? !config.weaviateStorageUrl.includes("localhost") && !config.weaviateStorageUrl.includes("cloud") : false,
          save_location_wcd_url: config.weaviateStorageUrl || "http://localhost:8080",
          save_location_wcd_api_key: config.weaviateStorageApiKey || "",
          save_configs_to_weaviate: config.saveConfigs !== false,
          save_trees_to_weaviate: config.saveConversations !== false,
          // Weaviate Cluster Configuration
          save_location_weaviate_grpc_port: config.weaviateGrpcPort || 50051,
          save_location_weaviate_grpc_host: config.weaviateGrpcHost || "localhost",
          save_location_local_weaviate_port: config.weaviateTreeTimeout || 0,
          save_location_local_weaviate_grpc_port: config.weaviateClientTimeout || 0,
        },
        warnings: [],
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : "Failed to save config";
      return {
        error: message,
        config: null,
        frontend_config: null,
        warnings: [],
      };
    }
  }, {
    body: t.Object({
      name: t.Optional(t.String()),
      config: t.Optional(t.Record(t.String(), t.Any())),
      frontend_config: t.Optional(t.Record(t.String(), t.Any())),
      default: t.Optional(t.Boolean()),
    }),
  })

  // Load/Get user config by config_id - FIXED to actually use config_id
  .get("/user/config/:user_id/:config_id/load", async ({ params, prisma }) => {
    try {
      const { user_id, config_id } = params;

      const user = await prisma.user.findUnique({
        where: { id: user_id },
      });

      if (!user) {
        // Guest mode - return the guest config
        return {
          error: "",
          config: {
            id: config_id,
            tenantId: user_id,
            weaviateUrl: process.env.WEAVIATE_URL || "http://localhost:8080",
            weaviateApiKey: process.env.WEAVIATE_API_KEY || null,
            modelProvider: process.env.BASE_PROVIDER || "openai",
            modelName: process.env.BASE_MODEL || "gpt-4-turbo",
            createdAt: new Date(),
            updatedAt: new Date(),
          },
          frontend_config: {
            weaviateUrl: process.env.WEAVIATE_URL || "http://localhost:8080",
            modelProvider: process.env.BASE_PROVIDER || "openai",
            modelName: process.env.BASE_MODEL || "gpt-4-turbo",
          },
          warnings: ["Guest mode: using default config"],
        };
      }

      // Get the specific config by ID (not just the first one!)
      let config = await prisma.tenantConfig.findUnique({
        where: { id: config_id },
      });

      // If config doesn't exist by ID, try finding by name for backward compatibility
      if (!config) {
        config = await prisma.tenantConfig.findFirst({
          where: { 
            tenantId: user.tenantId,
            name: config_id, // config_id might be a name
          },
        });
      }

      if (!config) {
        // Return a default empty config
        return {
          error: "",
          config: {
            id: config_id,
            tenantId: user.tenantId,
            weaviateUrl: "http://localhost:8080",
            weaviateApiKey: null,
            modelProvider: "openai",
            modelName: "gpt-4-turbo",
            weaviateCollectionName: "documents",
            weaviateTenancyField: "tenant_id",
            enableVectorSearch: true,
            enableAiFeatures: true,
            maxTokensPerRequest: 2000,
            maxDocumentsPerQuery: 100,
            canAccessExternalApis: false,
            canInviteUsers: true,
            createdAt: new Date(),
            updatedAt: new Date(),
          },
          frontend_config: {
            weaviateUrl: "http://localhost:8080",
            modelProvider: "openai",
            modelName: "gpt-4-turbo",
            save_location_wcd_url: "http://localhost:8080",
            save_location_weaviate_is_local: true,
            save_location_weaviate_is_custom: false,
          },
          warnings: ["Config not found, using defaults"],
        };
      }

      // Parse settings if stored as JSON string
      const configWithSettings = {
        ...config,
        settings: typeof config.settings === 'string' ? JSON.parse(config.settings || '{}') : config.settings,
      };

      return {
        error: "",
        config: configWithSettings,
        frontend_config: {
          weaviateUrl: config.weaviateUrl,
          weaviateApiKey: config.weaviateApiKey,
          modelProvider: config.modelProvider,
          modelName: config.modelName,
          // Elysia Storage Configuration
          save_location_weaviate_is_local: config.weaviateStorageUrl?.includes("localhost") || true,
          save_location_weaviate_is_custom: config.weaviateStorageUrl ? !config.weaviateStorageUrl.includes("localhost") && !config.weaviateStorageUrl.includes("cloud") : false,
          save_location_wcd_url: config.weaviateStorageUrl || "http://localhost:8080",
          save_location_wcd_api_key: config.weaviateStorageApiKey || "",
          save_configs_to_weaviate: config.saveConfigs !== false,
          save_trees_to_weaviate: config.saveConversations !== false,
          // Weaviate Cluster Configuration
          save_location_weaviate_grpc_port: config.weaviateGrpcPort || 50051,
          save_location_weaviate_grpc_host: config.weaviateGrpcHost || "localhost",
          save_location_local_weaviate_port: config.weaviateTreeTimeout || 0,
          save_location_local_weaviate_grpc_port: config.weaviateClientTimeout || 0,
        },
        warnings: [],
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : "Failed to load config";
      return {
        error: message,
        config: null,
        frontend_config: null,
        warnings: [],
      };
    }
  })

  // Delete user config
  .delete("/user/config/:user_id/:config_id", async ({ params, prisma }) => {
    try {
      const { user_id, config_id } = params;

      const user = await prisma.user.findUnique({
        where: { id: user_id },
      });

      if (!user) {
        // Guest mode - can't delete guest configs
        return {
          error: "Cannot delete guest configs",
          success: false,
        };
      }

      // Try to delete the config
      try {
        await prisma.tenantConfig.delete({
          where: { id: config_id },
        });
      } catch (e) {
        // Config might not exist, that's okay
        console.log(`Config ${config_id} not found, ignoring delete`);
      }

      return {
        error: "",
        success: true,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : "Failed to delete config";
      return {
        error: message,
        success: false,
      };
    }
  })

  // Add embeddings routes (new clean implementation)
  createEmbeddingsRoute(app);

  // Add settings routes
  createSettingsRoutes(app);

  // Add data import routes
  createDataImportRoutes(app);

app.listen(process.env.PORT || 3000);

const PORT = process.env.PORT || 3000;
console.log("✅ Server is running at http://localhost:" + PORT);
console.log("📚 API Documentation: http://localhost:" + PORT + "/swagger");
console.log("🔐 Multi-tenancy enabled with automatic tenant filtering");

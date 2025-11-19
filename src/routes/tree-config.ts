/**
 * Tree Config Routes
 * Mirrors: elysia/api/routes/tree_config.py
 *
 * Handles per-conversation config overrides.
 * Trees inherit from user config by default; these routes let them diverge.
 * In our multi-tenant TS implementation, tree configs are stored per-conversation
 * in the Conversation Weaviate class (alongside saved tree data).
 */

import { Elysia } from "elysia";
import { WeaviateService } from "../weaviate/service";
import {
  defaultBackendConfig,
  defaultSettings,
  BackendConfig,
  Settings,
} from "../config/defaults";

// In-memory tree config store (mirrors Python's in-memory UserManager.trees)
// Key: `${user_id}:${conversation_id}`
const treeConfigCache = new Map<string, BackendConfig>();

function treeKey(user_id: string, conversation_id: string) {
  return `${user_id}:${conversation_id}`;
}

export default function createTreeConfigRoutes(app: Elysia, weaviateService: WeaviateService) {
  return app

    // GET /tree/config/:user_id/:conversation_id
    .get("/tree/config/:user_id/:conversation_id", async ({ params, set }: any) => {
      try {
        const { user_id, conversation_id } = params;
        console.log(`\n🌳 GET TREE CONFIG: user=${user_id} conv=${conversation_id}`);

        const key = treeKey(user_id, conversation_id);

        // Check cache first
        if (treeConfigCache.has(key)) {
          return { error: "", config: treeConfigCache.get(key) };
        }

        // Fall back to user's default config
        const userTenants = await weaviateService.getUserTenants(user_id).catch(() => null);
        if (userTenants && userTenants.length > 0) {
          const tenantId = userTenants[0].tenant_id;
          const configs = await weaviateService.getTenantConfigs(tenantId).catch(() => []);
          const defaultMeta = configs.find((c: any) => c.is_default) || configs[0];
          if (defaultMeta?.uuid) {
            const loaded = await weaviateService.getTenantConfig(defaultMeta.uuid).catch(() => null);
            if (loaded) {
              const treeConfig: BackendConfig = { ...loaded.backend, id: "tree_config", name: "Tree Config" };
              treeConfigCache.set(key, treeConfig);
              return { error: "", config: treeConfig };
            }
          }
        }

        // Return bare default
        const cfg = defaultBackendConfig("tree_config");
        cfg.name = "Tree Config";
        treeConfigCache.set(key, cfg);
        return { error: "", config: cfg };
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        console.error("❌ Error getting tree config:", msg);
        set.status = 500;
        return { error: msg, config: null };
      }
    })

    // POST /tree/config/:user_id/:conversation_id/new  — reset to defaults
    .post("/tree/config/:user_id/:conversation_id/new", async ({ params, set }: any) => {
      try {
        const { user_id, conversation_id } = params;
        console.log(`\n✨ NEW TREE CONFIG: user=${user_id} conv=${conversation_id}`);

        const cfg = defaultBackendConfig("tree_config");
        cfg.name = "Tree Config";
        treeConfigCache.set(treeKey(user_id, conversation_id), cfg);
        return { error: "", config: cfg };
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        set.status = 500;
        return { error: msg, config: null };
      }
    })

    // POST /tree/config/:user_id/:conversation_id  — save / update tree config
    .post("/tree/config/:user_id/:conversation_id", async ({ params, body, set }: any) => {
      try {
        const { user_id, conversation_id } = params;
        const data = (body as any) || {};
        console.log(`\n💾 SAVE TREE CONFIG: user=${user_id} conv=${conversation_id}`);

        const key = treeKey(user_id, conversation_id);
        const existing: BackendConfig = treeConfigCache.get(key) || defaultBackendConfig("tree_config");

        // Merge incoming settings (strip API keys per reference — tree configs don't allow key changes)
        const incomingSettings: Partial<Settings> = { ...(data.settings || {}) };
        delete (incomingSettings as any).API_KEYS;
        delete (incomingSettings as any).WCD_URL;
        delete (incomingSettings as any).WCD_API_KEY;

        const merged: BackendConfig = {
          ...existing,
          style: data.style ?? existing.style,
          agent_description: data.agent_description ?? existing.agent_description,
          end_goal: data.end_goal ?? existing.end_goal,
          branch_initialisation: data.branch_initialisation ?? existing.branch_initialisation,
          settings: { ...existing.settings, ...incomingSettings },
        };

        treeConfigCache.set(key, merged);
        return { error: "", config: merged };
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        set.status = 500;
        return { error: msg, config: null };
      }
    })

    // POST /tree/config/:user_id/:conversation_id/:config_id/load  — load a saved config into tree
    .post("/tree/config/:user_id/:conversation_id/:config_id/load", async ({ params, set }: any) => {
      try {
        const { user_id, conversation_id, config_id } = params;
        console.log(`\n📂 LOAD CONFIG INTO TREE: user=${user_id} conv=${conversation_id} cfg=${config_id}`);

        const loaded = await weaviateService.getTenantConfig(config_id);
        if (!loaded) {
          set.status = 404;
          return { error: `Config ${config_id} not found`, config: null };
        }

        // Strip API keys — tree configs don't inherit user key changes
        const treeSettings: Settings = { ...loaded.backend.settings };
        treeSettings.API_KEYS = {};

        const treeConfig: BackendConfig = {
          ...loaded.backend,
          id: "tree_config",
          name: "Tree Config",
          settings: treeSettings,
        };

        treeConfigCache.set(treeKey(user_id, conversation_id), treeConfig);
        return { error: "", config: treeConfig };
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        set.status = 500;
        return { error: msg, config: null };
      }
    });
}


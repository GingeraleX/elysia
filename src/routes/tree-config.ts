/**
 * Tree Config Routes
 * Mirrors: elysia/api/routes/tree_config.py
 *
 * Handles per-conversation config overrides.
 * Trees inherit from user config by default; these routes let them diverge.
 * In our multi-tenant TS implementation, tree configs are stored per-conversation
 * in the Conversation Weaviate class (alongside saved tree data).
 */

import type { DecoratedApp } from "../app/base";
import type { ConfigPort, TenantPort } from "./route-deps";
import type {
  BackendConfig,
  Settings} from "../config/defaults";
import {
  defaultBackendConfig
} from "../config/defaults";
import { logInfo } from "../services/pipeline-logger";
import { STATUS_BY_CODE } from "../http/errors";

// In-memory tree config store (mirrors Python's in-memory UserManager.trees)
// Key: `${user_id}:${conversation_id}`
const treeConfigCache = new Map<string, BackendConfig>();

// Conversations whose agent config was explicitly saved in the chat panel —
// the TS counterpart of Python's `tree._config_modified`. Only these supersede
// the Settings config; a plain panel view (GET) seeds the cache but stays
// inheriting. The frontend gates the Reset button on this flag being returned.
const overriddenChats = new Set<string>();

function treeKey(user_id: string, conversation_id: string) {
  return `${user_id}:${conversation_id}`;
}

/**
 * Read the live per-conversation config from the same process cache the chat
 * pipeline runs in. /ws/query uses this to apply style / agent_description /
 * end_goal to the answering prompt — without it the panel would only ever
 * round-trip values that nothing consumes. Returns null unless the
 * conversation actually overrides Settings, so chats that merely had the
 * panel opened keep following the live Settings config.
 */
export function peekTreeConfig(user_id: string, conversation_id: string): BackendConfig | null {
  const key = treeKey(user_id, conversation_id);
  if (!overriddenChats.has(key)) return null;
  return treeConfigCache.get(key) ?? null;
}

/**
 * Resolve the user's Settings config (the tenant default) as a tree config.
 * New chats and Reset both start from this — not from the hardcoded factory
 * defaults — so "any new chat starts from the settings one" holds.
 */
async function loadDefaultTreeConfig(
  weaviateService: ConfigPort & TenantPort,
  user_id: string
): Promise<BackendConfig> {
  const userTenants = await weaviateService.getUserTenants(user_id).catch(() => null);
  if (userTenants && userTenants.length > 0) {
    const tenantId = userTenants[0].tenant_id;
    const configs = await weaviateService.getTenantConfigs(tenantId).catch(() => []);
    const defaultMeta = configs.find((c: { is_default?: boolean }) => c.is_default) || configs[0];
    if (defaultMeta?.uuid) {
      const loaded = await weaviateService.getTenantConfig(defaultMeta.uuid).catch(() => null);
      if (loaded) {
        return { ...loaded.backend, id: "tree_config", name: "Tree Config" };
      }
    }
  }
  const cfg = defaultBackendConfig("tree_config");
  cfg.name = "Tree Config";
  return cfg;
}

export default function createTreeConfigRoutes(
  app: DecoratedApp,
  weaviateService: ConfigPort & TenantPort
) {
  return app

    // GET /tree/config/:user_id/:conversation_id
    .get("/tree/config/:user_id/:conversation_id", async ({ params, set }) => {
      try {
        const { user_id, conversation_id } = params;
        logInfo(`\n🌳 GET TREE CONFIG: user=${user_id} conv=${conversation_id}`);

        const key = treeKey(user_id, conversation_id);

        // Check cache first
        if (treeConfigCache.has(key)) {
          return { error: "", config: treeConfigCache.get(key), overridden: overriddenChats.has(key) };
        }

        // Fall back to user's Settings config, and seed the cache so the chat
        // pipeline sees the same values the panel shows. Seeding is not an
        // override — the conversation still follows Settings.
        const cfg = await loadDefaultTreeConfig(weaviateService, user_id);
        treeConfigCache.set(key, cfg);
        return { error: "", config: cfg, overridden: false };
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        console.error("❌ Error getting tree config:", msg);
        set.status = STATUS_BY_CODE.internal;
        return { error: msg, config: null };
      }
    })

    // POST /tree/config/:user_id/:conversation_id/new  — reset to the user's Settings config
    .post("/tree/config/:user_id/:conversation_id/new", async ({ params, set }) => {
      try {
        const { user_id, conversation_id } = params;
        logInfo(`\n✨ NEW TREE CONFIG: user=${user_id} conv=${conversation_id}`);

        // Drop the per-chat override so the conversation re-inherits the
        // Settings config — the same semantics as reset_tree_config in Python.
        const cfg = await loadDefaultTreeConfig(weaviateService, user_id);
        treeConfigCache.set(treeKey(user_id, conversation_id), cfg);
        overriddenChats.delete(treeKey(user_id, conversation_id));
        return { error: "", config: cfg, overridden: false };
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        set.status = STATUS_BY_CODE.internal;
        return { error: msg, config: null };
      }
    })

    // POST /tree/config/:user_id/:conversation_id  — save / update tree config
    .post("/tree/config/:user_id/:conversation_id", async ({ params, body, set }) => {
      try {
        const { user_id, conversation_id } = params;
        const data = (body ?? {}) as {
          style?: BackendConfig["style"];
          agent_description?: BackendConfig["agent_description"];
          end_goal?: BackendConfig["end_goal"];
          branch_initialisation?: BackendConfig["branch_initialisation"];
          settings?: Partial<Settings>;
        };
        logInfo(`\n💾 SAVE TREE CONFIG: user=${user_id} conv=${conversation_id}`);

        const key = treeKey(user_id, conversation_id);
        const existing: BackendConfig = treeConfigCache.get(key) || defaultBackendConfig("tree_config");

        // Merge incoming settings (strip API keys per reference — tree configs don't allow key changes)
        const incomingSettings: Partial<Settings> = { ...(data.settings || {}) };
        delete incomingSettings.API_KEYS;
        delete incomingSettings.WCD_URL;
        delete incomingSettings.WCD_API_KEY;

        const merged: BackendConfig = {
          ...existing,
          style: data.style ?? existing.style,
          agent_description: data.agent_description ?? existing.agent_description,
          end_goal: data.end_goal ?? existing.end_goal,
          branch_initialisation: data.branch_initialisation ?? existing.branch_initialisation,
          settings: { ...existing.settings, ...incomingSettings },
        };

        treeConfigCache.set(key, merged);
        // The conversation now supersedes the Settings agent config — this
        // flag is what enables the Reset button in the panel.
        overriddenChats.add(key);
        return { error: "", config: merged, overridden: true };
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        set.status = STATUS_BY_CODE.internal;
        return { error: msg, config: null };
      }
    })

    // POST /tree/config/:user_id/:conversation_id/:config_id/load  — load a saved config into tree
    .post("/tree/config/:user_id/:conversation_id/:config_id/load", async ({ params, set }) => {
      try {
        const { user_id, conversation_id, config_id } = params;
        logInfo(`\n📂 LOAD CONFIG INTO TREE: user=${user_id} conv=${conversation_id} cfg=${config_id}`);

        const loaded = await weaviateService.getTenantConfig(config_id);
        if (!loaded) {
          set.status = STATUS_BY_CODE.not_found;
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
        overriddenChats.add(treeKey(user_id, conversation_id));
        return { error: "", config: treeConfig, overridden: true };
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        set.status = STATUS_BY_CODE.internal;
        return { error: msg, config: null };
      }
    });
}


/**
 * tree-config-settings.test.ts — the conversation's settings reach the turn.
 *
 * The chat configuration panel saved a settings object and the turn ignored it:
 * only the agent persona was read back out of the per-conversation override, so
 * every capability toggled there round-tripped through the API and changed
 * nothing. The merge policy is pinned in turn-settings.test.ts; these cases pin
 * the wiring — that the pipeline actually hands the conversation's settings to
 * it, and that an override naming one key leaves the rest of the tenant's alone.
 *
 * The override is saved through the real route, in the real order (the panel
 * reads the conversation's config before it writes it), into the same store the
 * pipeline reads. Nothing here asserts against a seam the product does not use.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Elysia } from "elysia";
import createTreeConfigRoutes from "../../src/presentation/routes/tree-config";
import { runChatTurn } from "../../src/application/chat/chat-turn";
import {
  defaultBackendConfig,
  defaultFrontendConfig,
  defaultSettings,
} from "../../src/domain/config/defaults";
import {
  frameRecorder,
  makeQuotaStore,
  makeService,
  muteLogs,
  noAccount,
  noPresets,
  stubModel,
} from "./support/chat-turn-harness";

const WS = { data: { request: { headers: new Headers({ "x-forwarded-for": "203.0.113.7" }) } } };

/** A reader no other test file touches. Each case gets its own conversation. */
const USER = "settings-wiring-user";

let unmute: () => void = () => {};
let restoreModel: () => void = () => {};
let conversationSeq = 0;

beforeEach(() => {
  unmute = muteLogs();
});

afterEach(() => {
  unmute();
  restoreModel();
});

/** The tenant's stored config, built by the real factories. */
function tenantConfig(tenantSettings: Record<string, unknown>) {
  return {
    backend: {
      ...defaultBackendConfig("cfg-1"),
      settings: { ...defaultSettings(), ...tenantSettings },
    },
    frontend: defaultFrontendConfig(),
  };
}

/** The data port as the turn sees it. */
function tenantService(tenantSettings: Record<string, unknown>) {
  return makeService({
    getTenantConfigs: async () => [{ uuid: "cfg-1", is_default: true }],
    getTenantConfig: async () => tenantConfig(tenantSettings),
  }).service;
}

/**
 * Save a per-conversation override the way the panel does: read the config
 * first, which seeds the store from the tenant's Settings, then write the patch.
 *
 * The store is left at its default — that is the instance `peekTreeConfig` reads
 * inside the pipeline, so a fresh store here would prove nothing.
 */
async function saveOverride(
  conversation: string,
  tenantSettings: Record<string, unknown>,
  patch: Record<string, unknown>,
): Promise<void> {
  const app = new Elysia();
  // The route resolves the reader's tenant before its configs; the turn resolves
  // the tenant itself, so that one method belongs to this boundary only.
  const routeService = {
    ...tenantService(tenantSettings),
    getUserTenants: async () => [{ tenant_id: "tenant-1" }],
  };
  createTreeConfigRoutes(app as never, routeService as never);
  const path = `http://local/tree/config/${USER}/${conversation}`;

  const seeded = await app.handle(new Request(path));
  expect(seeded.status).toBe(200);

  const saved = await app.handle(
    new Request(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ settings: patch }),
    }),
  );
  expect(saved.status).toBe(200);
}

/** Run one turn as that reader, with the tenant's own settings in place. */
function runTurn(conversation: string, tenantSettings: Record<string, unknown>) {
  const rec = frameRecorder();
  return runChatTurn({
    ws: WS,
    send: rec.send,
    data: {
      user_id: USER,
      conversation_id: conversation,
      query_id: "q-1",
      query: "what is in the collection",
      collection_names: [],
      locale: "en",
    },
    weaviateService: tenantService(tenantSettings),
    quotaStore: makeQuotaStore(1),
    accountStatus: noAccount,
    presetLookup: noPresets,
    embedQuery: async () => undefined,
  });
}

/** The model names the turn's requests asked for, in order. */
function modelsAsked(bodies: string[]): string[] {
  return bodies.map((body) => {
    try {
      return String((JSON.parse(body) as { model?: unknown }).model ?? "");
    } catch {
      return "";
    }
  });
}

/** A fresh conversation, so one case's override cannot reach the next. */
function nextConversation(): string {
  conversationSeq += 1;
  return `settings-wiring-conv-${conversationSeq}`;
}

const TENANT = {
  CLOUD_BASE_MODEL: "tenant-base",
  CLOUD_BASE_PROVIDER: "arcanode",
  CLOUD_COMPLEX_MODEL: "tenant-complex",
  CLOUD_COMPLEX_PROVIDER: "arcanode",
};

describe("the conversation's settings in a running turn", () => {
  it("runs on the tenant's model when the conversation overrode nothing", async () => {
    const model = stubModel(["an answer"]);
    restoreModel = model.restore;

    await runTurn(nextConversation(), TENANT);

    expect(modelsAsked(model.bodies)).toContain("tenant-base");
  });

  it("runs on the model the conversation overrode, not the tenant's", async () => {
    // The merge is wholesale: the conversation's settings win key by key. A
    // pipeline that cherry-picked one capability would leave this on the
    // tenant's model, which is the defect these cases exist for.
    const conversation = nextConversation();
    await saveOverride(conversation, TENANT, { CLOUD_BASE_MODEL: "conversation-base" });
    const model = stubModel(["an answer"]);
    restoreModel = model.restore;

    await runTurn(conversation, TENANT);

    const asked = modelsAsked(model.bodies);
    expect(asked).toContain("conversation-base");
    expect(asked).not.toContain("tenant-base");
  });

  it("keeps the tenant's keys the conversation said nothing about", async () => {
    // A merge, not a replacement: an override naming one key must not wipe the
    // rest of the tenant's settings.
    const conversation = nextConversation();
    await saveOverride(conversation, TENANT, { CLOUD_COMPLEX_MODEL: "conversation-complex" });
    const model = stubModel(["an answer"]);
    restoreModel = model.restore;

    await runTurn(conversation, TENANT);

    const asked = modelsAsked(model.bodies);
    expect(asked).toContain("tenant-base");
    expect(asked).toContain("conversation-complex");
    expect(asked).not.toContain("tenant-complex");
  });
});

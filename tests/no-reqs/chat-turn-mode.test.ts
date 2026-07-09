/**
 * A turn runs in its tenant's mode, not the process's.
 *
 * `chat-turn.ts` used to fall back to the deployment-wide `processingMode` when a
 * message carried no `processing_mode`. The fallback is now the caller's tenant's
 * stored PROCESSING_MODE (the deployment default only when the tenant has none),
 * so two tenants on one machine run in different modes. The per-message mode still
 * wins for an approved account, and a guest is pinned to cloud whatever the tenant
 * stores — letting a guest inherit `local` would send the showcase at a GPU door
 * this machine may not be serving.
 *
 * The mode is observed where it actually lands: the URL of the model calls a
 * driven turn makes. Local resolves to the gatekeeper base, cloud to the Arcanode
 * gateway, so the host of every recorded call is the mode the turn ran in.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { runChatTurn } from "../../src/application/chat/chat-turn";
import {
  frameRecorder,
  makeQuotaStore,
  makeService,
  muteLogs,
  noAccount,
  noPresets,
  stubModel,
} from "./support/chat-turn-harness";
import {
  defaultBackendConfig,
  defaultFrontendConfig,
  defaultSettings,
} from "../../src/domain/config/defaults";
import { LOCAL_CONFIG, type ProcessingMode } from "../../src/domain/inference/model-catalog/modes";

const WS = { data: { request: { headers: new Headers({ "x-forwarded-for": "203.0.113.7" }) } } };
const LOCAL_ORIGIN = new URL(LOCAL_CONFIG.MODEL_API_BASE).origin;
const CLOUD_HOST = "llm.arcanode.io";

const approved = async () => ({ id: "user-1", status: "APPROVED" });

/** A tenant whose active config stores the given mode (or none, when null). */
function tenantService(mode: ProcessingMode | null) {
  return makeService({
    resolveTenantForUser: async () => "tenant-1",
    getTenantCollections: async () => [],
    getTenantConfigs: async () => (mode === null ? [] : [{ uuid: "cfg-1", is_default: true }]),
    getTenantConfig: async () =>
      mode === null
        ? null
        : {
            backend: defaultBackendConfig("cfg-1", {
              settings: {
                ...defaultSettings(),
                PROCESSING_MODE: mode,
                LOCAL_MODEL_API_BASE: LOCAL_CONFIG.MODEL_API_BASE,
              },
            }),
            frontend: defaultFrontendConfig(),
          },
  }).service;
}

function drive(opts: {
  service: ReturnType<typeof makeService>["service"];
  accountStatus?: typeof approved | typeof noAccount;
  msgMode?: string;
  deploymentMode?: ProcessingMode;
}) {
  const rec = frameRecorder();
  const model = stubModel(["An ", "answer."]);
  const run = runChatTurn({
    ws: WS,
    send: rec.send,
    data: {
      user_id: "user-1",
      conversation_id: "conv-1",
      query_id: "q-1",
      query: "what can you do",
      collection_names: [],
      locale: "en",
      ...(opts.msgMode === undefined ? {} : { processing_mode: opts.msgMode }),
    },
    weaviateService: opts.service,
    quotaStore: makeQuotaStore(1),
    accountStatus: opts.accountStatus ?? approved,
    presetLookup: noPresets,
    embedQuery: async () => undefined,
    ...(opts.deploymentMode === undefined ? {} : { processingMode: opts.deploymentMode }),
  });
  return { model, run };
}

let unmute: () => void = () => {};
beforeEach(() => {
  unmute = muteLogs();
});
afterEach(() => {
  unmute();
});

describe("the turn's processing mode is the tenant's", () => {
  it("an approved turn with no per-message mode runs in the tenant's local mode", async () => {
    const { model, run } = drive({ service: tenantService("local") });
    await run;
    model.restore();

    expect(model.urls.length).toBeGreaterThan(0);
    expect(model.urls.every((url) => url.startsWith(LOCAL_ORIGIN))).toBe(true);
  });

  it("an approved turn runs in the tenant's cloud mode", async () => {
    const { model, run } = drive({ service: tenantService("cloud") });
    await run;
    model.restore();

    expect(model.urls.length).toBeGreaterThan(0);
    expect(model.urls.some((url) => url.includes(CLOUD_HOST))).toBe(true);
    expect(model.urls.every((url) => !url.startsWith(LOCAL_ORIGIN))).toBe(true);
  });

  it("falls back to the deployment mode when the tenant stores none", async () => {
    const { model, run } = drive({
      service: tenantService(null),
      deploymentMode: "local",
    });
    await run;
    model.restore();

    expect(model.urls.length).toBeGreaterThan(0);
    expect(model.urls.every((url) => url.startsWith(LOCAL_ORIGIN))).toBe(true);
  });

  it("the per-message mode wins over the tenant's for an approved account", async () => {
    const { model, run } = drive({ service: tenantService("local"), msgMode: "cloud" });
    await run;
    model.restore();

    expect(model.urls.some((url) => url.includes(CLOUD_HOST))).toBe(true);
    expect(model.urls.every((url) => !url.startsWith(LOCAL_ORIGIN))).toBe(true);
  });

  it("a guest is pinned to cloud even when the tenant stores local", async () => {
    const { model, run } = drive({
      service: tenantService("local"),
      accountStatus: noAccount,
    });
    await run;
    model.restore();

    expect(model.urls.some((url) => url.includes(CLOUD_HOST))).toBe(true);
    expect(model.urls.every((url) => !url.startsWith(LOCAL_ORIGIN))).toBe(true);
  });
});

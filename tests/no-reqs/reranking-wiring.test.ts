/**
 * The turn's mode, and the re-ranker it must pick.
 *
 * A turn runs in exactly one mode — the *effective* one: the mode the message
 * asked for, the deployment's toggle, or cloud for a guest. The re-ranker
 * belongs to that mode, not to the tenant's saved preference: a local turn
 * re-ranks on the box, and a hosted turn re-ranks through the gateway.
 *
 * The two are different things, and the defect this file pins is that they were
 * confused. The tenant's *stored* settings say "cloud"; the *message* says
 * "local". The turn runs locally, but the tool stage was handed the stored
 * settings, so the re-ranker was built for the other stack — and a local turn's
 * documents were posted to the hosted gateway.
 *
 * The first test is the property that matters: a local turn must not send the
 * tenant's documents to the cloud. The second is the wiring that produces it:
 * the tool stage is handed the mode the turn runs in.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { runChatTurn } from "../../src/application/chat/chat-turn";
import { builtinToolDispatch } from "../../src/application/chat/pipeline/tool-stage";
import {
  nothing,
  type ToolDispatch,
} from "../../src/application/chat/pipeline/tools/tool-contract";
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
  noPresets,
  stubModel,
} from "./support/chat-turn-harness";

const WS = { data: { request: { headers: new Headers() } } };

/** The hosted re-rank endpoint: the one a local turn must never reach. */
const CLOUD_RERANK_URL = "https://llm.arcanode.io/v1/rerank";

/**
 * What the tenant has saved: the cloud stack, with a hosted re-ranker chosen.
 *
 * The saved mode is deliberately the opposite of the mode the turn asks for, so
 * a test that reads the stored settings instead of the turn's mode is caught.
 */
const STORED_SETTINGS = defaultSettings({
  PROCESSING_MODE: "cloud",
  CLOUD_RERANK_MODEL: "rerank-v3.5",
  API_KEYS: { arcanode_api_key: "sk-tenant" },
});

let unmute: () => void = () => {};

beforeEach(() => {
  unmute = muteLogs();
});

afterEach(() => {
  unmute();
});

/** One turn, with the tenant's stored settings and the mode the message asks for. */
async function runTurn(options: { messageMode?: string; toolDispatch?: ToolDispatch }) {
  const { service } = makeService({
    getTenantCollections: async () => [{ weaviate_collection_name: "Docs", name: "Docs" }],
    searchCollection: async () => ({
      items: [{ title: "Price list", content: "The deluxe costs 42." }],
    }),
    getTenantConfigs: async () => [{ uuid: "cfg-1", is_default: true }],
    getTenantConfig: async () => ({
      backend: defaultBackendConfig("cfg-1", { settings: STORED_SETTINGS }),
      frontend: defaultFrontendConfig(),
    }),
  });

  const rec = frameRecorder();
  const model = stubModel(["The deluxe costs 42."]);
  try {
    await runChatTurn({
      ws: WS,
      send: rec.send,
      data: {
        user_id: "u-1",
        conversation_id: "c",
        query_id: "q",
        query: "how much is the deluxe?",
        collection_names: ["Docs"],
        locale: "en",
        ...(options.messageMode ? { processing_mode: options.messageMode } : {}),
      },
      weaviateService: service,
      quotaStore: makeQuotaStore(1),
      // An approved account: a guest is pinned to cloud whatever it asks for.
      accountStatus: async () => ({ id: "u-1", status: "APPROVED" }),
      presetLookup: noPresets,
      // No model download in a turn test: retrieval falls back to BM25.
      embedQuery: async () => undefined,
      ...(options.toolDispatch ? { toolDispatch: options.toolDispatch } : {}),
    });
  } finally {
    model.restore();
  }
  return { rec, urls: model.urls };
}

describe("the re-ranker of a turn", () => {
  it("re-ranks a local turn on the box, never through the hosted gateway", async () => {
    const { urls } = await runTurn({ messageMode: "local" });

    expect(urls.filter((url) => url.includes("/rerank"))).toEqual([]);
    expect(urls).not.toContain(CLOUD_RERANK_URL);
  });

  it("hands the tool stage the mode the turn runs in", async () => {
    let seen: Record<string, unknown> | undefined;
    const toolDispatch: ToolDispatch = {
      ...builtinToolDispatch,
      query: async (ctx) => {
        seen = ctx.settings;
        return nothing();
      },
    };

    await runTurn({ messageMode: "local", toolDispatch });

    // The turn runs locally, whatever the tenant's stored settings say.
    expect(seen?.PROCESSING_MODE).toBe("local");
  });
});

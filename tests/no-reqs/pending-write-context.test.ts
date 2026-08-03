/**
 * pending-write-context.test.ts — a follow-up about a recent change is grounded
 * in the caller's live proposals, not an empty document search.
 *
 * The turn is driven through the real orchestrator: the data port answers with
 * pending proposals, and the answering model's request body must carry the
 * localized section that names them. The read is scoped to the resolved tenant
 * and the asking user — never another caller's proposals.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { runChatTurn } from "../../src/application/chat/chat-turn";
import {
  defaultBackendConfig,
  defaultFrontendConfig,
  defaultSettings,
} from "../../src/domain/config/defaults";
import { getMessages } from "../../src/domain/locales";
import type { PendingWriteRecord } from "../../src/infrastructure/weaviate/erp-pending-write";
import { fetchStub } from "./support/fetch-stub";
import {
  frameRecorder,
  makeQuotaStore,
  makeService,
  muteLogs,
  noAccount,
  noPresets,
  sseBody,
} from "./support/chat-turn-harness";

const WS = { data: { request: { headers: new Headers() } } };
let unmute: () => void = () => {};
let restore: () => void = () => {};
beforeEach(() => {
  unmute = muteLogs();
});
afterEach(() => {
  unmute();
  restore();
});

const proposal: PendingWriteRecord = {
  id: "p1",
  tenant_id: "tenant-1",
  user_id: "u1",
  connection_id: "c1",
  model: "crm.lead",
  method: "create",
  payload: "{}",
  summary: "Create lead Acme",
  status: "pending",
  result: null,
  before: null,
  records: null,
  undo_of: null,
  conversation_id: null,
  query_id: null,
  created_at: "2026-11-15T00:00:00.000Z",
  expires_at: "2026-11-16T00:00:00.000Z",
  decided_at: null,
};

/** A model that routes to the answer node and streams one answer, capturing bodies. */
function stubModel(): { bodies: string[]; restore: () => void } {
  const bodies: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = fetchStub(async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = String(init?.body ?? "");
    bodies.push(body);
    if (body.includes('"stream":true')) {
      return new Response(sseBody(["Answer."]), {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }
    return Response.json({
      choices: [
        {
          message: { content: JSON.stringify({ tool: "text_response", title: "T", summary: "S" }) },
        },
      ],
    });
  });
  return {
    bodies,
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

async function turn(pending: PendingWriteRecord[], decided: PendingWriteRecord[] = []) {
  const reads: { tenant: string; user: string }[] = [];
  const decidedReads: { tenant: string; user: string; limit: number }[] = [];
  const { service } = makeService({
    getTenantCollections: async () => [
      { name: "Documents", weaviate_collection_name: "Documents" },
    ],
    getTenantConfigs: async () => [{ uuid: "cfg-1", is_default: true }],
    getTenantConfig: async () => ({
      backend: {
        ...defaultBackendConfig("cfg-1"),
        settings: { ...defaultSettings(), API_KEYS: { arcanode_api_key: "test-key" } },
      },
      frontend: defaultFrontendConfig(),
    }),
    listPendingWrites: async (tenant, user) => {
      reads.push({ tenant, user });
      return pending;
    },
    listDecidedWrites: async (tenant, user, limit) => {
      decidedReads.push({ tenant, user, limit });
      return decided;
    },
  });
  const stub = stubModel();
  restore = stub.restore;
  const rec = frameRecorder();
  await runChatTurn({
    ws: WS,
    send: rec.send,
    data: {
      user_id: "u1",
      conversation_id: "c",
      query_id: "q",
      query: "should I cancel the pending lead creation?",
      collection_names: ["Documents"],
      tree_index: 0,
      locale: "en",
    },
    weaviateService: service,
    quotaStore: makeQuotaStore(1),
    accountStatus: noAccount,
    presetLookup: noPresets,
  });
  const answerBody = stub.bodies.find((body) => body.includes('"stream":true')) ?? "";
  return { answerBody, reads, decidedReads };
}

describe("pending-write context in the answer prompt", () => {
  it("grounds the answer in the caller's proposals, scoped to their tenant", async () => {
    const { answerBody, reads } = await turn([proposal]);
    expect(reads).toEqual([{ tenant: "tenant-1", user: "u1" }]);
    expect(answerBody).toContain("### PENDING ERP WRITES");
    expect(answerBody).toContain("Create lead Acme");
    expect(answerBody).toContain(getMessages("en").chat.erpPendingContext);
  });

  it("says nothing about pending writes when none await a decision", async () => {
    const { answerBody } = await turn([]);
    expect(answerBody).not.toContain("### PENDING ERP WRITES");
  });
});

describe("decided-write context in the answer prompt", () => {
  const executed: PendingWriteRecord = {
    ...proposal,
    id: "d1",
    summary: "Create lead Acme",
    status: "executed",
    result: JSON.stringify({ ids: [64] }),
    decided_at: "2026-11-15T01:00:00.000Z",
  };

  it("grounds the answer in the caller's decided outcomes, scoped to their tenant", async () => {
    const { answerBody, decidedReads } = await turn([], [executed]);
    expect(decidedReads).toEqual([{ tenant: "tenant-1", user: "u1", limit: 5 }]);
    expect(answerBody).toContain("### DECIDED ERP WRITES");
    expect(answerBody).toContain("Create lead Acme (crm.lead, create): executed");
    expect(answerBody).toContain(getMessages("en").chat.erpDecidedContext);
  });

  it("says nothing about decided writes when the caller has decided none", async () => {
    const { answerBody } = await turn([]);
    expect(answerBody).not.toContain("### DECIDED ERP WRITES");
  });
});

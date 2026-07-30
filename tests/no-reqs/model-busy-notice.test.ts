/**
 * model-busy-notice.test.ts — what the reader is told when the model is busy.
 *
 * The local model is a shared GPU: while a render or another job owns the
 * card, the model cannot be reached, and the request is held until the call's
 * own deadline passes. The turn then has to say so in words the reader can
 * act on — "the AI is busy, ask again" — instead of handing them a transport's
 * words ("the operation timed out") or, worse, showing records with no
 * explanation of what they are.
 *
 * Two properties:
 *
 *  - a failure of the model is reported as the busy model, in the reader's
 *    language, wherever the reader meets it;
 *  - the records a turn gathered are still shown: the reader is told the
 *    answer is incomplete, not left with nothing.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { ErpSettings } from "@enviria/contracts";
import { runChatTurn } from "../../src/application/chat/chat-turn";
import { builtinToolDispatch } from "../../src/application/chat/pipeline/tool-stage";
import { createSilkodeTool } from "../../src/application/chat/pipeline/tools/silkode";
import type { ToolContext } from "../../src/application/chat/pipeline/tools/tool-contract";
import { ModelCallError } from "../../src/application/llm/call-model";
import type { ErpAccess } from "../../src/application/erp/erp-access";
import type { CallerScope } from "../../src/application/tenancy/caller-scope";
import { defaultBackendConfig, defaultFrontendConfig } from "../../src/domain/config/defaults";
import type { ErpReadQuery, ErpReader } from "../../src/domain/erp/erp-reader";
import { getMessages } from "../../src/domain/locales";
import {
  chunkText,
  frameRecorder,
  makeQuotaStore,
  makeService,
  muteLogs,
  noPresets,
} from "./support/chat-turn-harness";

/** The answer the reader sees: the streamed text frames, joined. */
function answerTextOf(frames: Record<string, unknown>[]): string {
  return frames
    .filter((f) => f.type === "text" && typeof f.stream_id === "string" && f.stream_end !== true)
    .map((f) => chunkText(f))
    .join("");
}

/** The mark of the fan-out writer's prompt. */
const PROSE_MARKER = "You are reading what a search gathered";

const caller: CallerScope = {
  authenticated: true,
  guest: false,
  userId: "sales-user",
  tenantId: "tenant-1",
  role: "MEMBER",
  status: "APPROVED",
  isOwner: false,
  actingForOther: false,
};

/** The Silkode connection the fan-out reads from. */
const erpSettings: ErpSettings = {
  defaultConnectionId: "demo",
  connections: [
    {
      id: "demo",
      name: "Demo",
      provider: "odoo",
      enabled: true,
      endpoint: "http://odoo:8069",
      database: "tenant_demo",
      host: "demo.silkode.it",
      companyIds: [1],
      limit: 10,
      models: ["sale.order"],
      credentials: [
        { id: "sales", name: "Sales", apiKey: "private-erp-test-key", userIds: [caller.userId] },
      ],
    },
  ],
};

let unmute: () => void = () => {};
let restore: () => void = () => {};
beforeEach(() => {
  unmute = muteLogs();
});
afterEach(() => {
  restore();
  unmute();
});

describe("the busy model, told to the reader", () => {
  it("is what a Silkode author that could not reach the model reports", async () => {
    const messages = getMessages("en");
    const reader: ErpReader = {
      describe: async () => ({ id: { label: "ID", type: "integer" } }),
      read: async () => ({ records: [] }),
      identity: async () => ({ userId: 1, companyIds: [1] }),
    };
    const erp: ErpAccess = {
      connections: [
        {
          id: "conn-1",
          name: "Demo",
          models: ["res.partner"],
          limit: 50,
          reader,
        },
      ],
      defaultConnectionId: "conn-1",
    };
    // The model could not be reached: the call ended in a timeout.
    const author = async (): Promise<unknown> => {
      throw new ModelCallError("The operation timed out.", {
        failure: "transport",
        aborted: true,
      });
    };
    const ctx = {
      erp,
      searchQuery: "list the partners",
      baseEndpoint: {
        url: "http://router.local/v1/chat/completions",
        apiKey: "key",
        model: "local-model",
        provider: "local",
      },
      emit: () => {},
      queryId: "q1",
      userId: "u1",
      conversationId: "c1",
      messages,
    } as unknown as ToolContext;

    // The reader is told the model is busy, not that the operation timed out.
    await expect(createSilkodeTool(author)(ctx)).rejects.toThrow(messages.chat.modelBusy);
    await expect(createSilkodeTool(author)(ctx)).rejects.not.toThrow("timed out");
  });

  it("sits above the renderings of a fan-out whose lead-in could not be written", async () => {
    const messages = getMessages("en");
    const erpRecords = [{ id: 42, name: "Preventivo P_2025_033" }];
    const reader: ErpReader = {
      describe: async () => ({
        id: { label: "ID", type: "integer" },
        name: { label: "Name", type: "char" },
      }),
      identity: async () => ({ userId: 5, companyIds: [1] }),
      read: async () => ({ records: erpRecords }),
    };
    const docHit = {
      _uuid: "doc-preventivo-1",
      title: "Preventivo P_2025_033 — Caffè delle Mura",
      content: "Quotation for the coffee supply.",
    };
    const config = {
      backend: defaultBackendConfig("cfg", {
        settings: { ...defaultBackendConfig("cfg").settings, ERP: erpSettings },
      }),
      frontend: defaultFrontendConfig(),
    };
    const { service } = makeService({
      getTenantCollections: async () => [
        { name: "Preventivi", weaviate_collection_name: "Preventivi" },
      ],
      searchCollection: async () => ({ items: [docHit] }),
      getTenantConfigs: async () => [{ uuid: "cfg", name: "Default", is_default: true }],
      getTenantConfig: async () => config,
    });

    // The model answers the router, and fails the way a parked request does
    // when the GPU is busy: the writer never answers.
    const original = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const body = typeof init?.body === "string" ? init.body : "";
      if (body.includes(PROSE_MARKER)) {
        throw new Error("the socket is closed");
      }
      if (body.includes('"stream":true')) {
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode(
                  `data: ${JSON.stringify({ choices: [{ delta: { content: "done" } }] })}\n\n`,
                ),
              );
              controller.close();
            },
          }),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }
      return Response.json({ choices: [{ message: { content: "{}" } }] });
    }) as typeof fetch;
    restore = () => {
      globalThis.fetch = original;
    };

    const rec = frameRecorder();
    const result = await runChatTurn({
      ws: {},
      send: rec.send,
      data: {
        user_id: caller.userId,
        conversation_id: "erp-conv",
        query_id: "erp-query",
        query: "list all the quotations",
        collection_names: ["Preventivi"],
        locale: "en",
      },
      caller,
      weaviateService: service,
      quotaStore: makeQuotaStore(0),
      accountStatus: async (id) => ({ id, status: "APPROVED" }),
      presetLookup: noPresets,
      erpReaderFactory: () => reader,
      toolDispatch: {
        ...builtinToolDispatch,
        silkode: createSilkodeTool(async (prompt) =>
          prompt.includes("Catalog:")
            ? { connectionId: "demo", model: "sale.order" }
            : ({
                model: "sale.order",
                method: "search_read",
                domain: [],
                fields: ["id", "name"],
              } satisfies ErpReadQuery),
        ),
      },
    });

    expect(result.completed).toBe(true);
    const answer = answerTextOf(rec.frames);
    // The reader is told, in plain words, that the answer is incomplete.
    expect(answer.startsWith(messages.chat.modelBusy)).toBe(true);
    // And the records are still there: the reader is not left with nothing.
    expect(answer).toContain("```display_payload");
    expect(answer).toContain("Preventivo P_2025_033");
    // The transport's own words stay out of the reader's answer.
    expect(answer).not.toContain("timed out");
  });
});

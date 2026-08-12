import { describe, expect, it } from "bun:test";
import type { ErpAccess } from "../../../erp/erp-access";
import type { ErpReader } from "../../../../domain/erp/erp-reader";
import { SafeErpError } from "../../../../domain/erp/erp-error";
import type { ModelEndpoint } from "../../../../domain/inference/model-registry";
import type { JsonCallOptions, JsonCallResult } from "../../../llm/call-model";
import type { ToolContext } from "./tool-contract";
import { createSilkodeAuthor, createSilkodeTool, type SilkodeModelCall } from "./silkode";

const endpoint: ModelEndpoint = {
  url: "http://router.local/v1/chat/completions",
  apiKey: "key",
  model: "qwen-local",
  provider: "local",
};

const jsonResult = (content: string): JsonCallResult => ({
  kind: "json",
  status: 200,
  json: { choices: [{ message: { role: "assistant", content } }] },
  duration_ms: 0,
  call_id: "test",
});

const messagesOf = (options: JsonCallOptions) =>
  options.body.messages as { role: string; content: string }[];

const selectionReply = '{"connectionId":"conn-1","model":"res.partner","action":"read"}';
const readReply =
  '{"model":"res.partner","method":"search_read","domain":[],"fields":["id","name"]}';

/**
 * The fake model answers the prompt it is given: the selection hop asks for a
 * connection and a model, the read hop for a query. A question that pins one
 * kind of record skips the selection hop, so the reply follows the prompt
 * rather than the order of the calls.
 */
const modelAnswering = (): SilkodeModelCall => async (options) => {
  const prompt = messagesOf(options)
    .map((message) => message.content)
    .join("\n");
  return jsonResult(
    prompt.includes("Choose one connection and model") ? selectionReply : readReply,
  );
};

describe("createSilkodeAuthor", () => {
  it("sends the prompt in a user turn alongside a system turn", async () => {
    // A system-only array is rejected by local chat templates ("No user query
    // found"), which fails the hop with an HTTP 500 before any ERP read runs.
    const calls: JsonCallOptions[] = [];
    const call: SilkodeModelCall = async (options) => {
      calls.push(options);
      return jsonResult('{"connectionId":"conn-1","model":"res.partner","action":"read"}');
    };
    const author = createSilkodeAuthor(endpoint, call);
    const parsed = await author("PROMPT BODY");

    expect(parsed).toEqual({ connectionId: "conn-1", model: "res.partner", action: "read" });
    expect(calls).toHaveLength(1);
    const messages = messagesOf(calls[0]!);
    expect(messages.map((m) => m.role)).toEqual(["system", "user"]);
    expect(messages[1]!.content).toBe("PROMPT BODY");
    expect(calls[0]!.kind).toBe("query_shape");
    expect(calls[0]!.body.model).toBe("qwen-local");
    expect(calls[0]!.body.temperature).toBe(0);
  });
});

describe("createSilkodeTool default author", () => {
  it("reads through a user-turn model call and returns the records", async () => {
    const calls: JsonCallOptions[] = [];
    const call: SilkodeModelCall = async (options) => {
      calls.push(options);
      const content =
        calls.length === 1
          ? '{"connectionId":"conn-1","model":"res.partner","action":"read"}'
          : '{"model":"res.partner","method":"search_read","domain":[],"fields":["id","name"],"limit":5}';
      return jsonResult(content);
    };
    const reader: ErpReader = {
      describe: async () => ({
        id: { label: "ID", type: "integer" },
        name: { label: "Name", type: "char" },
      }),
      read: async () => ({ records: [{ id: 1, name: "Acme" }] }),
      identity: async () => ({ userId: 1, companyIds: [1] }),
    };
    const erp: ErpAccess = {
      connections: [{ id: "conn-1", name: "Demo", models: ["res.partner"], limit: 50, reader }],
      defaultConnectionId: "conn-1",
    };
    const frames: unknown[] = [];
    const ctx = {
      erp,
      searchQuery: "anything due today?",
      baseEndpoint: endpoint,
      emit: (frame: unknown) => frames.push(frame),
      queryId: "q1",
      userId: "u1",
      conversationId: "c1",
      messages: {
        chat: {
          statusReadingErp: "reading",
          statusWritingResponse: "writing",
          reasoningErpRead: "Read {records} rows of {model} from {connection}",
        },
      },
    } as unknown as ToolContext;

    const outcome = await createSilkodeTool(undefined, call)(ctx);

    expect(calls).toHaveLength(2);
    for (const options of calls) {
      const roles = messagesOf(options).map((m) => m.role);
      expect(roles).toContain("user");
    }
    expect(outcome.envRecords).toHaveLength(1);
    expect(outcome.envRecords[0]!.content).toBe(JSON.stringify({ id: 1, name: "Acme" }));
    expect(outcome.toolMessage).toBe("Read 1 rows of res.partner from Demo");
  });
});

describe("createSilkodeTool cap transparency", () => {
  const rows = Array.from({ length: 60 }, (_, index) => ({ id: index + 1, name: `Row ${index}` }));
  const harness = (read: ErpReader["read"]) => {
    const call = modelAnswering();
    const erp: ErpAccess = {
      connections: [
        {
          id: "conn-1",
          name: "Demo",
          models: ["res.partner"],
          limit: 100,
          reader: {
            describe: async () => ({
              id: { label: "ID", type: "integer" },
              name: { label: "Name", type: "char" },
            }),
            read,
            identity: async () => ({ userId: 1, companyIds: [1] }),
          },
        },
      ],
      defaultConnectionId: "conn-1",
    };
    const ctx = {
      erp,
      searchQuery: "list the partners",
      baseEndpoint: endpoint,
      emit: () => {},
      queryId: "q1",
      userId: "u1",
      conversationId: "c1",
      messages: {
        chat: {
          statusReadingErp: "reading",
          statusWritingResponse: "writing",
          reasoningErpRead: "Read {records} rows of {model} from {connection}",
          reasoningErpReadShown: "Showing {shown} of {records} rows of {model} from {connection}",
        },
      },
    } as unknown as ToolContext;
    return createSilkodeTool(undefined, call)(ctx);
  };
  const fenceObjects = (answer: string | undefined) => {
    const fence = /```display_payload\n([\s\S]*?)```/.exec(answer ?? "");
    if (!fence?.[1]) throw new Error("expected a table fence");
    return (JSON.parse(fence[1]) as { objects: unknown[] }).objects;
  };

  it("says how many rows are shown when the table slices a longer read", async () => {
    const outcome = await harness(async () => ({ records: rows }));
    expect(outcome.toolMessage).toBe("Showing 50 of 60 rows of res.partner from Demo");
    expect(fenceObjects(outcome.deterministicAnswer)).toHaveLength(50);
    expect(outcome.envRecords).toHaveLength(60);
  });

  it("keeps the lower-bound marker when the read itself hit the connection cap", async () => {
    const outcome = await harness(async () => ({
      records: rows,
      count: 100,
      countIsLowerBound: true,
    }));
    expect(outcome.toolMessage).toBe("Showing 50 of ≥100 rows of res.partner from Demo");
    expect(fenceObjects(outcome.deterministicAnswer)).toHaveLength(50);
  });
});

describe("createSilkodeTool transient read retry", () => {
  const harness = (read: ErpReader["read"]) => {
    const call = modelAnswering();
    const erp: ErpAccess = {
      connections: [
        {
          id: "conn-1",
          name: "Demo",
          models: ["res.partner"],
          limit: 50,
          reader: {
            describe: async () => ({
              id: { label: "ID", type: "integer" },
              name: { label: "Name", type: "char" },
            }),
            read,
            identity: async () => ({ userId: 1, companyIds: [1] }),
          },
        },
      ],
      defaultConnectionId: "conn-1",
    };
    const ctx = {
      erp,
      searchQuery: "list the partners",
      baseEndpoint: endpoint,
      emit: () => {},
      queryId: "q1",
      userId: "u1",
      conversationId: "c1",
      messages: {
        chat: {
          statusReadingErp: "reading",
          statusWritingResponse: "writing",
          reasoningErpRead: "Read {records} rows of {model} from {connection}",
          erpErrors: {
            request_failed: "ERP unreachable",
            request_timed_out: "ERP timed out",
            access_denied: "Access denied",
          },
        },
      },
    } as unknown as ToolContext;
    return createSilkodeTool(undefined, call)(ctx);
  };

  for (const code of ["request_failed", "request_timed_out"] as const) {
    it(`retries a ${code} read once and returns the second answer`, async () => {
      let reads = 0;
      const outcome = await harness(async () => {
        if (++reads === 1) throw new SafeErpError(code, "transient");
        return { records: [{ id: 1, name: "Acme" }] };
      });
      expect(reads).toBe(2);
      expect(outcome.envRecords).toHaveLength(1);
    });
  }

  it("gives up after one retry and surfaces the localized failure", async () => {
    let reads = 0;
    await expect(
      harness(async () => {
        reads++;
        throw new SafeErpError("request_failed", "down");
      }),
    ).rejects.toThrow("ERP unreachable");
    expect(reads).toBe(2);
  });

  it("does not retry a denial that is not transient", async () => {
    let reads = 0;
    await expect(
      harness(async () => {
        reads++;
        throw new SafeErpError("access_denied", "no");
      }),
    ).rejects.toThrow("Access denied");
    expect(reads).toBe(1);
  });
});

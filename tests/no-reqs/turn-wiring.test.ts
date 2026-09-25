/**
 * The turn shape is a module now, and this is the test that says so.
 *
 * Two readers used to carry their own copy of the same mapping — one in the
 * conversation repository, one in the service — and two copies are free to
 * drift. `conversation-repository.test.ts` pins what the repository answers, so
 * it would stay green if the repository quietly grew a copy of the parse again.
 * Here the module is spied on: the stored transcript has to reach it, because
 * the parse is what decides what a reader gets back.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { ConversationRepository } from "../../src/infrastructure/weaviate/conversation-repository";
import * as turn from "../../src/infrastructure/weaviate/turn";
import { MemoryCollection } from "./support/memory-collection";

let store: MemoryCollection;
let parseSpy: ReturnType<typeof spyOn> | null = null;

beforeEach(() => {
  store = new MemoryCollection();
});

afterEach(() => {
  parseSpy?.mockRestore();
  parseSpy = null;
});

describe("the conversation repository and the turn module", () => {
  it("hands the stored transcript to the module that reads it", async () => {
    const repository = new ConversationRepository(store.port());
    await repository.saveTree("conv-1", "user-1", "tenant-1", "Pricing", [
      { role: "user", content: "hi" },
    ]);
    parseSpy = spyOn(turn, "parseTurns");

    const turns = await repository.loadTree("user-1", "conv-1");

    expect(parseSpy).toHaveBeenCalledTimes(1);
    // The module is handed the row as it was stored: the JSON of the transcript.
    expect(parseSpy?.mock.calls[0]?.[0]).toBe(JSON.stringify([{ role: "user", content: "hi" }]));
    // And the repository answers with what the module made of it.
    expect(turns).toHaveLength(1);
    expect(turns[0]?.content).toBe("hi");
  });

  it("does not read a transcript it never stored", async () => {
    const repository = new ConversationRepository(store.port());
    parseSpy = spyOn(turn, "parseTurns");

    await repository.loadTree("user-1", "conv-nothing");

    expect(parseSpy).not.toHaveBeenCalled();
  });
});

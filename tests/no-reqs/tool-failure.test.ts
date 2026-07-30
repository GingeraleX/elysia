import { describe, expect, it } from "bun:test";
import {
  distinctFailures,
  erpReadFailureAnswer,
  failureNotice,
  failureSection,
} from "../../src/application/chat/pipeline/tool-failure";
import { getMessages } from "../../src/domain/locales";
import type { ToolFailure } from "@enviria/contracts";

const messages = getMessages("en");

const failed = (tool: string, error: string): ToolFailure => ({ tool, error, recovered: false });

describe("distinctFailures", () => {
  it("collapses a retried failure into one entry", () => {
    const twice = [failed("silkode", "boom"), failed("silkode", "boom")];
    expect(distinctFailures(twice)).toEqual([failed("silkode", "boom")]);
  });

  it("keeps failures that differ by tool or by error", () => {
    const distinct = [
      failed("silkode", "boom"),
      failed("query", "boom"),
      failed("silkode", "other"),
    ];
    expect(distinctFailures(distinct)).toEqual(distinct);
  });

  it("keeps the first occurrence and its order", () => {
    const ordered = [failed("query", "a"), failed("silkode", "b"), failed("query", "a")];
    expect(distinctFailures(ordered)).toEqual([failed("query", "a"), failed("silkode", "b")]);
  });

  it("is empty for a turn where nothing failed", () => {
    expect(distinctFailures([])).toEqual([]);
  });
});

describe("failureNotice", () => {
  it("says a retried failure once, not once per attempt", () => {
    const notice = failureNotice([failed("silkode", "boom"), failed("silkode", "boom")], messages);
    expect(notice).toBe("Silkode ERP / CRM failed: boom");
  });

  it("is empty when nothing failed", () => {
    expect(failureNotice([], messages)).toBe("");
  });
});

describe("failureSection", () => {
  it("lists a retried failure once for the model", () => {
    const section = failureSection(
      [failed("silkode", "boom"), failed("silkode", "boom")],
      messages,
    );
    expect(section.match(/Silkode ERP \/ CRM failed: boom/g)).toHaveLength(1);
  });

  it("is empty when nothing failed", () => {
    expect(failureSection([], messages)).toBe("");
  });
});

describe("erpReadFailureAnswer", () => {
  it("answers deterministically when every ERP read failed and nothing was retrieved", () => {
    expect(erpReadFailureAnswer(undefined, 0, [failed("silkode", "boom")], messages)).toBe(
      messages.chat.erpReadFailed,
    );
  });

  it("speaks the reader's language", () => {
    const itMessages = getMessages("it");
    expect(erpReadFailureAnswer(undefined, 0, [failed("silkode", "boom")], itMessages)).toBe(
      itMessages.chat.erpReadFailed,
    );
  });

  it("keeps a tool's own deterministic answer", () => {
    expect(erpReadFailureAnswer("own answer", 0, [failed("silkode", "boom")], messages)).toBe(
      "own answer",
    );
  });

  it("lets the answer model speak when records were retrieved", () => {
    expect(
      erpReadFailureAnswer(undefined, 3, [failed("silkode", "boom")], messages),
    ).toBeUndefined();
  });

  it("lets the answer model speak when the walk recovered from the failure", () => {
    const recovered: ToolFailure = { tool: "silkode", error: "boom", recovered: true };
    expect(erpReadFailureAnswer(undefined, 0, [recovered], messages)).toBeUndefined();
  });

  it("lets the answer model speak when a different tool failed", () => {
    expect(erpReadFailureAnswer(undefined, 0, [failed("query", "boom")], messages)).toBeUndefined();
  });

  it("says nothing extra for a turn where nothing failed", () => {
    expect(erpReadFailureAnswer(undefined, 0, [], messages)).toBeUndefined();
  });

  it("says the plain busy notice when the model could not be reached", () => {
    expect(
      erpReadFailureAnswer(undefined, 0, [failed("silkode", messages.chat.modelBusy)], messages),
    ).toBe(messages.chat.modelBusy);
  });
});

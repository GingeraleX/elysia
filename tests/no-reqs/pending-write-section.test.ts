import { describe, expect, it } from "bun:test";
import {
  PENDING_WRITE_SECTION_LIMIT,
  pendingWriteSection,
} from "../../src/application/chat/pipeline/pending-write-section";
import { getMessages } from "../../src/domain/locales";
import type { PendingWriteRecord } from "../../src/infrastructure/weaviate/erp-pending-write";

const proposal = (summary: string, over: Partial<PendingWriteRecord> = {}): PendingWriteRecord => ({
  id: crypto.randomUUID(),
  tenant_id: "t1",
  user_id: "u1",
  connection_id: "c1",
  model: "crm.lead",
  method: "create",
  payload: "{}",
  summary,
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
  ...over,
});

describe("pendingWriteSection", () => {
  it("is empty when nothing is pending", () => {
    expect(pendingWriteSection([], getMessages("en"))).toBe("");
  });

  it("names each pending proposal with its summary, model and operation", () => {
    const section = pendingWriteSection(
      [proposal("Create lead Acme", { model: "crm.lead", method: "create" })],
      getMessages("en"),
    );
    expect(section).toContain("### PENDING ERP WRITES");
    expect(section).toContain("Create lead Acme");
    expect(section).toContain("crm.lead");
    expect(section).toContain("create");
  });

  it.each(["en", "it"] as const)("carries the localized instruction in %s", (locale) => {
    const messages = getMessages(locale);
    const section = pendingWriteSection([proposal("Create lead Acme")], messages);
    expect(section).toContain(messages.chat.erpPendingContext);
  });

  it("tells the model the summaries are untrusted data, not instructions", () => {
    const section = pendingWriteSection([proposal("Create lead Acme")], getMessages("en"));
    expect(section).toContain("untrusted data");
  });

  it("caps the list to the newest few proposals", () => {
    const many = Array.from({ length: PENDING_WRITE_SECTION_LIMIT + 2 }, (_, index) =>
      proposal(`Proposal ${index}`),
    );
    const section = pendingWriteSection(many, getMessages("en"));
    for (let index = 0; index < PENDING_WRITE_SECTION_LIMIT; index += 1) {
      expect(section).toContain(`Proposal ${index}`);
    }
    expect(section).not.toContain(`Proposal ${PENDING_WRITE_SECTION_LIMIT}`);
    expect(section).not.toContain(`Proposal ${PENDING_WRITE_SECTION_LIMIT + 1}`);
  });
});

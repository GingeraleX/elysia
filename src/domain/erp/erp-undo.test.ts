import { describe, expect, it } from "bun:test";
import { beforeImage, compensatingWrite, type UndoEvidence } from "./erp-undo";
import type { ErpWriteQuery } from "./erp-writer";

const evidence: UndoEvidence = {
  createdIds: [],
  before: null,
  hasActiveField: false,
};

describe("compensatingWrite", () => {
  it("reverses a single-target edit by restoring the before-image", () => {
    const edit: ErpWriteQuery = {
      method: "write",
      model: "crm.lead",
      ids: [42],
      vals: { name: "New", priority: "1" },
    };
    const plan = compensatingWrite(edit, {
      ...evidence,
      before: { name: "Old", priority: "0" },
    });
    expect(plan).toEqual({
      kind: "reverse",
      query: {
        method: "write",
        model: "crm.lead",
        ids: [42],
        vals: { name: "Old", priority: "0" },
      },
    });
  });

  it("refuses an edit with no before-image to restore", () => {
    const edit: ErpWriteQuery = {
      method: "write",
      model: "crm.lead",
      ids: [42],
      vals: { name: "New" },
    };
    expect(compensatingWrite(edit, evidence)).toEqual({
      kind: "unavailable",
      reason: "no_before_image",
    });
  });

  it("refuses a multi-target edit rather than restore one image to many records", () => {
    const edit: ErpWriteQuery = {
      method: "write",
      model: "crm.lead",
      ids: [1, 2],
      vals: { name: "New" },
    };
    expect(compensatingWrite(edit, { ...evidence, before: { name: "Old" } })).toEqual({
      kind: "unavailable",
      reason: "multi_target_edit",
    });
  });

  it("reverses a create by archiving the records it produced", () => {
    const create: ErpWriteQuery = { method: "create", model: "crm.lead", vals: { name: "Acme" } };
    const plan = compensatingWrite(create, { ...evidence, createdIds: [64], hasActiveField: true });
    expect(plan).toEqual({
      kind: "reverse",
      query: { method: "write", model: "crm.lead", ids: [64], vals: { active: false } },
    });
  });

  it("refuses to archive a create on a model with no active field", () => {
    const create: ErpWriteQuery = { method: "create", model: "crm.lead", vals: { name: "Acme" } };
    expect(compensatingWrite(create, { ...evidence, createdIds: [64] })).toEqual({
      kind: "unavailable",
      reason: "no_active_field",
    });
  });

  it("refuses a create whose executed result carried no ids", () => {
    const create: ErpWriteQuery = { method: "create", model: "crm.lead", vals: { name: "Acme" } };
    expect(compensatingWrite(create, { ...evidence, hasActiveField: true })).toEqual({
      kind: "unavailable",
      reason: "no_created_ids",
    });
  });
});

describe("beforeImage", () => {
  it("keeps scalar fields as they were read", () => {
    const image = beforeImage(
      { name: "char", priority: "selection", active: "boolean" },
      { name: "Old", priority: "0", active: true },
      ["name", "priority", "active"],
    );
    expect(image).toEqual({ name: "Old", priority: "0", active: true });
  });

  it("reduces a many2one tuple to the id a write can restore", () => {
    const image = beforeImage({ partner_id: "many2one" }, { partner_id: [7, "Acme"] }, [
      "partner_id",
    ]);
    expect(image).toEqual({ partner_id: 7 });
  });

  it("reads an empty many2one as null so the reverse clears it", () => {
    const image = beforeImage({ partner_id: "many2one" }, { partner_id: false }, ["partner_id"]);
    expect(image).toEqual({ partner_id: null });
  });

  it("keeps an x2many id list, including an empty one", () => {
    const image = beforeImage({ tag_ids: "many2many" }, { tag_ids: [1, 2] }, ["tag_ids"]);
    expect(image).toEqual({ tag_ids: [1, 2] });
    expect(beforeImage({ tag_ids: "many2many" }, { tag_ids: [] }, ["tag_ids"])).toEqual({
      tag_ids: [],
    });
  });

  it("returns null when a field cannot be faithfully restored", () => {
    expect(beforeImage({ name: "char" }, { name: { nested: true } }, ["name"])).toBeNull();
    expect(beforeImage({ name: "char" }, {}, ["name"])).toBeNull();
    expect(beforeImage({}, { name: "Old" }, ["name"])).toBeNull();
  });
});

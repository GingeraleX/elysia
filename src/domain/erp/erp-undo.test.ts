import { describe, expect, it } from "bun:test";
import { beforeImage, compensatingWrite, type UndoEvidence } from "./erp-undo";
import type { ErpWriteBatch } from "./erp-writer";

const evidence: UndoEvidence = {
  createdIds: [],
  before: {},
  hasActiveField: false,
};

describe("compensatingWrite", () => {
  it("reverses a single-target edit by restoring the before-image", () => {
    const edit: ErpWriteBatch = [
      {
        method: "write",
        model: "crm.lead",
        ids: [42],
        vals: { name: "New", priority: "1" },
      },
    ];
    const plan = compensatingWrite(edit, {
      ...evidence,
      before: { "42": { name: "Old", priority: "0" } },
    });
    expect(plan).toEqual({
      kind: "reverse",
      queries: [
        {
          method: "write",
          model: "crm.lead",
          ids: [42],
          vals: { name: "Old", priority: "0" },
        },
      ],
    });
  });

  it("reverses a bulk edit record by record, each with its own before-image", () => {
    const edit: ErpWriteBatch = [
      { method: "write", model: "crm.lead", ids: [1, 2], vals: { stage_id: "3" } },
    ];
    const plan = compensatingWrite(edit, {
      ...evidence,
      before: { "1": { stage_id: "1" }, "2": { stage_id: "2" } },
    });
    expect(plan).toEqual({
      kind: "reverse",
      queries: [
        { method: "write", model: "crm.lead", ids: [1], vals: { stage_id: "1" } },
        { method: "write", model: "crm.lead", ids: [2], vals: { stage_id: "2" } },
      ],
    });
  });

  it("restores in one write the records that shared a before-image", () => {
    const edit: ErpWriteBatch = [
      { method: "write", model: "crm.lead", ids: [1, 2, 3], vals: { stage_id: "3" } },
    ];
    const plan = compensatingWrite(edit, {
      ...evidence,
      before: { "1": { stage_id: "1" }, "2": { stage_id: "1" }, "3": { stage_id: "2" } },
    });
    expect(plan).toEqual({
      kind: "reverse",
      queries: [
        { method: "write", model: "crm.lead", ids: [1, 2], vals: { stage_id: "1" } },
        { method: "write", model: "crm.lead", ids: [3], vals: { stage_id: "2" } },
      ],
    });
  });

  it("refuses an edit with no before-image to restore", () => {
    const edit: ErpWriteBatch = [
      { method: "write", model: "crm.lead", ids: [42], vals: { name: "New" } },
    ];
    expect(compensatingWrite(edit, evidence)).toEqual({
      kind: "unavailable",
      reason: "no_before_image",
    });
  });

  it("refuses a bulk edit when one record's before-image is missing", () => {
    const edit: ErpWriteBatch = [
      { method: "write", model: "crm.lead", ids: [1, 2], vals: { name: "New" } },
    ];
    expect(compensatingWrite(edit, { ...evidence, before: { "1": { name: "Old" } } })).toEqual({
      kind: "unavailable",
      reason: "no_before_image",
    });
  });

  it("reverses a create by archiving every record it produced", () => {
    const create: ErpWriteBatch = [
      { method: "create", model: "crm.lead", records: [{ name: "Acme" }, { name: "Beta" }] },
    ];
    const plan = compensatingWrite(create, {
      ...evidence,
      createdIds: [64, 65],
      hasActiveField: true,
    });
    expect(plan).toEqual({
      kind: "reverse",
      queries: [
        { method: "write", model: "crm.lead", ids: [64, 65], vals: { active: false } },
      ],
    });
  });

  it("refuses to archive a create on a model with no active field", () => {
    const create: ErpWriteBatch = [
      { method: "create", model: "crm.lead", records: [{ name: "Acme" }] },
    ];
    expect(compensatingWrite(create, { ...evidence, createdIds: [64] })).toEqual({
      kind: "unavailable",
      reason: "no_active_field",
    });
  });

  it("refuses a create whose executed result carried no ids", () => {
    const create: ErpWriteBatch = [
      { method: "create", model: "crm.lead", records: [{ name: "Acme" }] },
    ];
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

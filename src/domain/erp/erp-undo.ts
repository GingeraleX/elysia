import type { ErpWriteQuery, ErpWriteValue } from "./erp-writer";

/**
 * What an executed write left behind that a reverse can rely on:
 * the ids a create produced, the field values an edit overwrote, and whether
 * the model exposes an `active` field to archive through.
 */
export interface UndoEvidence {
  createdIds: number[];
  before: Record<string, ErpWriteValue> | null;
  hasActiveField: boolean;
}

/**
 * A reverse is itself an ordinary write, staged and approved like any other.
 * When the evidence cannot support a faithful reverse, the reason is named so
 * the caller can tell the user why an undo is not offered.
 */
export type Compensation =
  | { kind: "reverse"; query: ErpWriteQuery }
  | {
      kind: "unavailable";
      reason: "no_before_image" | "multi_target_edit" | "no_active_field" | "no_created_ids";
    };

/**
 * The compensating write for an executed proposal. An edit is reversed by
 * restoring the before-image to the single record it changed; a create is
 * reversed by archiving the records it produced. Neither deletes: both stay
 * inside the create/edit boundary the adapter already enforces.
 */
export function compensatingWrite(original: ErpWriteQuery, evidence: UndoEvidence): Compensation {
  if (original.method === "write") {
    if (original.ids.length !== 1) return { kind: "unavailable", reason: "multi_target_edit" };
    const before = evidence.before;
    if (!before || Object.keys(before).length === 0)
      return { kind: "unavailable", reason: "no_before_image" };
    return {
      kind: "reverse",
      query: { method: "write", model: original.model, ids: original.ids, vals: before },
    };
  }
  if (evidence.createdIds.length === 0) return { kind: "unavailable", reason: "no_created_ids" };
  if (!evidence.hasActiveField) return { kind: "unavailable", reason: "no_active_field" };
  return {
    kind: "reverse",
    query: {
      method: "write",
      model: original.model,
      ids: evidence.createdIds,
      vals: { active: false },
    },
  };
}

/** One read value reduced to what a write can set back, or undefined if it cannot. */
function restoreValue(type: string, value: unknown): ErpWriteValue | undefined {
  if (type === "many2one") {
    if (value === false || value === null) return null;
    if (Array.isArray(value) && typeof value[0] === "number") return value[0];
    return undefined;
  }
  if (type === "one2many" || type === "many2many") {
    if (Array.isArray(value) && value.every((id) => typeof id === "number"))
      return value as number[];
    return undefined;
  }
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  )
    return value;
  return undefined;
}

/**
 * The before-image of an edit: the fields it will overwrite, read back and
 * reduced to restorable write values. Null when any field cannot be faithfully
 * restored, so the caller never stages a reverse that would corrupt the record.
 */
export function beforeImage(
  types: Record<string, string>,
  record: Record<string, unknown>,
  fields: string[],
): Record<string, ErpWriteValue> | null {
  const before: Record<string, ErpWriteValue> = {};
  for (const field of fields) {
    const type = types[field];
    if (type === undefined) return null;
    const value = restoreValue(type, record[field]);
    if (value === undefined) return null;
    before[field] = value;
  }
  return before;
}

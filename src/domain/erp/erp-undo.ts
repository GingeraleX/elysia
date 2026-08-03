import type { ErpWriteBatch, ErpWriteValue } from "./erp-writer";

/**
 * What an executed write left behind that a reverse can rely on:
 * the ids a create produced, the values each edited record held, and whether
 * the model exposes an `active` field to archive through.
 */
export interface UndoEvidence {
  createdIds: number[];
  /** The values each edited record held before the write, keyed by record id. */
  before: Record<string, Record<string, ErpWriteValue>>;
  hasActiveField: boolean;
}

/**
 * A reverse is itself an ordinary write, staged and approved like any other.
 * When the evidence cannot support a faithful reverse, the reason is named so
 * the caller can tell the user why an undo is not offered.
 */
export type Compensation =
  | { kind: "reverse"; queries: ErpWriteBatch }
  | {
      kind: "unavailable";
      reason: "no_before_image" | "no_active_field" | "no_created_ids";
    };

/** The key two before-images share when they are the same image. */
function imageKey(image: Record<string, ErpWriteValue>): string {
  return JSON.stringify(Object.entries(image).sort(([left], [right]) => (left < right ? -1 : 1)));
}

/**
 * The compensating writes for an executed proposal.
 *
 * A create is reversed by archiving every record it produced. An edit is
 * reversed by restoring each record's own before-image — the records that
 * shared one image are restored together, in a single write, and the records
 * that held different ones are restored one write each. A record whose image
 * is missing makes the whole reverse unavailable: a half-restored edit is
 * worse than an edit that cannot be undone.
 */
export function compensatingWrite(
  original: ErpWriteBatch,
  evidence: UndoEvidence,
): Compensation {
  const first = original[0];
  if (!first) return { kind: "unavailable", reason: "no_before_image" };
  if (first.method === "create") {
    if (evidence.createdIds.length === 0) return { kind: "unavailable", reason: "no_created_ids" };
    if (!evidence.hasActiveField) return { kind: "unavailable", reason: "no_active_field" };
    return {
      kind: "reverse",
      queries: [
        {
          method: "write",
          model: first.model,
          ids: [...evidence.createdIds],
          vals: { active: false },
        },
      ],
    };
  }
  const groups = new Map<string, { ids: number[]; vals: Record<string, ErpWriteValue> }>();
  for (const query of original) {
    if (query.method !== "write") continue;
    for (const id of query.ids) {
      const image = evidence.before[String(id)];
      if (!image || Object.keys(image).length === 0)
        return { kind: "unavailable", reason: "no_before_image" };
      const key = imageKey(image);
      const group = groups.get(key);
      if (group) group.ids.push(id);
      else groups.set(key, { ids: [id], vals: image });
    }
  }
  if (groups.size === 0) return { kind: "unavailable", reason: "no_before_image" };
  return {
    kind: "reverse",
    queries: [...groups.values()].map((group) => ({
      method: "write",
      model: first.model,
      ids: group.ids,
      vals: group.vals,
    })),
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

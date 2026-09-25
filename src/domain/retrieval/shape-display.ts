/**
 * The shape display — what a search looks like when it is shown.
 *
 * The sibling of the filter display (`filter-display.ts`): a filter is shown as
 * it was asked for, and so is a shape. A reader of a saved conversation asks how
 * the question was asked of the database — which collections, which mode, which
 * order — and this is what the trace carries so the panel can answer it.
 *
 * Two facts are kept apart. The mode the search *ran as* is what happened, and
 * the mode it was *asked for* is written down only when the two differ: a
 * question that could not be embedded cannot be asked in a hybrid search, so the
 * search runs in words, and a reader who was told only the mode that ran would
 * not know that the system's own choice was not the model's.
 *
 * Nothing is invented here. A shape with no order has no order field, and a
 * search that ran the model's own shape has no fallback reason.
 */

import type {
  AppliedCollectionShape,
  AppliedShape,
  SearchType,
  ShapeFallback,
} from "@enviria/contracts";
import type { QueryShape } from "./query-shape";

/** How the search ran. */
export interface ShapeRun {
  /** The mode the search ran as. */
  readonly mode: SearchType;
  /** Why the model's own shape was not used. Absent when it was. */
  readonly fallback?: ShapeFallback;
  /**
   * The shape each collection was searched in.
   *
   * Absent when the turn did not say: a search over plain collections says
   * nothing about shapes.
   */
  readonly collectionShapes?: readonly AppliedCollectionShape[];
}

/**
 * The shape as the trace carries it.
 *
 * The view is of the shape the turn ran: the collections it named, the order it
 * asked for, the limit it asked for, and the mode the search ran in.
 */
export function appliedShape(shape: QueryShape, run: ShapeRun): AppliedShape {
  const asked = shape.searchType;
  const shapes = run.collectionShapes;
  // The shapes are written down only when one of them is chunked: "the answer
  // came from Orders" and "the answer came from a paragraph of Orders" are
  // different claims, and a search over whole records is the ordinary one.
  const chunked = shapes?.some((entry) => entry.shape === "chunked") ?? false;
  return {
    collections: [...shape.collections],
    search_type: run.mode,
    ...(asked !== run.mode ? { asked_type: asked } : {}),
    ...(shape.sort
      ? { sort: { property: shape.sort.propertyName, direction: shape.sort.direction } }
      : {}),
    limit: shape.limit,
    ...(run.fallback ? { fallback: run.fallback } : {}),
    ...(chunked && shapes ? { collection_shapes: shapes.map((entry) => ({ ...entry })) } : {}),
  };
}

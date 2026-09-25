/**
 * The walk's own deadline — what the tenant's `tree_timeout` bounds.
 *
 * The traversal is the part of a turn that can hang without the reader seeing
 * anything: the router decides, a tool retrieves, the router decides again. A
 * gateway that accepts a connection and never answers used to hold that walk
 * forever, because nothing in it had a deadline.
 *
 * The answer is deliberately outside this budget. A single wall-clock deadline
 * over the whole turn is a regression this app already fixed once — a lone
 * `AbortSignal.timeout(60_000)` killed long answers mid-stream at exactly 60 s —
 * and the answer stage re-arms its own timer between chunks instead. So the
 * budget is armed for the walk and disposed when the walk is over.
 *
 * The reason carries the distinction the reader needs: a walk that ran out of
 * time is a fault to be told about, while a stop is something the reader asked
 * for. Both travel through `AbortSignal.any` unchanged, so the turn can tell
 * them apart after the fact.
 */

/** Why a walk ended: its budget ran out, not the reader's patience. */
export class TreeTimeout extends Error {
  constructor() {
    super("The traversal ran out of time.");
    this.name = "TreeTimeout";
  }
}

export interface TraversalBudget {
  /** The turn's cancellation and this deadline, whichever fires first. */
  readonly signal: AbortSignal;
  /** True when the deadline ended the walk — false for a reader's stop. */
  expired(): boolean;
  /** Disarm the deadline. The answer that follows the walk runs without it. */
  dispose(): void;
}

/**
 * Arm the walk's budget.
 *
 * `timeoutMs` is the tenant's saved `tree_timeout`, in milliseconds — the unit
 * every enforcement primitive in the app already takes.
 */
export function armTraversalBudget(timeoutMs: number, turnSignal?: AbortSignal): TraversalBudget {
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(new TreeTimeout()), timeoutMs);
  return {
    signal: turnSignal ? AbortSignal.any([turnSignal, deadline.signal]) : deadline.signal,
    expired: () => deadline.signal.aborted,
    dispose: () => clearTimeout(timer),
  };
}

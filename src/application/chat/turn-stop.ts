/**
 * Why a turn was cancelled.
 *
 * A turn ends early for two different reasons, and they need different answers:
 * a deadline that ran out is a fault the reader should be told about, while a
 * stop is something the reader asked for. The abort reason travels through
 * `AbortSignal.any` unchanged, so carrying the distinction in the reason is
 * what lets the answer stage tell them apart after the fact.
 *
 * A disconnect uses it too. Nobody is left to read the frames, and what was
 * already written is kept and filed exactly as a stop keeps it.
 */
export class TurnStopped extends Error {
  constructor() {
    super("The turn was stopped.");
    this.name = "TurnStopped";
  }
}

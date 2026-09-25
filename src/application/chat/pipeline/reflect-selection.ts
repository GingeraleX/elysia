/**
 * Which earlier turns a reflection is allowed to read.
 *
 * The point of the reflection is to catch an answer that contradicts — or
 * ignores — what the conversation already established. So it has to see the
 * earlier turns, but not all of them: a conversation of a hundred turns would
 * cost a hundred turns' worth of prompt on every single answer, and the two
 * or three that matter are not the hundred.
 *
 * The policy is therefore bounded and deterministic, and it costs no embedding
 * call to decide:
 *
 *   - the last few turns, whatever they were about — the immediate context;
 *   - plus any earlier turn that touched the same documents as this one — the
 *     turns that could contradict it.
 *
 * Both rules are pure functions of the transcript, so they are stated here and
 * tested here rather than inside the stage that spends the money.
 */

import type { PriorTurn } from "../../../domain/conversation/prior-turn";

/** How many of the most recent turns are always considered. */
export const REFLECTION_RECENT_TURNS = 3;

/**
 * How many earlier turns the reflection is shown at most.
 *
 * The recent turns are never dropped — they are the context — so this bounds
 * the overlapping ones. Eight turns is roughly one page of prompt, which is
 * what the cheap model is asked to read.
 */
export const REFLECTION_MAX_PRIOR_TURNS = 8;

/** The current turn, as far as the selection is concerned. */
export interface CurrentTurn {
  /** The documents this turn retrieved. */
  sources: readonly string[];
}

/** Whether two turns touched a document in common. */
function sharesSource(current: ReadonlySet<string>, prior: PriorTurn): boolean {
  for (const title of prior.sources) {
    if (current.has(title)) return true;
  }
  return false;
}

/**
 * The earlier turns a reflection should read.
 *
 * The last {@link REFLECTION_RECENT_TURNS} turns are always included — they
 * are the conversation this turn is part of. Earlier turns are included when
 * they touched a document this turn also touched, because those are the ones
 * that can contradict it.
 *
 * The result is capped at {@link REFLECTION_MAX_PRIOR_TURNS}, oldest first, so
 * the reflection reads the conversation in the order it happened. When the cap
 * bites, the recent turns are kept and the overlapping ones are taken newest
 * first: an old turn about the same document is worth less than the one just
 * before this turn.
 */
export function selectPriorTurns(current: CurrentTurn, priors: readonly PriorTurn[]): PriorTurn[] {
  if (priors.length === 0) return [];

  const currentSources = new Set(current.sources);
  // Everything from here on is recent, whatever it was about.
  const firstRecent = Math.max(0, priors.length - REFLECTION_RECENT_TURNS);

  const recentIndexes: number[] = [];
  for (let index = firstRecent; index < priors.length; index++) recentIndexes.push(index);

  const overlappingIndexes: number[] = [];
  for (let index = 0; index < firstRecent; index++) {
    const prior = priors[index];
    if (prior && sharesSource(currentSources, prior)) overlappingIndexes.push(index);
  }

  const room = Math.max(0, REFLECTION_MAX_PRIOR_TURNS - recentIndexes.length);
  const kept = [...recentIndexes, ...overlappingIndexes.slice(-room)];
  kept.sort((a, b) => a - b);

  return kept.map((index) => priors[index]).filter((turn): turn is PriorTurn => turn !== undefined);
}

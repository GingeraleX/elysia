/**
 * Re-ranking: the port, and the order it produces.
 *
 * A re-ranker reads a question and a list of candidate passages and says which
 * passage answers the question best. It is the second half of retrieval: the
 * vector search finds the neighbourhood, the re-ranker reads the neighbourhood
 * and picks.
 *
 * The port lives in the domain because both stacks implement it and neither
 * knows about the other — the cloud one calls a hosted API, the local one runs
 * a cross-encoder on the box — and because the rule that turns scores into an
 * order is the same whichever produced them.
 */

import type { RerankOutcome } from "@enviria/contracts";

/** One document's score against the question. */
export interface RerankScore {
  /** Which document of the scored list this is. */
  index: number;
  /** How well the document answers the question; higher is better. */
  score: number;
}

/**
 * A re-ranker.
 *
 * The port is small on purpose: a re-ranker is asked to score a list of
 * documents against one question and to answer with the scores. Where the
 * scoring happens — a hosted API or the local weights — is the
 * implementation's business.
 */
export interface Reranker {
  /** The model that does the scoring. */
  readonly model: string;
  /** Where that model runs. */
  readonly provider: string;
  /**
   * Scores the documents against the question.
   *
   * One score per document, in the order the documents were given. An
   * implementation may leave a document out; the caller keeps it where the
   * search put it.
   */
  rerank(query: string, documents: string[]): Promise<RerankScore[]>;
}

/**
 * Why a turn does not re-rank.
 *
 * The outcomes that mean "there is no re-ranker to run". The other two — a
 * re-ranker that ran, and one that was refused — are not absences.
 */
export type RerankUnavailable = Exclude<RerankOutcome, "applied" | "failed">;

/**
 * The re-ranker of a turn — and why there is none.
 *
 * The reason belongs to the answer because "no re-ranker" has three causes with
 * three different fixes: the tenant chose no model, the provider has no
 * re-rank API, or there is no key to call it with. A turn that cannot re-rank
 * says which one it was, rather than leaving the reader to guess whether the
 * tenant chose not to re-rank or the deployment could not.
 */
export interface RerankPlan {
  /** The re-ranker the turn uses. Null when the turn does not re-rank. */
  readonly reranker: Reranker | null;
  /** The model that was chosen, when one was. */
  readonly model: string | null;
  /** Where the re-ranking runs. */
  readonly provider: string | null;
  /** Why the turn does not re-rank. Null when it does. */
  readonly unavailable: RerankUnavailable | null;
}

/**
 * The order the scores imply.
 *
 * Three rules, all of them about what a caller may assume:
 *
 *   - a document nobody scored keeps its place at the end, in the order it
 *     came in — a re-ranker that answered about half the list has still
 *     answered about half of it, and the rest must not be dropped;
 *   - an index that names no document is ignored, rather than treated as the
 *     first one;
 *   - when the same document is scored twice, the first score wins, because a
 *     provider lists its best match for an index first.
 *
 * Ties keep the search's order, so the result is stable.
 */
export function orderByScores<T>(items: readonly T[], scores: readonly RerankScore[]): T[] {
  const best = new Map<number, number>();
  for (const { index, score } of scores) {
    if (!Number.isInteger(index) || index < 0 || index >= items.length) continue;
    if (!best.has(index)) best.set(index, score);
  }

  const ranked: { item: T; index: number; score: number }[] = [];
  const unscored: T[] = [];
  items.forEach((item, index) => {
    const score = best.get(index);
    if (score === undefined) unscored.push(item);
    else ranked.push({ item, index, score });
  });
  ranked.sort((a, b) => b.score - a.score || a.index - b.index);

  return [...ranked.map((entry) => entry.item), ...unscored];
}

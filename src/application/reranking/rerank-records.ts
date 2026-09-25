/**
 * Re-ranking the records a retrieval brought back.
 *
 * Hybrid search ranks a record by how well its keywords and its vector match
 * the question. A cross-encoder ranks it by how well the two read together,
 * which is the better answer to "which row answers this question?" — and the
 * reason the retrieval asks for twenty hits and then keeps five: the row that
 * answers the question exactly often lands in the second half.
 *
 * This module is the seam between the two: it decides *whether* to re-rank
 * (the tenant's setting), builds the re-ranker for the tenant's stack, and
 * applies the answer to the records. It never fails the turn — a re-ranker
 * that refuses leaves the hybrid order standing, which is what retrieval did
 * before re-ranking existed.
 */

import type { RerankOutcome } from "@enviria/contracts";
import type { EnvRecord } from "../../domain/brain/environment-context";
import { recordContent, recordHeading } from "../../domain/brain/environment-context";
import { orderByScores, type RerankPlan } from "../../domain/reranking";
import {
  resolveCloudRerankEndpoint,
  resolveRerankModel,
} from "../../domain/inference/model-registry";
import { isProcessingMode } from "../../domain/inference/model-catalog/modes";
import type { TraceRecorder } from "../../domain/trace";
import { plog } from "../../shared/pipeline-logger";
import { createCloudReranker } from "./cloud-reranker";
import { createLocalReranker } from "./local-reranker";

/**
 * The most a document may contribute to a re-rank request.
 *
 * A cross-encoder reads the whole document, and a long document costs the
 * same attention as a short one only up to a point: past a few thousand
 * characters the extra text tells the scorer less than the first sentences
 * already did.
 */
const MAX_DOCUMENT_CHARS = 4000;

/**
 * The text of a record that a re-ranker scores.
 *
 * The heading and the body, because a record that answers the question often
 * says so in its heading and elaborates in its text — and because these are
 * the two fields the document card shows the user, so what the re-ranker
 * reads is what the user is shown.
 */
export function recordText(record: EnvRecord): string {
  const heading = recordHeading(record);
  const content = recordContent(record);
  const text = heading && content ? `${heading}\n${content}` : heading || content;
  return text.length > MAX_DOCUMENT_CHARS ? text.slice(0, MAX_DOCUMENT_CHARS) : text;
}

/**
 * The re-ranker this tenant's settings ask for — and why there is none.
 *
 * `unavailable` is the reason the turn does not re-rank: the tenant chose no
 * model, the provider has no re-rank API, or there is no key to call it with.
 * The three are different problems with different fixes, so the turn says which
 * one it was rather than quietly keeping the hybrid order and leaving the
 * reader to guess.
 */
export function createReranker(
  settings: Record<string, unknown> | undefined,
  recorder?: TraceRecorder,
  signal?: AbortSignal,
): RerankPlan {
  const mode = isProcessingMode(settings?.PROCESSING_MODE) ? settings.PROCESSING_MODE : "cloud";

  const model = resolveRerankModel(mode, settings);
  if (!model) {
    return { reranker: null, model: null, provider: null, unavailable: "off" };
  }

  if (mode === "local") {
    return { reranker: createLocalReranker(model), model, provider: "local", unavailable: null };
  }

  const resolved = resolveCloudRerankEndpoint(model, settings);
  if ("refusal" in resolved) {
    return { reranker: null, model, provider: resolved.provider, unavailable: resolved.refusal };
  }
  return {
    reranker: createCloudReranker(resolved.endpoint, recorder, signal),
    model,
    provider: resolved.endpoint.provider,
    unavailable: null,
  };
}

/**
 * The records in the order the re-ranker put them — and what happened.
 */
export interface RerankResult {
  /** The records, in the order the turn will use them. */
  readonly records: EnvRecord[];
  /** What the re-rank amounted to. */
  readonly outcome: RerankOutcome;
}

/**
 * The records in the order the re-ranker put them.
 *
 * A re-rank that fails leaves the order untouched: retrieval must never fail
 * the turn, and a question answered with slightly worse ordering is better
 * than a question with no answer. The outcome says so, so the trace can.
 */
export async function rerankRecords(
  query: string,
  records: readonly EnvRecord[],
  plan: RerankPlan,
): Promise<RerankResult> {
  const reranker = plan.reranker;
  if (!reranker || records.length === 0) {
    return { records: [...records], outcome: plan.unavailable ?? "applied" };
  }

  try {
    const scores = await reranker.rerank(
      query,
      records.map((record) => recordText(record)),
    );
    return { records: orderByScores(records, scores), outcome: "applied" };
  } catch (err) {
    plog(
      "RERANK_FAILED",
      {
        model: reranker.model,
        provider: reranker.provider,
        reason: err instanceof Error ? err.message : String(err),
      },
      "warn",
    );
    return { records: [...records], outcome: "failed" };
  }
}

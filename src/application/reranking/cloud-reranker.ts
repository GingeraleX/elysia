/**
 * The cloud re-ranker: a hosted API that scores the documents.
 *
 * The gateway speaks Cohere's re-rank protocol — a query, a list of documents
 * and an answer that names, for each document, its index and how well it
 * matches. The call goes through `callModel`, like every other model call a
 * turn makes, so it is recorded in the raw audit and a refusal is one error
 * type rather than three.
 */

import { callModel } from "../llm/call-model";
import type { ModelEndpoint } from "../../domain/inference/model-registry";
import type { RerankScore, Reranker } from "../../domain/reranking";
import type { TraceRecorder } from "../../domain/trace";
import { isRecord } from "../../shared/json-object";
import { peekApiTimeout } from "../../presentation/routes/system-config-seed";

/**
 * The scores out of a re-rank answer.
 *
 * An entry that does not name a document, or does not carry a number, is
 * dropped rather than guessed at: the caller keeps an unscored document where
 * the search put it, which is a better answer than a wrong one.
 */
function readScores(json: unknown): RerankScore[] {
  if (!isRecord(json)) throw new Error("the re-rank answer was not an object");
  const results = json.results;
  if (!Array.isArray(results)) throw new Error("the re-rank answer carried no results");

  const scores: RerankScore[] = [];
  for (const entry of results) {
    if (!isRecord(entry)) continue;
    const { index, relevance_score: relevance } = entry;
    if (typeof index !== "number" || typeof relevance !== "number") continue;
    scores.push({ index, score: relevance });
  }
  return scores;
}

/**
 * A re-ranker that calls a hosted API.
 *
 * The endpoint carries the URL, the credential and the model, so the same
 * adapter serves every hosted re-ranker the catalog knows.
 */
export function createCloudReranker(
  endpoint: ModelEndpoint,
  recorder?: TraceRecorder,
  signal?: AbortSignal,
): Reranker {
  return {
    model: endpoint.model,
    provider: endpoint.provider,
    async rerank(query: string, documents: string[]): Promise<RerankScore[]> {
      const result = await callModel({
        kind: "rerank",
        endpoint,
        body: { model: endpoint.model, query, documents },
        // The deployment's deadline, asked for by name. This call carries the
        // turn's signal so a stop ends it, and a call that owns its signal is
        // exempt from the transport's fallback — without this the one
        // permanently-untimed call in the turn would stay untimed.
        timeoutMs: peekApiTimeout(),
        ...(recorder ? { recorder } : {}),
        ...(signal ? { signal } : {}),
      });
      return readScores(result.json);
    },
  };
}

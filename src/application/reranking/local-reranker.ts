/**
 * The local re-ranker: a cross-encoder that runs on the box.
 *
 * A cross-encoder reads the question and one document together and says how
 * well they go together — which is why it is better than the vector search at
 * picking the one row that answers the question, and why it is slower. The
 * weights are ONNX, so `transformers.js` runs them on the CPU with no server
 * to install.
 *
 * The scorer is injected: the model is loaded lazily on the first call and
 * then kept for the process, so a turn that never re-ranks never downloads
 * anything.
 */

import {
  AutoModelForSequenceClassification,
  AutoTokenizer,
  Tensor,
} from "@huggingface/transformers";
import type { RerankScore, Reranker } from "../../domain/reranking";
import { isRecord } from "../../shared/json-object";
import { logInfo } from "../../shared/pipeline-logger";

/**
 * Scores a question against documents; one score per document, in order.
 *
 * The seam that lets a test drive the whole adapter without the weights.
 */
export type CrossEncoderScorer = (query: string, documents: string[]) => Promise<number[]>;

/** The scores a cross-encoder produced, one per document. */
function readLogits(outputs: unknown, expected: number): number[] {
  const logits = isRecord(outputs) ? outputs.logits : undefined;
  if (!(logits instanceof Tensor)) {
    throw new Error("the cross-encoder returned no logits");
  }
  const scores = Array.from(logits.data, (value) => Number(value));
  if (scores.length !== expected) {
    throw new Error(`the cross-encoder scored ${scores.length} of ${expected} documents`);
  }
  return scores;
}

/** The scorers already built, one per model name. */
const scorers = new Map<string, CrossEncoderScorer>();

/**
 * The scorer for a cross-encoder.
 *
 * The tokenizer and the model are loaded on the first call and then reused:
 * the weights are the expensive part, and a turn re-ranks on every question.
 */
function crossEncoderScorer(modelName: string): CrossEncoderScorer {
  const existing = scorers.get(modelName);
  if (existing) return existing;

  const scorer: CrossEncoderScorer = async (query, documents) => {
    const tokenizer = await AutoTokenizer.from_pretrained(modelName);
    const model = await AutoModelForSequenceClassification.from_pretrained(modelName);
    // A cross-encoder reads the question and the document as one sequence, so
    // every document is paired with the same question and scored in one batch.
    const inputs = tokenizer(
      documents.map(() => query),
      {
        text_pair: documents,
        padding: true,
        truncation: true,
      },
    );
    const outputs = await model(inputs);
    return readLogits(outputs, documents.length);
  };

  scorers.set(modelName, scorer);
  return scorer;
}

/**
 * A re-ranker that scores on the box.
 *
 * The scorer is a parameter so the adapter can be driven without the weights;
 * the default one is the cross-encoder itself.
 */
export function createLocalReranker(model: string, scorer?: CrossEncoderScorer): Reranker {
  const score = scorer ?? crossEncoderScorer(model);
  return {
    model,
    provider: "local",
    async rerank(query: string, documents: string[]): Promise<RerankScore[]> {
      logInfo(`🔀 Re-ranking ${documents.length} documents with ${model}`);
      const values = await score(query, documents);
      return values.map((value, index) => ({ index, score: value }));
    },
  };
}

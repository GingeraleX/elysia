/**
 * The plan of a turn's aggregation — what to compute, over what, and with which
 * filter.
 *
 * The same three steps the search plan runs, in the same order, because they
 * fail in the same ways:
 *
 *   - the schema is read from the database, for this turn — a model cannot
 *     aggregate a metric over a property it does not know exists;
 *   - the model is asked for the shape, and an answer that does not fit leaves
 *     the turn with the count of every record;
 *   - the filter is compiled by R7's compiler, per collection, so the
 *     aggregation and the search speak one filter language.
 *
 * The plan is the result: what to compute, over which collections, with which
 * filter. The tool that runs it does not decide anything.
 */

import type { ModelEndpoint } from "../../../../domain/inference/model-registry";
import { compileFilters, type CompiledFilter } from "../../../../domain/retrieval/filter-compiler";
import type { FilterNode, PropertyTypes } from "../../../../domain/retrieval/filter-model";
import type {
  AggregationShape,
  ShapeFallback,
} from "../../../../domain/retrieval/aggregation-shape";
import type { TraceRecorder } from "../../../../domain/trace";
import { plog } from "../../../../shared/pipeline-logger";
import type { ChatTurnService } from "../../chat-turn-port";
import { authorAggregationShape } from "./aggregation-shape";
import { readLiveSchema } from "./live-schema";

/** What one collection is aggregated with. */
export interface CollectionAggregationPlan {
  /** The collection to aggregate. */
  readonly name: string;
  /** The filter to apply, compiled against this collection's own schema. */
  readonly filter: CompiledFilter | null;
}

/** The aggregation a turn is going to run. */
export interface AggregationPlan {
  /** The shape the aggregation was built from. */
  readonly shape: AggregationShape;
  /** Whether the model's own shape was honoured. */
  readonly authored: boolean;
  /** Why the model's shape was not used. Absent when it was. */
  readonly fallback?: ShapeFallback;
  /** The collections to aggregate, and what each of them is aggregated with. */
  readonly collections: readonly CollectionAggregationPlan[];
}

/** What the planning needs to know. */
export interface AggregationPlanInput {
  /** The data layer: the schema is read from it. */
  readonly service: ChatTurnService;
  /** The model to ask for the shape. */
  readonly endpoint: ModelEndpoint;
  /** The question the turn is answering. */
  readonly question: string;
  /** The collections the turn may aggregate. */
  readonly collectionNames: readonly string[];
  /**
   * The schema, when the caller has already read it.
   *
   * Absent: the plan reads it for itself. A caller that read the schema for
   * another reason — to know which strategies the data supports — passes it
   * here rather than paying for the read twice.
   */
  readonly schema?: Readonly<Record<string, PropertyTypes>>;
  /** Where the authoring call is recorded. */
  readonly recorder?: TraceRecorder;
  /** The turn's cancellation signal, handed to the authoring call. */
  readonly signal?: AbortSignal;
}

/**
 * Plan the turn's aggregation.
 *
 * Never throws: a turn always has an aggregation to run, and the count of
 * every record is one.
 */
export async function planAggregation(input: AggregationPlanInput): Promise<AggregationPlan> {
  const schema = input.schema ?? (await readLiveSchema(input.service, input.collectionNames));

  const outcome = await authorAggregationShape({
    endpoint: input.endpoint,
    question: input.question,
    collections: input.collectionNames.map((name) => ({
      name,
      propertyTypes: schema[name] ?? {},
    })),
    recorder: input.recorder,
    ...(input.signal ? { signal: input.signal } : {}),
  });
  const shape = outcome.shape;

  return {
    shape,
    authored: outcome.authored,
    ...(outcome.fallback ? { fallback: outcome.fallback } : {}),
    collections: planCollections(shape.collections, shape.filters, schema),
  };
}

/**
 * The collections to aggregate, and what each of them is aggregated with.
 *
 * The filter is compiled against each collection's own schema, because a filter
 * that one collection cannot run must not be run against it as if it could: the
 * collection is left out rather than aggregated without the filter it was asked
 * for. A number computed over more records than were asked for is not the
 * number that was asked for.
 */
function planCollections(
  collections: readonly string[],
  filters: readonly FilterNode[],
  schema: Readonly<Record<string, PropertyTypes>>,
): CollectionAggregationPlan[] {
  const plans: CollectionAggregationPlan[] = [];
  for (const name of collections) {
    const compiled = compileFilters(filters, schema[name] ?? {});
    if (!compiled.ok) {
      plog("AGGREGATION_FILTER_SKIPPED", { collection: name, reason: compiled.error.kind }, "warn");
      continue;
    }
    plans.push({ name, filter: compiled.filter });
  }
  return plans;
}

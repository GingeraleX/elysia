/**
 * `type:"start"` with only `collection_name`: re-run the LLM analysis of a
 * collection that is already stored. The settings lookup is best-effort — an
 * unreachable config store means the deployment defaults, not a refusal.
 */
import { analyseCollection } from "../../../application/collections/collection-analysis-service";
import type { ConfigPort, TenantPort } from "../../routes/route-deps";
import type { ProcessingMode } from "../../../domain/inference/model-registry";
import { loadAnalysisSettings } from "./tenant";

type AnalysisService = Parameters<typeof analyseCollection>[0]["weaviateService"] &
  ConfigPort &
  TenantPort;

export async function runCollectionAnalysis(opts: {
  weaviateService: AnalysisService;
  collectionName: string;
  userId: string | undefined;
  mode: ProcessingMode;
  send: (msg: object) => void;
}): Promise<void> {
  const {
    weaviateService,
    collectionName: collection_name,
    userId: analysis_user_id,
    mode,
    send,
  } = opts;
  const analysisSettings = await loadAnalysisSettings(weaviateService, analysis_user_id);

  try {
    const result = await analyseCollection({
      weaviateService,
      collectionName: collection_name,
      mode,
      settings: analysisSettings,
      send,
    });

    send({
      type: "completed",
      collection_name,
      metadata: result,
    });
  } catch (err) {
    send({ type: "error", message: (err as Error).message });
  }
}

/**
 * One POST to Weaviate's batch endpoint, and the count it acknowledges.
 * A rejected request counts as zero: the `done` frame must not report the
 * attempted count as stored, or a total failure looks like a success.
 */
import { plog } from "../../../../shared/pipeline-logger";
import { countAcceptedObjects, type WeaviateBatchObject } from "../frames";

export async function persistWeaviateBatch(
  weaviateUrl: string,
  collectionName: string,
  batch: readonly WeaviateBatchObject[],
): Promise<number> {
  try {
    const res = await fetch(`${weaviateUrl}/v1/batch/objects`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ objects: batch }),
    });
    if (!res.ok) {
      const errText = await res.text();
      console.error(
        `[WS process_collection] Weaviate batch insert error ${res.status}: ${errText}`,
      );
      plog(
        "WEAVIATE_INSERT_ERROR",
        { class: collectionName, status: res.status, error: errText.slice(0, 200) },
        "error",
      );
      return 0;
    }

    return countAcceptedObjects(await res.json(), batch.length);
  } catch (err) {
    console.error("[WS process_collection] Batch insert failed:", (err as Error).message);
    plog(
      "WEAVIATE_INSERT_ERROR",
      { class: collectionName, error: (err as Error).message },
      "error",
    );
    return 0;
  }
}

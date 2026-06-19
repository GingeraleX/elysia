/**
 * POST /api/import/start — the ingestion entry point.
 *
 * The handler is the order of operations: resolve who may write, normalise the
 * payload, run the three Weaviate phases, then record what was imported. The
 * phases themselves live in `pipeline.ts` and the metadata shape in
 * `metadata.ts`.
 */
import type { DecoratedApp } from "../../../app/base";
import { t } from "elysia";
import type { ClientPort, CollectionMetadataPort, TenantPort } from "../route-deps";
import { toWeaviateClassName } from "../../../application/collections/collection-name-utils";
import { logInfo } from "../../../shared/pipeline-logger";
import { STATUS_BY_CODE } from "../../http/errors";
import { denialResponse } from "../../http/denial";
import { resolveCallerScope, scopeDepsFor } from "../../../application/tenancy/caller-scope";
import { resolveDisplayTypes } from "../../../domain/display/display-types";
import { ingestionManager, type IngestionPort } from "./ingestion";
import { buildImportMetadata, type EmbedderConfig } from "./metadata";
import { assertWeaviateReachable, ensureCollection, insertEmbeddings } from "./pipeline";

/**
 * The import payload the wizard posts.
 *
 * Every field is optional on purpose: the handler answers its own 400 for a
 * missing collection name, record list or user id, and those messages are what
 * the wizard shows. The schema's job is to stop a wrong *type* before the
 * pipeline starts — a string where the record array belongs used to travel all
 * the way to the batch insert.
 */
const IMPORT_BODY = t.Object({
  tenant_id: t.Optional(t.String()),
  user_id: t.Optional(t.String()),
  collection_name: t.Optional(t.String()),
  data_records: t.Optional(t.Array(t.Unknown())),
  embedder_config: t.Optional(
    t.Object(
      {
        provider: t.Optional(t.String()),
        model: t.Optional(t.String()),
        // The wizard names the vector field in camelCase. The import writes the
        // fixed "vector" property, so this is accepted and not read.
        vectorField: t.Optional(t.String()),
        field_display_types: t.Optional(t.Record(t.String(), t.String())),
      },
      { additionalProperties: true },
    ),
  ),
  extraction_model: t.Optional(t.String()),
  context_label: t.Optional(t.String()),
  field_display_types: t.Optional(t.Record(t.String(), t.String())),
});

export default function createImportStartRoutes(
  app: DecoratedApp,
  // The tenant port is what the caller guard needs; the collection port is what
  // the import itself touches. Asking for both by name keeps the writable
  // surface visible.
  weaviateService: CollectionMetadataPort & ClientPort & TenantPort,
  // Injected by the test that asserts the metadata wiring; production uses the
  // module-scope manager built from the real router and audit sink.
  ingestion: IngestionPort = ingestionManager,
) {
  return (
    app
      // ========================================
      // START IMPORT - Main ingestion endpoint
      // ========================================
      .post(
        "/api/import/start",
        async ({ body, headers, set }) => {
          const startTime = Date.now();

          try {
            logInfo(`\n${"=".repeat(60)}`);
            logInfo(`📥 IMPORT START ENDPOINT`);
            logInfo(`${"=".repeat(60)}\n`);

            // Extract validated data from request
            const bodyData = body;
            const rawCollectionName = bodyData.collection_name;
            // Sanitize to a valid Weaviate class name (must start [A-Z], only [A-Za-z0-9_])
            const collectionName = toWeaviateClassName(rawCollectionName || "");
            const dataRecords = bodyData.data_records || [];
            const embedderConfig: EmbedderConfig = bodyData.embedder_config || {};

            logInfo(`📊 Collection (raw): ${rawCollectionName}`);
            logInfo(`📊 Collection (sanitized): ${collectionName}`);
            logInfo(`📍 Tenant ID claimed by body: ${bodyData.tenant_id ?? "(none)"}`);
            logInfo(`👤 User ID claimed by body: ${bodyData.user_id ?? "(none)"}`);
            logInfo(`📄 Records to import: ${dataRecords.length}`);
            logInfo(
              `🧠 Embedder: ${embedderConfig.provider || "unknown"} / ${embedderConfig.model || "unknown"}`,
            );

            // Who is this, and which tenant may they write to?
            //
            // The body used to decide both: `tenant_id` picked the tenant and `user_id`
            // was looked up in PostgreSQL, so any caller could import into any tenant by
            // naming it, and an anonymous caller could act as an account. The scope
            // resolves the identity from the credential instead — a guest lands in the
            // showcase tenant, a member in their own — and refuses a member naming
            // another user, a guest naming an account, and a write by an unapproved one.
            const scoped = await resolveCallerScope(
              {
                authorization: headers.authorization,
                claimedUserId: (bodyData.user_id ?? "").trim(),
                action: "write",
              },
              scopeDepsFor(weaviateService),
            );
            if (!scoped.ok) return denialResponse(scoped.denial);

            const actualUserId = scoped.scope.userId;
            const actualTenantId = scoped.scope.tenantId;

            // `tenant_id` is only a claim now: it may confirm the tenant the credential
            // resolved, never choose a different one.
            const claimedTenantId = (bodyData.tenant_id ?? "").trim();
            if (claimedTenantId && claimedTenantId !== actualTenantId) {
              console.error(
                `❌ tenant_mismatch: body names ${claimedTenantId}, caller owns ${actualTenantId ?? "(none)"}`,
              );
              return denialResponse("tenant_mismatch");
            }

            if (!actualTenantId) {
              // An unresolvable scope refuses the write rather than falling back to a
              // default tenant: showing nothing is the only safe answer.
              console.error(`❌ Caller ${actualUserId || "(anonymous)"} has no tenant`);
              return denialResponse("forbidden", "Caller has no tenant");
            }

            if (!actualUserId) {
              console.error("❌ No user_id for an anonymous caller");
              set.status = STATUS_BY_CODE.invalid_input;
              return {
                success: false,
                error: "Missing user_id in request",
                import_id: null,
              };
            }

            if (!collectionName) {
              console.error("❌ Missing collection_name");
              set.status = STATUS_BY_CODE.invalid_input;
              return {
                success: false,
                error: "Missing collection_name in request",
                import_id: null,
              };
            }

            if (dataRecords.length === 0) {
              console.error("❌ No data records provided");
              set.status = STATUS_BY_CODE.invalid_input;
              return {
                success: false,
                error: "No data records provided",
                import_id: null,
              };
            }

            logInfo(`✅ Resolved identities:`);
            logInfo(
              `   User ID: ${actualUserId} (${scoped.scope.guest ? "guest" : scoped.scope.role})`,
            );
            logInfo(`   Tenant ID: ${actualTenantId}`);

            // Use WEAVIATE_URL (full URL) — WEAVIATE_HOST is just a hostname, not a URL
            const weaviateUrl =
              process.env.WEAVIATE_URL ||
              (process.env.WEAVIATE_HOST
                ? `http://${process.env.WEAVIATE_HOST}:${process.env.WEAVIATE_PORT || "8080"}`
                : "http://localhost:8080");
            logInfo(`   Weaviate URL: ${weaviateUrl}`);

            // Weaviate must answer before anything is written, and the collection
            // must exist with a vector index before the batch insert targets it.
            await assertWeaviateReachable(weaviateUrl);
            await ensureCollection(weaviateService, weaviateUrl, collectionName);
            const recordsJson = JSON.stringify(dataRecords);
            const blob = new Blob([recordsJson], { type: "application/json" });
            const file = new File([blob], `${collectionName}.json`, {
              type: "application/json",
            });

            logInfo(`\n📤 Processing ${dataRecords.length} records...`);

            // Run embedding via IngestionManager
            const embeddingResult = await ingestion.ingestFiles([file], {
              userId: actualUserId,
              organizationId: actualTenantId,
              roles: [scoped.scope.role],
            });

            if (!embeddingResult.success) {
              console.error(`❌ Embedding failed:`, embeddingResult.summary);
              throw new Error(embeddingResult.summary?.error || "Embedding failed");
            }

            const embeddedObjects = embeddingResult.embeddedObjects || [];
            logInfo(`✅ Generated ${embeddedObjects.length} embeddings`);

            // Store in Weaviate
            logInfo(`\n📥 Inserting ${embeddedObjects.length} records into Weaviate...`);

            const { successCount, failureCount } = await insertEmbeddings(
              weaviateUrl,
              collectionName,
              actualTenantId,
              embeddedObjects,
            );
            // Create Collection metadata for tracking
            logInfo(`\n📝 Creating collection metadata...`);
            const collectionId = `collection-${Date.now()}-${collectionName}`;

            // Build richer metadata — sources, categories, keywords, display mappings
            // The mapping arrives at the top level (what the import wizard sends) and/or
            // inside embedder_config (older callers). Reading only the nested copy is
            // why every display type chosen in the UI used to be dropped.
            const validatedDisplayMappings = resolveDisplayTypes({
              topLevel: bodyData.field_display_types,
              nested: embedderConfig.field_display_types,
            });

            const richMetadata = buildImportMetadata({
              collectionName,
              successCount,
              embeddedObjects,
              embedderConfig,
              extractionModel: bodyData.extraction_model,
              contextLabel: bodyData.context_label,
              displayMappings: validatedDisplayMappings,
            });
            try {
              await weaviateService.createCollectionMetadata({
                id: collectionId,
                tenant_id: actualTenantId,
                name: collectionName,
                weaviate_collection_name: collectionName,
                owner_user_id: actualUserId,
                embedder_provider: embedderConfig.provider || "",
                embedder_model: embedderConfig.model || "",
                vector_field: "vector",
                metadata_json: JSON.stringify(richMetadata),
              });
              logInfo(`✅ Collection metadata created (tenant: ${actualTenantId})`);

              // Ensure status is "analyzed" so it appears in Available Sources immediately.
              // createCollectionMetadata already sets status="analyzed", but call again
              // as a safeguard in case the object was partially written.
              await weaviateService.updateCollectionStatus(collectionName, "analyzed");
              logInfo(`✅ Collection status set to "analyzed"`);
            } catch (metaError) {
              // Log the full error — this is the primary reason collections don't appear on the Data page
              console.error(
                `❌ CRITICAL: Failed to create collection metadata. Collection will NOT appear on the Data page.`,
              );
              console.error(`   tenant_id: ${actualTenantId}, collection: ${collectionName}`);
              console.error(
                `   Error:`,
                metaError instanceof Error ? metaError.message : metaError,
              );
              // Don't fail the whole import — data is in Weaviate, just the registry entry is missing
            }

            // Generate import tracking ID
            const importId = `import-${Date.now()}-${collectionName}`;
            const duration = Date.now() - startTime;

            logInfo(`\n${"=".repeat(60)}`);
            logInfo(`✅ IMPORT COMPLETE`);
            logInfo(`   Collection: ${collectionName}`);
            logInfo(`   Records imported: ${successCount}`);
            logInfo(`   Duration: ${(duration / 1000).toFixed(2)}s`);
            logInfo(`${"=".repeat(60)}\n`);

            return {
              success: true,
              error: "",
              import_id: importId,
              summary: {
                collection_name: collectionName,
                records_imported: successCount,
                records_failed: failureCount,
                total_chunks: embeddedObjects.length,
                duration_ms: duration,
                embedder: {
                  provider: embedderConfig.provider,
                  model: embedderConfig.model,
                },
              },
            };
          } catch (error) {
            const errorMsg = error instanceof Error ? error.message : "Unknown error";
            console.error("❌ Import failed:", errorMsg);

            set.status = STATUS_BY_CODE.internal;
            return {
              success: false,
              error: errorMsg,
              import_id: null,
            };
          }
        },
        { body: IMPORT_BODY },
      )
  );
}

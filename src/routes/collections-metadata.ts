/**
 * Collection metadata and file-level CRUD.
 *
 * Seven routes that all rewrite or remove something: the analysis metadata the
 * Data page edits and clears, and the three file operations that export or
 * delete the records imported from one source file. They are grouped because
 * they share the same blast radius — a mistake here loses data — and because
 * each one resolves a collection by name, so each one goes through the registry
 * lookup in `createCollectionGuards` first.
 *
 * The file routes talk to Weaviate over raw HTTP rather than through the
 * service: they are the two places that page outside the registry model, and
 * the `weaviate-client` v3 migration is what should replace them, not a second
 * wrapper.
 */
import type { DecoratedApp } from "../app/base";
import type { CollectionMetadataPort, TenantPort } from "./route-deps";
import { createCollectionGuards } from "./collections-guards";
import { denialResponse } from "../application/tenancy/caller-scope";
import { logInfo } from "../shared/pipeline-logger";
import { STATUS_BY_CODE } from "../presentation/http/errors";
import { asJsonObject } from "../http/json-object";

export default function createCollectionsMetadataRoutes(
  app: DecoratedApp,
  weaviateService: CollectionMetadataPort & TenantPort,
) {
  const { callerScope, collectionVisible } = createCollectionGuards(weaviateService);

  return (
    app

      // ============================================
      // COLLECTION METADATA (ELYSIA_METADATA__)
      // ============================================

      .get("/collections/:user_id/metadata/:collection_name", async ({ params, headers, set }) => {
        try {
          const { user_id, collection_name } = params;
          const scoped = await callerScope(headers, user_id);
          if (!scoped.ok) return denialResponse(scoped.denial);
          if (!(await collectionVisible(scoped.scope.tenantId, collection_name))) {
            set.status = STATUS_BY_CODE.not_found;
            return { metadata: {}, error: `Collection ${collection_name} not found` };
          }
          logInfo(`\n📊 GET METADATA: ${collection_name}`);

          const metadata = await weaviateService.getCollectionMetadata(collection_name);
          if (!metadata) {
            return {
              metadata: {},
              error: `Metadata for ${collection_name} does not exist. Run analysis first.`,
            };
          }

          return { metadata, error: "" };
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          console.error("❌ Error getting metadata:", msg);
          return { metadata: {}, error: msg };
        }
      })

      .patch(
        "/collections/:user_id/metadata/:collection_name",
        async ({ params, body, headers, set }) => {
          try {
            const { user_id, collection_name } = params;
            const scoped = await callerScope(headers, user_id, "write");
            if (!scoped.ok) return denialResponse(scoped.denial);
            if (!(await collectionVisible(scoped.scope.tenantId, collection_name))) {
              set.status = STATUS_BY_CODE.not_found;
              return { metadata: {}, error: `Collection ${collection_name} not found` };
            }
            const updates = asJsonObject(body ?? {});
            if (!updates) {
              // 422 is what the schema-validated bodies answer for the same class
              // of mistake, so a client sees one status for "body is wrong".
              set.status = 422;
              return { metadata: {}, error: "Metadata must be a JSON object" };
            }
            logInfo(`\n✏️  UPDATE METADATA: ${collection_name}`);

            const updated = await weaviateService.updateCollectionMetadata(
              collection_name,
              updates,
            );
            return { metadata: updated || {}, error: "" };
          } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            console.error("❌ Error updating metadata:", msg);
            return { metadata: {}, error: msg };
          }
        },
      )

      .delete(
        "/collections/:user_id/metadata/:collection_name",
        async ({ params, headers, set }) => {
          try {
            const { user_id, collection_name } = params;
            const scoped = await callerScope(headers, user_id, "write");
            if (!scoped.ok) return denialResponse(scoped.denial);
            if (!(await collectionVisible(scoped.scope.tenantId, collection_name))) {
              set.status = STATUS_BY_CODE.not_found;
              return { error: `Collection ${collection_name} not found` };
            }
            logInfo(`\n🗑️  CLEAR ANALYSIS METADATA: ${collection_name}`);

            // Delete only the Analysis record — do NOT delete the Collection registry entry.
            // Resetting status to "active" moves the item back to "Analyzable Sources"
            // in the Data Dashboard without touching any actual data records.
            await weaviateService.deleteCollectionMetadata(collection_name);
            await weaviateService.updateCollectionStatus(collection_name, "active");
            return { error: "" };
          } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            console.error("❌ Error clearing analysis metadata:", msg);
            return { error: msg };
          }
        },
      )

      // ============================================
      // CLEAR ALL COLLECTION METADATA FOR USER
      // DELETE /collections/:user_id/metadata/delete/all
      // Clears the Analysis metadata (summary, field descriptions, mappings) for every
      // collection belonging to this user — does NOT delete the collections themselves
      // or any of the actual data objects stored in Weaviate.
      // ============================================

      .delete("/collections/:user_id/metadata/delete/all", async ({ params, headers, set }) => {
        try {
          const { user_id } = params;
          const scoped = await callerScope(headers, user_id, "write");
          if (!scoped.ok) return denialResponse(scoped.denial);
          // Bulk destructive: guests browse the showcase tenant but never clear it.
          if (scoped.scope.guest) {
            set.status = STATUS_BY_CODE.unauthorized;
            return denialResponse("unauthenticated");
          }
          const tenantId = scoped.scope.tenantId;
          logInfo(`\n🧹 CLEAR ALL COLLECTION METADATA: tenant=${tenantId}`);

          if (!tenantId) {
            return { error: "", cleared_count: 0, cleared: [] };
          }
          const allCollections = await weaviateService.getTenantCollections(tenantId);

          const cleared: string[] = [];
          for (const col of allCollections) {
            const colName = col.weaviate_collection_name || col.name;
            try {
              // Only clear the Analysis metadata object — collection registry entry and
              // all data objects are intentionally left untouched.
              await weaviateService.deleteCollectionMetadata(colName);
              // Reset status so collection moves back to "Analyzable Sources" in the UI
              await weaviateService.updateCollectionStatus(colName, "active").catch(() => {});
              cleared.push(colName);
              logInfo(`  ✅ Cleared metadata: ${colName}`);
            } catch (e) {
              console.warn(`  ⚠️  Failed to clear metadata for ${colName}:`, e);
            }
          }

          logInfo(`✅ Cleared metadata for ${cleared.length} collections (user ${user_id})`);
          return { error: "", cleared_count: cleared.length, cleared };
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          console.error("❌ Error clearing all collection metadata:", msg);
          set.status = STATUS_BY_CODE.internal;
          return { error: msg, cleared_count: 0, cleared: [] };
        }
      })

      // ============================================
      // FILE-LEVEL CRUD (download records + delete file records)
      // ============================================

      /**
       * GET /api/files/records — Download all extracted records for a specific source file.
       * Returns records as JSON for client-side download.
       */
      .get("/api/files/records", async ({ query: q, set }) => {
        try {
          const collection_name = q?.collection_name;
          const source_filename = q?.source_filename;
          if (!collection_name || !source_filename) {
            set.status = STATUS_BY_CODE.invalid_input;
            return {
              error: "collection_name and source_filename are required",
              records: [],
              count: 0,
            };
          }

          logInfo(`\n📥 DOWNLOAD FILE RECORDS: "${source_filename}" from ${collection_name}`);

          const weaviateUrl = process.env.WEAVIATE_URL || "http://localhost:8080";
          const gqlRes = await fetch(`${weaviateUrl}/v1/graphql`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              query: `{
              Get {
                ${collection_name}(
                  where: { path: ["source_filename"], operator: Equal, valueString: "${source_filename.replace(/"/g, '\\"')}" }
                  limit: 2000
                ) {
                  content category keywords primary_date primary_value status priority
                  image_url chart_labels chart_values raw_details source_filename
                  _additional { id }
                }
              }
            }`,
            }),
          });

          if (!gqlRes.ok) {
            const errText = await gqlRes.text();
            console.error(`[files/records GET] Weaviate query failed ${gqlRes.status}: ${errText}`);
            set.status = STATUS_BY_CODE.internal;
            return { error: `Weaviate query failed: ${gqlRes.status}`, records: [], count: 0 };
          }

          const gqlData = await gqlRes.json();
          const records = gqlData?.data?.Get?.[collection_name] ?? [];

          logInfo(
            `✅ Found ${records.length} records for "${source_filename}" in ${collection_name}`,
          );
          return { records, count: records.length, filename: source_filename, collection_name };
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          console.error("❌ Error fetching file records:", msg);
          set.status = STATUS_BY_CODE.internal;
          return { error: msg, records: [], count: 0 };
        }
      })

      /**
       * GET /api/files/download — Download the original source file.
       * Looks up the saved file in uploads/<tenantId>/<collectionName>/<filename>.
       */
      .get("/api/files/download", async ({ query: q, set }) => {
        try {
          const collection_name = q?.collection_name as string | undefined;
          const source_filename = q?.source_filename as string | undefined;
          const tenant_id = q?.tenant_id as string | undefined;
          if (!collection_name || !source_filename) {
            set.status = STATUS_BY_CODE.invalid_input;
            return new Response(
              JSON.stringify({ error: "collection_name and source_filename are required" }),
              { status: 400 },
            );
          }

          const { readdir } = await import("fs/promises");
          const safeName = source_filename.replace(/[^a-zA-Z0-9._-]/g, "_");

          // Search in tenant-scoped dir first, then scan all tenants if tenant_id not supplied
          const baseDir = `${import.meta.dir}/../../../uploads`;
          const searchDirs: string[] = [];
          if (tenant_id) {
            searchDirs.push(`${baseDir}/${tenant_id}/${collection_name}`);
          } else {
            try {
              const tenants = await readdir(baseDir);
              for (const t of tenants) searchDirs.push(`${baseDir}/${t}/${collection_name}`);
            } catch {
              /* uploads dir doesn't exist yet */
            }
          }

          for (const dir of searchDirs) {
            const filePath = `${dir}/${safeName}`;
            const file = Bun.file(filePath);
            if (await file.exists()) {
              const ext = source_filename.split(".").pop()?.toLowerCase() ?? "";
              const mimeMap: Record<string, string> = {
                pdf: "application/pdf",
                docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                doc: "application/msword",
                xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                csv: "text/csv",
                txt: "text/plain",
                md: "text/markdown",
                png: "image/png",
                jpg: "image/jpeg",
                jpeg: "image/jpeg",
              };
              const contentType = mimeMap[ext] ?? "application/octet-stream";
              const buf = await file.arrayBuffer();
              return new Response(buf, {
                headers: {
                  "Content-Type": contentType,
                  "Content-Disposition": `attachment; filename="${source_filename}"`,
                  "Content-Length": buf.byteLength.toString(),
                },
              });
            }
          }

          set.status = STATUS_BY_CODE.not_found;
          return new Response(
            JSON.stringify({
              error:
                "Original file not found. It may have been imported before file saving was enabled.",
            }),
            { status: 404, headers: { "Content-Type": "application/json" } },
          );
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          console.error("❌ Error serving source file:", msg);
          set.status = STATUS_BY_CODE.internal;
          return new Response(JSON.stringify({ error: msg }), { status: 500 });
        }
      })

      /**
       * DELETE /api/files/records — Delete all records for a specific source file.
       * Also updates the Collection metadata_json to remove the file from source_files.
       */
      .delete("/api/files/records", async ({ query: q, set }) => {
        try {
          const collection_name = q?.collection_name;
          const source_filename = q?.source_filename;
          if (!collection_name || !source_filename) {
            set.status = STATUS_BY_CODE.invalid_input;
            return {
              success: false,
              error: "collection_name and source_filename are required",
              deleted_count: 0,
            };
          }

          logInfo(`\n🗑️  DELETE FILE RECORDS: "${source_filename}" from ${collection_name}`);

          const weaviateUrl = process.env.WEAVIATE_URL || "http://localhost:8080";

          // Step 1: Find all matching object IDs
          const gqlRes = await fetch(`${weaviateUrl}/v1/graphql`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              query: `{
              Get {
                ${collection_name}(
                  where: { path: ["source_filename"], operator: Equal, valueString: "${source_filename.replace(/"/g, '\\"')}" }
                  limit: 2000
                ) {
                  _additional { id }
                }
              }
            }`,
            }),
          });

          if (!gqlRes.ok) {
            set.status = STATUS_BY_CODE.internal;
            return {
              success: false,
              error: `Weaviate query failed: ${gqlRes.status}`,
              deleted_count: 0,
            };
          }

          const gqlData = await gqlRes.json();
          const objects: Array<{ _additional?: { id?: string } }> =
            gqlData?.data?.Get?.[collection_name] ?? [];
          const ids: string[] = objects
            .map((o) => o._additional?.id)
            .filter((id): id is string => Boolean(id));

          logInfo(`   Found ${ids.length} objects to delete`);

          // Step 2: Delete each object
          let deletedCount = 0;
          for (const id of ids) {
            try {
              const delRes = await fetch(`${weaviateUrl}/v1/objects/${collection_name}/${id}`, {
                method: "DELETE",
              });
              if (delRes.ok || delRes.status === 204) deletedCount++;
            } catch (e) {
              console.warn(`   ⚠ Failed to delete object ${id}:`, (e as Error).message);
            }
          }

          logInfo(`   Deleted ${deletedCount}/${ids.length} objects`);

          // Step 3: Update Collection metadata_json — remove source_filename from source_files
          try {
            // Find the Collection registry entry
            const colRes = await fetch(`${weaviateUrl}/v1/graphql`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                query: `{
                Get {
                  Collection(
                    where: { path: ["weaviate_collection_name"], operator: Equal, valueString: "${collection_name}" }
                    limit: 1
                  ) {
                    metadata_json record_count
                    _additional { id }
                  }
                }
              }`,
              }),
            });

            if (colRes.ok) {
              const colData = await colRes.json();
              const colObj = colData?.data?.Get?.Collection?.[0];
              if (colObj?._additional?.id) {
                let meta: Record<string, unknown> = {};
                try {
                  meta = JSON.parse(colObj.metadata_json || "{}");
                } catch {
                  /* non-fatal */
                }
                const sourceFiles = ((meta.source_files as string[]) ?? []).filter(
                  (f: string) => f !== source_filename,
                );
                const oldCount = (meta.record_count as number) ?? colObj.record_count ?? 0;
                meta.source_files = sourceFiles;
                meta.record_count = Math.max(0, oldCount - deletedCount);

                await weaviateService.updateCollectionMetadataJson(
                  collection_name,
                  JSON.stringify(meta),
                );

                // Also update the record_count property on the Collection object
                await fetch(`${weaviateUrl}/v1/objects/Collection/${colObj._additional.id}`, {
                  method: "PATCH",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({
                    properties: {
                      record_count: Math.max(0, (colObj.record_count ?? 0) - deletedCount),
                      updated_at: new Date().toISOString(),
                    },
                  }),
                });

                logInfo(
                  `   Updated metadata: removed "${source_filename}", new record_count=${meta.record_count}`,
                );
              }
            }
          } catch (metaErr) {
            console.warn("   ⚠ Failed to update metadata:", (metaErr as Error).message);
          }

          return { success: true, deleted_count: deletedCount, filename: source_filename };
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          console.error("❌ Error deleting file records:", msg);
          set.status = STATUS_BY_CODE.internal;
          return { success: false, error: msg, deleted_count: 0 };
        }
      })
  );
}

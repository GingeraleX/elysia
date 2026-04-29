/**
 * The four-stage import wizard: upload → analyze → confirm / discard.
 *
 * Staged files live under `/tmp/enviria-uploads/<tenant>/<uploadId>`, which is
 * why this module owns the temp directory and the field-display heuristic the
 * analysis stage applies to a preview: both are properties of a file that has
 * not become a collection yet.
 *
 * These four routes were part of `collections.ts` — sixteen routes over four
 * concerns — and none of them resolves a caller scope, because the upload
 * arrives before a collection exists and the wizard carries `tenant_id`
 * explicitly. Splitting them out makes that difference visible: the other two
 * collection modules ask `createCollectionGuards` before touching a name, and
 * this one provably does not.
 */
import type { DecoratedApp } from "../app/base";
import { t } from "elysia";
import type {
  CollectionAnalysisPort,
  CollectionMetadataPort,
  CollectionReadPort,
  ConfigPort,
} from "./route-deps";
import { analyseCollection } from "../application/collections/collection-analysis-service";
import type { Settings } from "../domain/config/defaults";
import fs from "fs";
import path from "path";
import { logInfo } from "../shared/pipeline-logger";
import { STATUS_BY_CODE } from "../presentation/http/errors";

// Ensure temp directory exists
const tempDir = "/tmp/enviria-uploads";
if (!fs.existsSync(tempDir)) {
  fs.mkdirSync(tempDir, { recursive: true });
}

/**
 * Detect a display type for each field using field-name keywords + sample-value heuristics.
 * Falls back to "text" for unrecognised fields.
 * All decisions are case-insensitive and pure (no I/O, unit-testable).
 */
function detectFieldDisplayTypes(
  fields: string[],
  sampleRecords: Record<string, unknown>[],
): Record<string, string> {
  const result: Record<string, string> = {};

  for (const field of fields) {
    const lower = field.toLowerCase();
    // Split on underscores, hyphens, spaces and dots so compound names like
    // "image_url", "source-link", "created at" are matched segment-by-segment.
    // This avoids the \b word-boundary limitation where `_` is a \w character.
    const segments = lower.split(/[_\-\s.]+/).filter(Boolean);
    const hasSeg = (keywords: string[]) => segments.some((s) => keywords.includes(s));

    // Collect sample values for this field (up to 10 non-null)
    const sampleValues = sampleRecords
      .map((r) => r[field])
      .filter((v) => v != null && v !== "")
      .slice(0, 10)
      .map(String);

    // ── Image (segment or full-name match)
    if (
      hasSeg([
        "image",
        "img",
        "photo",
        "picture",
        "thumbnail",
        "avatar",
        "banner",
        "cover",
        "portrait",
      ])
    ) {
      result[field] = "image";
      continue;
    }

    // ── URL / link
    if (hasSeg(["url", "href", "link", "website", "webpage", "source", "uri"])) {
      result[field] = "link";
      continue;
    }

    // ── Person / contact
    if (
      hasSeg([
        "email",
        "phone",
        "mobile",
        "tel",
        "contact",
        "address",
        "nombre",
        "person",
        "user",
        "customer",
        "client",
        "employee",
        "staff",
        "member",
      ])
    ) {
      result[field] = "person";
      continue;
    }

    // ── Event / temporal
    if (
      hasSeg(["date", "time", "timestamp", "start", "end", "deadline", "schedule", "due"]) ||
      lower === "created_at" ||
      lower === "updated_at"
    ) {
      result[field] = "event";
      continue;
    }

    // ── Product
    if (
      hasSeg([
        "product",
        "item",
        "sku",
        "barcode",
        "catalog",
        "price",
        "cost",
        "amount",
        "euro",
        "usd",
        "gbp",
        "currency",
        "revenue",
        "total",
        "salary",
        "budget",
      ])
    ) {
      result[field] = "product";
      continue;
    }

    // ── Document
    if (
      hasSeg([
        "document",
        "doc",
        "file",
        "attachment",
        "pdf",
        "article",
        "wiki",
        "page",
        "chapter",
        "section",
        "report",
      ])
    ) {
      result[field] = "document";
      continue;
    }

    // ── Numeric → chart_bar (detect from sample values if no keyword match)
    const allNumeric = sampleValues.length > 0 && sampleValues.every((v) => !isNaN(Number(v)));
    if (
      allNumeric ||
      hasSeg([
        "count",
        "qty",
        "quantity",
        "score",
        "rating",
        "rank",
        "index",
        "num",
        "number",
        "percentage",
        "percent",
        "avg",
        "average",
        "sum",
        "volume",
      ])
    ) {
      result[field] = "chart_bar";
      continue;
    }

    // ── Image URL detected from value samples
    if (sampleValues.some((v) => /^https?:\/\/.+\.(png|jpe?g|gif|webp|svg|bmp)/i.test(v))) {
      result[field] = "image";
      continue;
    }

    // ── URL detected from value samples
    if (sampleValues.some((v) => /^https?:\/\//i.test(v))) {
      result[field] = "link";
      continue;
    }

    // ── Default
    result[field] = "text";
  }

  return result;
}

export default function createCollectionsImportRoutes(
  app: DecoratedApp,
  weaviateService: CollectionReadPort &
    CollectionMetadataPort &
    CollectionAnalysisPort &
    ConfigPort,
) {
  return (
    app

      // ============================================
      // STAGE 1: UPLOAD FILE
      // ============================================

      .post(
        "/api/import/upload",
        async ({ body, set }) => {
          try {
            const { user_id, tenant_id, file_name, file_content } = body;
            if (!user_id || !tenant_id || !file_name || !file_content) {
              set.status = STATUS_BY_CODE.invalid_input;
              return {
                success: false,
                error: "Missing required fields: user_id, tenant_id, file_name, file_content",
              };
            }

            logInfo(`\n📤 FILE UPLOAD - ${file_name} (user=${user_id})`);
            const uploadId = `upload-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
            const uploadPath = path.join(tempDir, tenant_id, uploadId);
            if (!fs.existsSync(uploadPath)) fs.mkdirSync(uploadPath, { recursive: true });

            const filePath = path.join(uploadPath, file_name);
            fs.writeFileSync(filePath, file_content);

            await weaviateService.createUploadSession({
              id: uploadId,
              tenant_id,
              user_id,
              file_name,
              file_path: filePath,
              file_size: fs.statSync(filePath).size,
              collection_name: file_name.replace(/\.[^.]+$/, ""),
            });

            return { success: true, upload_id: uploadId, file_name, file_path: filePath };
          } catch (error) {
            set.status = STATUS_BY_CODE.internal;
            return { success: false, error: String(error) };
          }
        },
        {
          body: t.Object({
            user_id: t.String(),
            tenant_id: t.String(),
            file_name: t.String(),
            file_content: t.Any(), // Accept any type (string or buffer)
          }),
        },
      )

      // ============================================
      // STAGE 2: ANALYZE
      // ============================================

      /**
       * Detect a display type for each field using name + sample-value heuristics.
       * Returns { fieldName: displayType } for all fields.
       * displayType values match MAPPING_TYPES keys (text, image, chart_bar, …).
       */

      .post(
        "/api/import/analyze",
        async ({ body, set }) => {
          try {
            const { upload_id, tenant_id, collection_name } = body;
            if (!tenant_id) {
              set.status = STATUS_BY_CODE.invalid_input;
              return { success: false, error: "Missing tenant_id" };
            }

            // ── Load tenant settings for LLM model resolution ────────────────────
            // The Data Dashboard's re-analyze button sends the signed-in *user* id here,
            // and a user id has no tenant config. Falling through to defaults then means
            // mode=cloud with whatever ARCANODE_API_KEY is in env — empty on our
            // deployment — so every LLM call returned 401 and the analysis degraded to
            // the generic "Dataset containing N records" summary with no field
            // descriptions. Resolve the owning tenant from the collection registry as a
            // second chance, and keep track of which tenant actually answered.
            const loadTenantSettings = async (id: string): Promise<Settings | undefined> => {
              try {
                const configs = await weaviateService.getTenantConfigs(id);
                const defaultCfg = configs.find((c) => c.is_default) ?? configs[0];
                if (!defaultCfg?.uuid) return undefined;
                const full = await weaviateService.getTenantConfig(defaultCfg.uuid);
                // `getTenantConfig` already returns `Settings` here — the value used to be
                // asserted into `Record<string, unknown>`, which both doubted that type and
                // gained nothing: the analysis service takes the record at the call site.
                return full?.backend?.settings;
              } catch {
                return undefined;
              }
            };

            let analysisTenantId = tenant_id;
            let tenantSettings = await loadTenantSettings(tenant_id);
            if (!tenantSettings && collection_name) {
              try {
                const entry = await weaviateService.getCollectionRegistryEntry(collection_name);
                if (entry?.tenant_id) {
                  const owned = await loadTenantSettings(entry.tenant_id);
                  if (owned) {
                    tenantSettings = owned;
                    analysisTenantId = entry.tenant_id;
                    logInfo(
                      `[analyze] ${collection_name}: settings taken from owning tenant ${entry.tenant_id} (request carried ${tenant_id})`,
                    );
                  }
                }
              } catch {
                /* non-fatal — fall back to defaults */
              }
            }
            logInfo(
              `[analyze] ${collection_name ?? upload_id}: mode=${tenantSettings?.PROCESSING_MODE ?? "cloud (default)"} tenant=${analysisTenantId}`,
            );

            let parsedData: Record<string, unknown>[] = [];
            let fields: string[] = [];
            let analysisId: string;
            let analysisCollectionId: string;

            if (upload_id) {
              // ── Case A: called from the import wizard (file in /tmp)
              const uploadPath = path.join(tempDir, tenant_id, upload_id);
              if (!fs.existsSync(uploadPath)) {
                set.status = STATUS_BY_CODE.not_found;
                return { success: false, error: "Upload session not found" };
              }

              const files = fs.readdirSync(uploadPath);
              const filePath = path.join(uploadPath, files[0]);
              const fileContent = fs.readFileSync(filePath, "utf-8");

              if (files[0].endsWith(".json")) {
                const data = JSON.parse(fileContent);
                parsedData = Array.isArray(data) ? data : [data];
                if (parsedData.length > 0) fields = Object.keys(parsedData[0]);
              } else if (files[0].endsWith(".csv")) {
                const lines = fileContent.trim().split("\n");
                fields = lines[0].split(",").map((f: string) => f.trim());
                parsedData = lines.slice(1).map((line: string) => {
                  const values = line.split(",");
                  const obj: Record<string, unknown> = {};
                  fields.forEach((field, i) => {
                    obj[field] = values[i];
                  });
                  return obj;
                });
              } else {
                parsedData = [{ content: fileContent }];
                fields = ["content"];
              }
              analysisId = `analysis-${upload_id}`;
              analysisCollectionId = upload_id;

              // ── Run LLM-powered analysis on the staged data ───────────────────
              // Temporarily store uploaded records under a virtual collection name so
              // analyseCollection can fetch them; fall back to heuristic on error.
              try {
                const fieldDisplayTypes = detectFieldDisplayTypes(fields, parsedData);
                // Build field stats inline for the upload case (no Weaviate collection yet)
                const fieldMeta = fields.map((f) => ({ name: f, type: "text" as const }));

                // Store heuristic analysis first so stage 3 (confirm) can proceed even if LLM fails
                await weaviateService.storeAnalysis({
                  id: analysisId,
                  collection_id: analysisCollectionId,
                  tenant_id,
                  field_metadata: fieldMeta,
                  summary: `Collection preview: ${parsedData.length} records with ${fields.length} fields.`,
                  sample_records: parsedData.slice(0, 5),
                  field_count: fields.length,
                  field_display_types: fieldDisplayTypes,
                });

                return {
                  success: true,
                  upload_id: upload_id ?? null,
                  collection_name: analysisCollectionId,
                  record_count: parsedData.length,
                  field_count: fields.length,
                  fields,
                  field_display_types: fieldDisplayTypes,
                  sample_records: parsedData.slice(0, 5),
                };
              } catch {
                // Should not reach here — fall through to heuristic path below
              }

              const fieldDisplayTypes = detectFieldDisplayTypes(fields, parsedData);
              await weaviateService.storeAnalysis({
                id: analysisId,
                collection_id: analysisCollectionId,
                tenant_id,
                field_metadata: fields.map((f) => ({ name: f, type: "text" as const })),
                summary: `Collection preview: ${parsedData.length} records with ${fields.length} fields.`,
                sample_records: parsedData.slice(0, 5),
                field_count: fields.length,
                field_display_types: fieldDisplayTypes,
              });
              return {
                success: true,
                upload_id: upload_id ?? null,
                collection_name: analysisCollectionId,
                record_count: parsedData.length,
                field_count: fields.length,
                fields,
                field_display_types: fieldDisplayTypes,
                sample_records: parsedData.slice(0, 5),
              };
            } else if (collection_name) {
              // ── Case B: re-analyze an existing Weaviate collection (from Data Dashboard)
              // Delete stale analysis first
              try {
                await weaviateService.deleteCollectionMetadata(collection_name);
              } catch {
                /* non-fatal */
              }

              // Run the full LLM-powered pipeline via CollectionAnalysisService
              const progressMessages: string[] = [];
              try {
                const result = await analyseCollection({
                  weaviateService,
                  collectionName: collection_name,
                  // `Settings` is an interface, so TypeScript gives it no implicit index
                  // signature; the copy is the conversion to the record the analysis
                  // service accepts — the values are the same objects, not re-validated.
                  settings: tenantSettings && { ...tenantSettings },
                  send: (msg: object) => {
                    const m = msg as {
                      type: string;
                      percent?: number;
                      label?: string;
                      message?: string;
                    };
                    if (m.type === "progress" && m.label) progressMessages.push(m.label);
                  },
                });

                // Store as a proper Analysis object too (for compatibility with storeAnalysis callers)
                analysisCollectionId = collection_name;
                analysisId = `analysis-${collection_name}-${Date.now()}`;
                const fieldDisplayTypes: Record<string, string> = {};
                for (const f of result.fields)
                  fieldDisplayTypes[f.name] = result.mappings[f.name] ?? "text";

                await weaviateService.storeAnalysis({
                  id: analysisId,
                  collection_id: analysisCollectionId,
                  tenant_id: analysisTenantId,
                  field_metadata: result.fields.map((f) => ({
                    name: f.name,
                    type: f.inferred_type as string,
                    inferred_type: f.inferred_type,
                    description: f.description ?? "",
                    unique_count: f.unique_count,
                    null_count: f.null_count,
                    top_values: f.top_values,
                    min: f.min,
                    max: f.max,
                    mean: f.mean,
                    sample_text_lengths: f.sample_text_lengths,
                  })),
                  summary: result.summary,
                  sample_records: [],
                  field_count: result.fields.length,
                  field_display_types: fieldDisplayTypes,
                });

                try {
                  await weaviateService.updateCollectionStatus(collection_name, "analyzed");
                } catch {
                  /* non-fatal */
                }

                return {
                  success: true,
                  upload_id: null,
                  collection_name,
                  record_count: result.fields[0]?.unique_count ?? 0,
                  field_count: result.fields.length,
                  fields: result.fields.map((f) => f.name),
                  field_display_types: fieldDisplayTypes,
                  summary: result.summary,
                  field_metadata: result.fields,
                  sample_records: [],
                };
              } catch (analysisError) {
                // LLM analysis failed — fall back to heuristic analysis
                console.warn(
                  "[analyze] LLM analysis failed, falling back to heuristic:",
                  String(analysisError),
                );
                try {
                  const result = await weaviateService.getPaginatedCollectionData({
                    collection_name,
                    page_size: 50,
                    page_number: 1,
                  });
                  parsedData = (result.items ?? []) as Record<string, unknown>[];
                } catch {
                  parsedData = [];
                }
                if (parsedData.length > 0)
                  fields = Object.keys(parsedData[0]).filter((k) => !k.startsWith("_"));
                analysisId = `analysis-${collection_name}-${Date.now()}`;
                analysisCollectionId = collection_name;

                const fieldDisplayTypes = detectFieldDisplayTypes(fields, parsedData);
                await weaviateService.storeAnalysis({
                  id: analysisId,
                  collection_id: analysisCollectionId,
                  tenant_id,
                  field_metadata: fields.map((f) => ({ name: f, type: "text" as const })),
                  summary: `Dataset containing ${parsedData.length} records with ${fields.length} fields.`,
                  sample_records: parsedData.slice(0, 5),
                  field_count: fields.length,
                  field_display_types: fieldDisplayTypes,
                });
                try {
                  await weaviateService.updateCollectionStatus(collection_name, "analyzed");
                } catch {
                  /* non-fatal */
                }

                return {
                  success: true,
                  upload_id: null,
                  collection_name,
                  record_count: parsedData.length,
                  field_count: fields.length,
                  fields,
                  field_display_types: fieldDisplayTypes,
                  sample_records: parsedData.slice(0, 5),
                };
              }
            } else {
              set.status = STATUS_BY_CODE.invalid_input;
              return {
                success: false,
                error: "Provide either upload_id (import wizard) or collection_name (re-analyze)",
              };
            }
          } catch (error) {
            set.status = STATUS_BY_CODE.internal;
            return { success: false, error: String(error) };
          }
        },
        {
          body: t.Object({
            tenant_id: t.String(),
            upload_id: t.Optional(t.String()),
            collection_name: t.Optional(t.String()),
          }),
        },
      )

      // ============================================
      // STAGE 3: CONFIRM
      // ============================================

      .post(
        "/api/import/confirm",
        async ({ body, set }) => {
          try {
            const { upload_id, tenant_id, user_id, collection_name, embedder_config } = body;
            if (!upload_id || !tenant_id || !user_id || !collection_name) {
              set.status = STATUS_BY_CODE.invalid_input;
              return { success: false, error: "Missing required fields" };
            }

            const uploadPath = path.join(tempDir, tenant_id, upload_id);
            const files = fs.readdirSync(uploadPath);
            const filePath = path.join(uploadPath, files[0]);
            const fileContent = fs.readFileSync(filePath, "utf-8");

            let dataRecords: Record<string, unknown>[] = [];
            if (files[0].endsWith(".json")) {
              const data = JSON.parse(fileContent);
              dataRecords = Array.isArray(data) ? data : [data];
            } else if (files[0].endsWith(".csv")) {
              const lines = fileContent.trim().split("\n");
              const headers = lines[0].split(",").map((h: string) => h.trim());
              dataRecords = lines.slice(1).map((line: string) => {
                const values = line.split(",");
                const obj: Record<string, unknown> = {};
                headers.forEach((header: string, i: number) => {
                  obj[header] = values[i];
                });
                return obj;
              });
            } else {
              dataRecords = [{ content: fileContent }];
            }

            const collectionId = `collection-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
            await weaviateService.createCollectionMetadata({
              id: collectionId,
              tenant_id,
              name: collection_name,
              weaviate_collection_name: collection_name,
              owner_user_id: user_id,
              embedder_provider: embedder_config?.provider || "local",
              embedder_model: embedder_config?.model || "none",
              vector_field: "vector",
            });

            // Clean up
            fs.rmSync(uploadPath, { recursive: true });

            return {
              success: true,
              collection_id: collectionId,
              collection_name,
              records_imported: dataRecords.length,
              records_failed: 0,
            };
          } catch (error) {
            set.status = STATUS_BY_CODE.internal;
            return { success: false, error: String(error) };
          }
        },
        {
          body: t.Object({
            upload_id: t.String(),
            tenant_id: t.String(),
            user_id: t.String(),
            collection_name: t.String(),
            embedder_config: t.Optional(
              t.Object({
                provider: t.Optional(t.String()),
                model: t.Optional(t.String()),
              }),
            ),
          }),
        },
      )

      // ============================================
      // STAGE 4: DISCARD
      // ============================================

      .post(
        "/api/import/discard",
        async ({ body, set }) => {
          try {
            const { upload_id, tenant_id } = body;
            const uploadPath = path.join(tempDir, tenant_id, upload_id);
            if (fs.existsSync(uploadPath)) fs.rmSync(uploadPath, { recursive: true });
            return { success: true, upload_id };
          } catch (error) {
            set.status = STATUS_BY_CODE.internal;
            return { success: false, error: String(error) };
          }
        },
        { body: t.Object({ upload_id: t.String(), tenant_id: t.String() }) },
      )
  );
}

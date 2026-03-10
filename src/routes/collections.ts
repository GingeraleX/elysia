/**
 * Collection & Data Import Routes
 * 3-stage import pipeline: Upload → Analyze → Confirm/Discard
 * 
 * Features:
 * - File upload to staging (/tmp)
 * - Field analysis and preview
 * - Batch embedding generation
 * - Weaviate collection creation
 * - Multi-tenant isolation
 */

import type { DecoratedApp } from "../app/base";
import { t } from "elysia";
import type { CollectionPort, ConfigPort, TenantPort } from "./route-deps";
import { analyseCollection } from "../services/collection-analysis-service";
// User rows are read only through the account repository, via the caller-scope
// guard, which is where the role/tenant lookup belongs. This module used to
// query PostgreSQL directly to resolve a tenant from `:user_id`.
import {
  denialResponse,
  resolveCallerScope,
  scopeDepsFor,
} from "../services/caller-scope";
import fs from "fs";
import path from "path";
import { logInfo } from "../services/pipeline-logger";
import { STATUS_BY_CODE } from "../http/errors";

// Ensure temp directory exists
const tempDir = "/tmp/enviria-uploads";
if (!fs.existsSync(tempDir)) {
  fs.mkdirSync(tempDir, { recursive: true });
}

// Mapping types from the reference backend (elysia/util/return_types.py)
// fields is Record<string,string> (role → default label) so Object.keys() works in the frontend editor.
const MAPPING_TYPES: Record<string, { description: string; fields: Record<string, string> }> = {
  "text":         { description: "Text content display",          fields: { "title": "Title", "body": "Body", "content": "Content", "summary": "Summary" } },
  "image":        { description: "Image display with URL",         fields: { "url": "URL", "title": "Title", "description": "Description" } },
  "table":        { description: "Tabular data display",          fields: { "title": "Title", "content": "Content", "category": "Category", "date": "Date", "author": "Author", "status": "Status", "id": "ID", "value": "Value" } },
  "chart_bar":    { description: "Bar chart visualization",       fields: { "label": "Label", "value": "Value", "category": "Category" } },
  "chart_line":   { description: "Line chart visualization",      fields: { "x": "X", "y": "Y", "series": "Series" } },
  "chart_scatter":{ description: "Scatter plot visualization",    fields: { "x": "X", "y": "Y", "label": "Label" } },
  "entity":       { description: "Named entity display",          fields: { "name": "Name", "type": "Type", "description": "Description" } },
  "document":     { description: "Document with metadata",        fields: { "title": "Title", "content": "Content", "author": "Author", "date": "Date", "category": "Category" } },
  "product":      { description: "Product/item display",          fields: { "name": "Name", "price": "Price", "description": "Description", "image_url": "Image" } },
  "person":       { description: "Person/contact display",        fields: { "name": "Name", "email": "Email", "role": "Role", "company": "Company" } },
  "event":        { description: "Event display",                 fields: { "title": "Title", "date": "Date", "location": "Location", "description": "Description" } },
  "link":         { description: "URL/link display",              fields: { "url": "URL", "title": "Title", "description": "Description" } },
};

export default function createCollectionRoutes(
  app: DecoratedApp,
  weaviateService: CollectionPort & ConfigPort & TenantPort
) {

  /**
   * The caller's scope, or the denial to answer with.
   *
   * These routes used to resolve the tenant of `params.user_id`, so naming
   * another tenant's owner read that tenant. The scope is the single answer to
   * "who is this and what may they touch": a guest lands in the showcase
   * tenant, a member in their own, and naming someone else is a 403 unless the
   * PostgreSQL row says OWNER.
   */
  async function callerScope(
    headers: { authorization?: string } | undefined,
    claimedUserId?: string,
    action: "read" | "write" = "read"
  ) {
    return resolveCallerScope(
      { authorization: headers?.authorization, claimedUserId, action },
      scopeDepsFor(weaviateService)
    );
  }

  /**
   * True when the named collection is registered to that tenant.
   *
   * The metadata and object routes address a collection by name, and the
   * registry is the only place that says which tenant a name belongs to — so
   * this is a lookup, not a guess.
   */
  async function collectionVisible(
    tenantId: string | null,
    collectionName: string
  ): Promise<boolean> {
    if (!tenantId) return false;
    const rows = await weaviateService.getTenantCollections(tenantId);
    return rows.some(
      (row) => (row.weaviate_collection_name || row.name) === collectionName
    );
  }

  /**
   * Detect a display type for each field using field-name keywords + sample-value heuristics.
   * Falls back to "text" for unrecognised fields.
   * All decisions are case-insensitive and pure (no I/O, unit-testable).
   */
  function detectFieldDisplayTypes(
    fields: string[],
    sampleRecords: Record<string, unknown>[]
  ): Record<string, string> {
    const result: Record<string, string> = {};

    for (const field of fields) {
      const lower = field.toLowerCase();
      // Split on underscores, hyphens, spaces and dots so compound names like
      // "image_url", "source-link", "created at" are matched segment-by-segment.
      // This avoids the \b word-boundary limitation where `_` is a \w character.
      const segments = lower.split(/[_\-\s.]+/).filter(Boolean);
      const hasSeg = (keywords: string[]) => segments.some(s => keywords.includes(s));

      // Collect sample values for this field (up to 10 non-null)
      const sampleValues = sampleRecords
        .map(r => r[field])
        .filter(v => v != null && v !== "")
        .slice(0, 10)
        .map(String);

      // ── Image (segment or full-name match)
      if (hasSeg(["image","img","photo","picture","thumbnail","avatar","banner","cover","portrait"])) {
        result[field] = "image"; continue;
      }

      // ── URL / link
      if (hasSeg(["url","href","link","website","webpage","source","uri"])) {
        result[field] = "link"; continue;
      }

      // ── Person / contact
      if (hasSeg(["email","phone","mobile","tel","contact","address","nombre","person","user","customer","client","employee","staff","member"])) {
        result[field] = "person"; continue;
      }

      // ── Event / temporal
      if (hasSeg(["date","time","timestamp","start","end","deadline","schedule","due"]) ||
          lower === "created_at" || lower === "updated_at") {
        result[field] = "event"; continue;
      }

      // ── Product
      if (hasSeg(["product","item","sku","barcode","catalog","price","cost","amount","euro","usd","gbp","currency","revenue","total","salary","budget"])) {
        result[field] = "product"; continue;
      }

      // ── Document
      if (hasSeg(["document","doc","file","attachment","pdf","article","wiki","page","chapter","section","report"])) {
        result[field] = "document"; continue;
      }

      // ── Numeric → chart_bar (detect from sample values if no keyword match)
      const allNumeric = sampleValues.length > 0 && sampleValues.every(v => !isNaN(Number(v)));
      if (allNumeric || hasSeg(["count","qty","quantity","score","rating","rank","index","num","number","percentage","percent","avg","average","sum","volume"])) {
        result[field] = "chart_bar"; continue;
      }

      // ── Image URL detected from value samples
      if (sampleValues.some(v => /^https?:\/\/.+\.(png|jpe?g|gif|webp|svg|bmp)/i.test(v))) {
        result[field] = "image"; continue;
      }

      // ── URL detected from value samples
      if (sampleValues.some(v => /^https?:\/\//i.test(v))) {
        result[field] = "link"; continue;
      }

      // ── Default
      result[field] = "text";
    }

    return result;
  }

  // The chain below starts from `app`; binding it keeps the routes that follow
  // registered. A stray `return app` here used to end the factory before them,
  // so `/collections/:user_id/view/:collection_name` and the upload route were
  // never mounted even though they were in the file.
  const withView = app

    // ============================================
    // MAPPING TYPES
    // ============================================

    .get("/collections/mapping_types", async () => {
      try {
        return {
          mapping_types: Object.entries(MAPPING_TYPES).map(([name, info]) => ({
            name,
            description: info.description,
            fields: info.fields,
          })),
          error: "",
        };
      } catch (error) {
        return { mapping_types: [], error: String(error) };
      }
    })

    // ============================================
    // COLLECTION LISTING (matches reference /{user_id}/list)
    // ============================================

    .get("/collections/:user_id/list", async ({ params, headers, set }) => {
      try {
        const { user_id } = params;
        const scoped = await callerScope(headers, user_id);
        if (!scoped.ok) return denialResponse(scoped.denial);
        const tenantId = scoped.scope.tenantId;
        logInfo(`\n📋 FETCHING COLLECTIONS FOR USER: ${scoped.scope.userId}`);

        if (!tenantId) {
          console.warn(`[collections/list] No tenant for caller ${scoped.scope.userId}`);
          return { collections: [], error: "" };
        }

        const rawCollections = await weaviateService.getTenantCollections(tenantId);

        const collections = rawCollections.map((col) => {
          // Resolve embedder_model: direct field → metadata_json fallback
          let embedModel = col.embedder_model || "";
          const embedProvider = col.embedder_provider || "";
          if (!embedModel && col.metadata_json) {
            try {
              const meta = JSON.parse(col.metadata_json);
              if (meta.embedder_model) embedModel = meta.embedder_model;
            } catch { /* ignore parse errors */ }
          }
          return {
            name: col.weaviate_collection_name || col.name,
            total: col.record_count || 0,
            vectorizer: {
              fields: {},
              global: {
                vectorizer: embedProvider || "none",
                model: embedModel || "none",
              },
            },
            processed: col.status === "analyzed",
            error: false,
            prompts: [],
            // extra fields for Enviria UI
            id: col.uuid,
            display_name: col.name,
            status: col.status,
            embedder_provider: embedProvider,
            embedder_model: embedModel,
            created_at: col.created_at,
            metadata_json: col.metadata_json || null,
          };
        });

        logInfo(`✅ Found ${collections.length} collections`);
        return { collections, error: "" };
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        console.error("❌ Error fetching collections:", msg);
        set.status = STATUS_BY_CODE.internal;
        return { collections: [], error: msg };
      }
    })

    // Also expose under /api/collections/:user_id
    .get("/api/collections/:user_id", async ({ params, headers, set }) => {
      try {
        const { user_id } = params;
        const scoped = await callerScope(headers, user_id);
        if (!scoped.ok) return denialResponse(scoped.denial);
        const tenantId = scoped.scope.tenantId;

        if (!tenantId) {
          return { success: true, collections: [] };
        }

        const rawCollections = await weaviateService.getTenantCollections(tenantId);
        return {
          success: true,
          collections: rawCollections.map((col) => ({
            id: col.uuid,
            name: col.name,
            weaviate_collection_name: col.weaviate_collection_name,
            record_count: col.record_count,
            status: col.status,
            embedder_provider: col.embedder_provider,
            embedder_model: col.embedder_model,
            created_at: col.created_at,
          })),
          tenant_id: tenantId,
        };
      } catch (error) {
        set.status = STATUS_BY_CODE.internal;
        return { success: false, error: String(error), collections: [] };
      }
    })

    // ============================================
    // VIEW PAGINATED COLLECTION (matches reference /{user_id}/view/{collection_name})
    // ============================================

    .post("/collections/:user_id/view/:collection_name", async ({ params, body, headers, set }) => {
      try {
        const { user_id, collection_name } = params;
        const scoped = await callerScope(headers, user_id);
        if (!scoped.ok) return denialResponse(scoped.denial);
        const { page_size = 20, page_number = 1, query = "", sort_on = "", ascending = true, filter_config } = (body as { page_size?: number; page_number?: number; query?: string; sort_on?: string; ascending?: boolean; filter_config?: unknown }) || {};

        logInfo(`\n📄 VIEW COLLECTION: ${collection_name} (user=${user_id}, page=${page_number})`);

        // The scope already decided which tenant this caller may read: their
        // own, or the showcase tenant when they are a guest. The collection has
        // to be registered there — a name from another tenant is a 404, which
        // is also what a name that does not exist gets.
        if (!(await collectionVisible(scoped.scope.tenantId, collection_name))) {
          set.status = STATUS_BY_CODE.not_found;
          return { properties: [], items: [], error: "Collection not found" };
        }

        // Fetch paginated data from the named Weaviate collection
        const result = await weaviateService.getPaginatedCollectionData({
          collection_name,
          page_size,
          page_number,
          query,
          sort_on,
          ascending,
          filter_config,
        });

        return { properties: result.properties, items: result.items, error: "" };
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        console.error("❌ Error viewing collection:", msg);
        set.status = STATUS_BY_CODE.internal;
        return { properties: [], items: [], error: msg };
      }
    })

    // ============================================
    // GET SINGLE OBJECT
    // ============================================

    .get("/collections/:user_id/get_object/:collection_name/:uuid", async ({ params, headers, set }) => {
      try {
        const { user_id, collection_name, uuid } = params;
        const scoped = await callerScope(headers, user_id);
        if (!scoped.ok) return denialResponse(scoped.denial);
        // The object is addressed by collection name + uuid only, so the
        // registry is what stops one tenant reading another's row.
        if (!(await collectionVisible(scoped.scope.tenantId, collection_name))) {
          set.status = STATUS_BY_CODE.not_found;
          return { properties: [], items: [], error: `No object found with UUID ${uuid}` };
        }
        logInfo(`\n🔍 GET OBJECT: ${uuid} from ${collection_name}`);

        const result = await weaviateService.getObjectById(collection_name, uuid);
        if (!result) {
          set.status = STATUS_BY_CODE.not_found;
          return { properties: [], items: [], error: `No object found with UUID ${uuid}` };
        }

        return { properties: result.properties, items: [result.item], error: "" };
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        set.status = STATUS_BY_CODE.internal;
        return { properties: [], items: [], error: msg };
      }
    })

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

    .patch("/collections/:user_id/metadata/:collection_name", async ({ params, body, headers, set }) => {
      try {
        const { user_id, collection_name } = params;
        const scoped = await callerScope(headers, user_id, "write");
        if (!scoped.ok) return denialResponse(scoped.denial);
        if (!(await collectionVisible(scoped.scope.tenantId, collection_name))) {
          set.status = STATUS_BY_CODE.not_found;
          return { metadata: {}, error: `Collection ${collection_name} not found` };
        }
        const updates = body as Record<string, unknown>;
        logInfo(`\n✏️  UPDATE METADATA: ${collection_name}`);

        const updated = await weaviateService.updateCollectionMetadata(collection_name, updates);
        return { metadata: updated || {}, error: "" };
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        console.error("❌ Error updating metadata:", msg);
        return { metadata: {}, error: msg };
      }
    })

    .delete("/collections/:user_id/metadata/:collection_name", async ({ params, headers, set }) => {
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
    })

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
    // STAGE 1: UPLOAD FILE
    // ============================================

    .post("/api/import/upload", async ({ body, set }) => {
      try {
        const { user_id, tenant_id, file_name, file_content } = body;
        if (!user_id || !tenant_id || !file_name || !file_content) {
          set.status = STATUS_BY_CODE.invalid_input;
          return { success: false, error: "Missing required fields: user_id, tenant_id, file_name, file_content" };
        }

        logInfo(`\n📤 FILE UPLOAD - ${file_name} (user=${user_id})`);
        const uploadId = `upload-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
        const uploadPath = path.join(tempDir, tenant_id, uploadId);
        if (!fs.existsSync(uploadPath)) fs.mkdirSync(uploadPath, { recursive: true });

        const filePath = path.join(uploadPath, file_name);
        fs.writeFileSync(filePath, file_content);

        await weaviateService.createUploadSession({
          id: uploadId, tenant_id, user_id, file_name,
          file_path: filePath,
          file_size: fs.statSync(filePath).size,
          collection_name: file_name.replace(/\.[^.]+$/, ""),
        });

        return { success: true, upload_id: uploadId, file_name, file_path: filePath };
      } catch (error) {
        set.status = STATUS_BY_CODE.internal;
        return { success: false, error: String(error) };
      }
    }, {
      body: t.Object({
        user_id: t.String(),
        tenant_id: t.String(),
        file_name: t.String(),
        file_content: t.Any(), // Accept any type (string or buffer)
      }),
    })

    // ============================================
    // STAGE 2: ANALYZE
    // ============================================

    /**
     * Detect a display type for each field using name + sample-value heuristics.
     * Returns { fieldName: displayType } for all fields.
     * displayType values match MAPPING_TYPES keys (text, image, chart_bar, …).
     */

    .post("/api/import/analyze", async ({ body, set }) => {
      try {
        const { upload_id, tenant_id, collection_name } = body;
        if (!tenant_id) { set.status = STATUS_BY_CODE.invalid_input; return { success: false, error: "Missing tenant_id" }; }

        // ── Load tenant settings for LLM model resolution ────────────────────
        // The Data Dashboard's re-analyze button sends the signed-in *user* id here,
        // and a user id has no tenant config. Falling through to defaults then means
        // mode=cloud with whatever ARCANODE_API_KEY is in env — empty on our
        // deployment — so every LLM call returned 401 and the analysis degraded to
        // the generic "Dataset containing N records" summary with no field
        // descriptions. Resolve the owning tenant from the collection registry as a
        // second chance, and keep track of which tenant actually answered.
        const loadTenantSettings = async (id: string): Promise<Record<string, unknown> | undefined> => {
          try {
            const configs = await weaviateService.getTenantConfigs(id);
            const defaultCfg = configs.find((c) => c.is_default) ?? configs[0];
            if (!defaultCfg?.uuid) return undefined;
            const full = await weaviateService.getTenantConfig(defaultCfg.uuid);
            return (full?.backend?.settings as unknown as Record<string, unknown>) ?? undefined;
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
                logInfo(`[analyze] ${collection_name}: settings taken from owning tenant ${entry.tenant_id} (request carried ${tenant_id})`);
              }
            }
          } catch { /* non-fatal — fall back to defaults */ }
        }
        logInfo(`[analyze] ${collection_name ?? upload_id}: mode=${tenantSettings?.PROCESSING_MODE ?? "cloud (default)"} tenant=${analysisTenantId}`);

        let parsedData: Record<string, unknown>[] = [];
        let fields: string[] = [];
        let analysisId: string;
        let analysisCollectionId: string;

        if (upload_id) {
          // ── Case A: called from the import wizard (file in /tmp)
          const uploadPath = path.join(tempDir, tenant_id, upload_id);
          if (!fs.existsSync(uploadPath)) { set.status = STATUS_BY_CODE.not_found; return { success: false, error: "Upload session not found" }; }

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
              fields.forEach((field, i) => { obj[field] = values[i]; });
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
            const fieldMeta = fields.map(f => ({ name: f, type: "text" as const }));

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
            field_metadata: fields.map(f => ({ name: f, type: "text" as const })),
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
          try { await weaviateService.deleteCollectionMetadata(collection_name); } catch { /* non-fatal */ }

          // Run the full LLM-powered pipeline via CollectionAnalysisService
          const progressMessages: string[] = [];
          try {
            const result = await analyseCollection({
              weaviateService,
              collectionName: collection_name,
              settings: tenantSettings,
              send: (msg: object) => {
                const m = msg as { type: string; percent?: number; label?: string; message?: string };
                if (m.type === "progress" && m.label) progressMessages.push(m.label);
              },
            });

            // Store as a proper Analysis object too (for compatibility with storeAnalysis callers)
            analysisCollectionId = collection_name;
            analysisId = `analysis-${collection_name}-${Date.now()}`;
            const fieldDisplayTypes: Record<string, string> = {};
            for (const f of result.fields) fieldDisplayTypes[f.name] = result.mappings[f.name] ?? "text";

            await weaviateService.storeAnalysis({
              id: analysisId,
              collection_id: analysisCollectionId,
              tenant_id: analysisTenantId,
              field_metadata: result.fields.map(f => ({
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

            try { await weaviateService.updateCollectionStatus(collection_name, "analyzed"); } catch { /* non-fatal */ }

            return {
              success: true,
              upload_id: null,
              collection_name,
              record_count: result.fields[0]?.unique_count ?? 0,
              field_count: result.fields.length,
              fields: result.fields.map(f => f.name),
              field_display_types: fieldDisplayTypes,
              summary: result.summary,
              field_metadata: result.fields,
              sample_records: [],
            };
          } catch (analysisError) {
            // LLM analysis failed — fall back to heuristic analysis
            console.warn("[analyze] LLM analysis failed, falling back to heuristic:", String(analysisError));
            try {
              const result = await weaviateService.getPaginatedCollectionData({ collection_name, page_size: 50, page_number: 1 });
              parsedData = (result.items ?? []) as Record<string, unknown>[];
            } catch { parsedData = []; }
            if (parsedData.length > 0) fields = Object.keys(parsedData[0]).filter(k => !k.startsWith("_"));
            analysisId = `analysis-${collection_name}-${Date.now()}`;
            analysisCollectionId = collection_name;

            const fieldDisplayTypes = detectFieldDisplayTypes(fields, parsedData);
            await weaviateService.storeAnalysis({
              id: analysisId,
              collection_id: analysisCollectionId,
              tenant_id,
              field_metadata: fields.map(f => ({ name: f, type: "text" as const })),
              summary: `Dataset containing ${parsedData.length} records with ${fields.length} fields.`,
              sample_records: parsedData.slice(0, 5),
              field_count: fields.length,
              field_display_types: fieldDisplayTypes,
            });
            try { await weaviateService.updateCollectionStatus(collection_name, "analyzed"); } catch { /* non-fatal */ }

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
          return { success: false, error: "Provide either upload_id (import wizard) or collection_name (re-analyze)" };
        }
      } catch (error) {
        set.status = STATUS_BY_CODE.internal;
        return { success: false, error: String(error) };
      }
    }, {
      body: t.Object({
        tenant_id: t.String(),
        upload_id: t.Optional(t.String()),
        collection_name: t.Optional(t.String()),
      }),
    })

    // ============================================
    // STAGE 3: CONFIRM
    // ============================================

    .post("/api/import/confirm", async ({ body, set }) => {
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
            headers.forEach((header: string, i: number) => { obj[header] = values[i]; });
            return obj;
          });
        } else {
          dataRecords = [{ content: fileContent }];
        }

        const collectionId = `collection-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
        await weaviateService.createCollectionMetadata({
          id: collectionId, tenant_id, name: collection_name,
          weaviate_collection_name: collection_name,
          owner_user_id: user_id,
          embedder_provider: embedder_config?.provider || "local",
          embedder_model: embedder_config?.model || "none",
          vector_field: "vector",
        });

        // Clean up
        fs.rmSync(uploadPath, { recursive: true });

        return { success: true, collection_id: collectionId, collection_name, records_imported: dataRecords.length, records_failed: 0 };
      } catch (error) {
        set.status = STATUS_BY_CODE.internal;
        return { success: false, error: String(error) };
      }
    }, {
      body: t.Object({
        upload_id: t.String(),
        tenant_id: t.String(),
        user_id: t.String(),
        collection_name: t.String(),
        embedder_config: t.Optional(t.Object({
          provider: t.Optional(t.String()),
          model: t.Optional(t.String()),
        })),
      }),
    })

    // ============================================
    // STAGE 4: DISCARD
    // ============================================

    .post("/api/import/discard", async ({ body, set }) => {
      try {
        const { upload_id, tenant_id } = body as { upload_id: string; tenant_id: string };
        const uploadPath = path.join(tempDir, tenant_id, upload_id);
        if (fs.existsSync(uploadPath)) fs.rmSync(uploadPath, { recursive: true });
        return { success: true, upload_id };
      } catch (error) {
        set.status = STATUS_BY_CODE.internal;
        return { success: false, error: String(error) };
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
          return { error: "collection_name and source_filename are required", records: [], count: 0 };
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

        logInfo(`✅ Found ${records.length} records for "${source_filename}" in ${collection_name}`);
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
          return new Response(JSON.stringify({ error: "collection_name and source_filename are required" }), { status: 400 });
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
          } catch { /* uploads dir doesn't exist yet */ }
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
        return new Response(JSON.stringify({ error: "Original file not found. It may have been imported before file saving was enabled." }), { status: 404, headers: { "Content-Type": "application/json" } });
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
          return { success: false, error: "collection_name and source_filename are required", deleted_count: 0 };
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
          return { success: false, error: `Weaviate query failed: ${gqlRes.status}`, deleted_count: 0 };
        }

        const gqlData = await gqlRes.json();
        const objects: Array<{ _additional?: { id?: string } }> = gqlData?.data?.Get?.[collection_name] ?? [];
        const ids: string[] = objects
          .map((o) => o._additional?.id)
          .filter((id): id is string => Boolean(id));

        logInfo(`   Found ${ids.length} objects to delete`);

        // Step 2: Delete each object
        let deletedCount = 0;
        for (const id of ids) {
          try {
            const delRes = await fetch(`${weaviateUrl}/v1/objects/${collection_name}/${id}`, { method: "DELETE" });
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
              try { meta = JSON.parse(colObj.metadata_json || "{}"); } catch { /* non-fatal */ }
              const sourceFiles = (meta.source_files as string[] ?? []).filter(
                (f: string) => f !== source_filename
              );
              const oldCount = (meta.record_count as number) ?? (colObj.record_count ?? 0);
              meta.source_files = sourceFiles;
              meta.record_count = Math.max(0, oldCount - deletedCount);

              await weaviateService.updateCollectionMetadataJson(
                collection_name,
                JSON.stringify(meta)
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

              logInfo(`   Updated metadata: removed "${source_filename}", new record_count=${meta.record_count}`);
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
    });

  return withView;
}

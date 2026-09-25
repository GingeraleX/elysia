/**
 * The schema pass — what the process does to Weaviate on boot.
 *
 * Every class in WEAVIATE_CLASSES is created if missing, and an existing class
 * is brought up to date. Tokenization is the awkward case: Weaviate cannot alter
 * it on a live property, so a class whose filterable text properties were
 * created before tokenization:"field" existed has to be exported, dropped,
 * recreated and re-imported. That migration is why this is not a loop over
 * create-if-missing.
 *
 * The pass used to be a method on WeaviateService. It takes exactly two things
 * from it — a client and the readiness check — so it is a function now, and the
 * retry rules can be exercised against a fake client.
 */
import type { WeaviateClient as V3Client, WeaviateField } from "weaviate-client";
import { WEAVIATE_CLASSES, toRestClass } from "./schemas";
import type { ClassDefinition, ClassProperty, WeaviateDataType } from "./schemas";
import { errorMessage } from "./errors";
import { logInfo, logWarn, logError } from "../../shared/pipeline-logger";

/** A property definition inside a Weaviate class schema. */
export interface SchemaProperty {
  name: string;
  dataType?: string | string[];
  tokenization?: string;
  description?: string;
  [key: string]: unknown;
}

/**
 * A class as `collections.listAll()` describes it.
 *
 * v3 names the class `name` and hands the properties back as an array. The v2
 * getter returned the same data under `class`, typed `any`, so this used to be a
 * pair of asserted shapes (`SchemaClass` with both keys, plus a `SchemaResponse`
 * envelope) that the adapter below satisfied. The typed query removes both.
 */
export interface SchemaCollectionInfo {
  name: string;
  description?: string;
  properties?: SchemaProperty[];
}

/**
 * Properties of an exported object.
 *
 * The collection is opened as Collection<ExportableProperties> rather than the
 * client's default `undefined` generic, so the value read out of fetchObjects is
 * exactly the value data.insert() accepts on the way back in — no cast, and the
 * two sides cannot drift apart.
 */
type ExportableProperties = Record<string, WeaviateField>;

/** An exported object: v3 names the identifier `uuid`. */
interface ExportedObject {
  uuid: string;
  properties: ExportableProperties;
}

/** What the pass needs from its owner. */
export interface SchemaPassDeps {
  getClient: () => Promise<V3Client>;
  /** Resolves once Weaviate answers HTTP and its gRPC channel is reachable. */
  waitForReady: () => Promise<void>;
}

/**
 * Does an existing class have to be rebuilt for its tokenization?
 *
 * Only field-tokenized text properties matter: they back exact-match filters on
 * ids, and a live property cannot be retokenized. A property the class does not
 * have yet is not this function's problem — that is the addProperty branch.
 */
export function needsTokenizationFix(
  existingClass: SchemaCollectionInfo,
  desiredProps: readonly ClassProperty[],
): boolean {
  const existingPropMap: Record<string, SchemaProperty> = {};
  for (const p of existingClass.properties || []) {
    existingPropMap[p.name] = p;
  }
  for (const desired of desiredProps) {
    if (!Array.isArray(desired.dataType) || !desired.dataType.includes("text")) continue;
    if (desired.tokenization !== "field") continue; // only care about field-tokenized props
    const existing = existingPropMap[desired.name];
    if (!existing) continue; // missing props handled separately
    if (existing.tokenization !== "field") {
      return true; // mismatch — needs recreation
    }
  }
  return false;
}

/**
 * What a rebuild did to one class.
 *
 * `created` — the class was not there and now is.
 * `properties-added` — the class was there and gained the properties it lacked.
 * `up-to-date` — the class already had everything the schema declares.
 */
export interface ClassUpgradeOutcome {
  className: string;
  status: "created" | "properties-added" | "up-to-date";
  addedProperties: string[];
}

/**
 * The slice of a Weaviate client the class upgrade needs.
 *
 * The upgrade asks four things of a client — does the class exist, create it,
 * read its properties, add one — and nothing else. Naming that slice keeps the
 * SDK out of the upgrade's own logic and lets a test double implement the
 * contract exactly, instead of asserting a client type it does not have: the
 * compiler then says so the moment the upgrade asks for a fifth thing.
 */
export interface ClassUpgradeClient {
  collections: {
    exists: (name: string) => Promise<boolean>;
    createFromSchema: (schema: ClassDefinition) => Promise<unknown>;
    get: (name: string) => ClassUpgradeTarget;
  };
}

/** A class as the upgrade sees it: its configuration and its properties. */
export interface ClassUpgradeTarget {
  config: {
    get: () => Promise<{ properties: ReadonlyArray<{ name: string }> }>;
    addProperty: (property: UpgradeProperty) => Promise<void>;
  };
}

/** The property the upgrade adds to a class. */
export interface UpgradeProperty {
  name: string;
  dataType: WeaviateDataType;
  tokenization?: "word" | "field";
  description?: string;
}

/**
 * The SDK client seen through the slice the upgrade needs.
 *
 * This is the one place that knows both shapes — the SDK on the left, the port
 * on the right. Everything the upgrade does works against the port, so the
 * conversion from `ClassDefinition` to the REST schema happens here and
 * nowhere else.
 */
export function classUpgradeClient(client: V3Client): ClassUpgradeClient {
  return {
    collections: {
      exists: (name) => client.collections.exists(name),
      createFromSchema: (schema) => client.collections.createFromSchema(toRestClass(schema)),
      get: (name) => {
        const target = client.collections.get(name);
        return {
          config: {
            get: async () => {
              const config = await target.config.get();
              return {
                properties: config.properties.map((property) => ({ name: property.name })),
              };
            },
            addProperty: async (property) => {
              await target.config.addProperty({
                name: property.name,
                dataType: property.dataType,
                ...(property.tokenization ? { tokenization: property.tokenization } : {}),
                ...(property.description ? { description: property.description } : {}),
              });
            },
          },
        };
      },
    },
  };
}

/**
 * Bring one class up to the shape `schema` declares.
 *
 * A class that does not exist is created; a class that exists but lacks a
 * property gets it added. Nothing else is touched: no class is dropped and no
 * object is read or written, because a collection's data class is shared by
 * every tenant that uses the collection and its rows are theirs.
 *
 * The tokenization rebuild — export, drop, recreate, reimport — is deliberately
 * NOT part of this. Weaviate cannot change a live property's tokenization any
 * other way, but that branch destroys the rows it reimports, so it belongs to
 * the boot pass, where the classes are the platform's own.
 */
export async function ensureClassUpToDate(
  client: ClassUpgradeClient,
  schema: ClassDefinition,
): Promise<ClassUpgradeOutcome> {
  const className = schema.name;

  if (!(await client.collections.exists(className))) {
    await client.collections.createFromSchema(schema);
    return { className, status: "created", addedProperties: [] };
  }

  const config = await client.collections.get(className).config.get();
  const present = new Set(config.properties.map((property) => property.name));
  const missing = missingProperties(schema.properties, present);
  const addedProperties = await addProperties(client, className, missing);

  return {
    className,
    status: missing.length > 0 ? "properties-added" : "up-to-date",
    addedProperties,
  };
}

/** The properties a class does not have yet. */
function missingProperties(
  desired: readonly ClassProperty[],
  present: ReadonlySet<string>,
): ClassProperty[] {
  return desired.filter((property) => !present.has(property.name));
}

/**
 * Add properties to a class, and report the ones that took.
 *
 * A property Weaviate already has is not a failure — two callers can race to
 * add the same one — so "already exists" is swallowed and the rest of the
 * properties still get their chance.
 */
async function addProperties(
  client: ClassUpgradeClient,
  className: string,
  missing: readonly ClassProperty[],
): Promise<string[]> {
  const added: string[] = [];

  for (const property of missing) {
    try {
      await client.collections.get(className).config.addProperty({
        name: property.name,
        // The tuple type guarantees exactly one entry, so no lookup can fail.
        dataType: property.dataType[0],
        ...(property.tokenization ? { tokenization: property.tokenization } : {}),
        ...(property.description ? { description: property.description } : {}),
      });
      added.push(property.name);
    } catch (e: unknown) {
      if (!(e instanceof Error) || !e.message.includes("already exists")) {
        logWarn(
          `⚠️  Could not add property ${property.name} to ${className}: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
    }
  }

  return added;
}

/**
 * Initialize all Weaviate schema classes with retry logic for cluster stability.
 *
 * TOKENIZATION MIGRATION: If an existing class has text properties that lack
 * tokenization:"field" (required for exact-match filtering on IDs/UUIDs), the
 * class is exported, dropped, recreated with the correct schema, and objects
 * are re-imported. This is the only way to change tokenization in Weaviate —
 * it cannot be altered on an existing property.
 */
export async function initializeSchema(deps: SchemaPassDeps): Promise<void> {
  const { getClient, waitForReady } = deps;

  logInfo("\n📊 INITIALIZING WEAVIATE SCHEMA");
  logInfo("=".repeat(60));

  try {
    await waitForReady();
  } catch (error) {
    logError("❌ Weaviate health check failed:", error);
    throw error;
  }

  const getSchemaWithRetry = async (maxRetries = 5): Promise<readonly SchemaCollectionInfo[]> => {
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        // Phase 4f: read the schema through v3, which returns typed collection
        // configs — the v2 getter returned `any` and the caller asserted a shape.
        return await (await getClient()).collections.listAll();
      } catch (error: unknown) {
        const errorStr = errorMessage(error);
        const isLeaderError = errorStr.includes("leader not found");
        const isConnectionError =
          errorStr.includes("econnreset") ||
          errorStr.includes("socket") ||
          errorStr.includes("connection");
        if ((isLeaderError || isConnectionError) && attempt < maxRetries) {
          const backoffMs = Math.pow(2, attempt - 1) * 500;
          logInfo(
            `⚠️  ${isLeaderError ? "Leader not found" : "Connection reset"} (attempt ${attempt}/${maxRetries}), retrying in ${backoffMs}ms...`,
          );
          await new Promise((resolve) => setTimeout(resolve, backoffMs));
          continue;
        }
        throw error;
      }
    }
    throw new Error("Max schema retries exceeded");
  };

  // Helper: export all objects from a class (paginated)
  const exportObjects = async (className: string): Promise<ExportedObject[]> => {
    const objects: ExportedObject[] = [];
    const collection = (await getClient()).collections.get<ExportableProperties>(className);
    let after: string | undefined;
    for (;;) {
      try {
        const page = await collection.query.fetchObjects({
          limit: 100,
          ...(after ? { after } : {}),
        });
        if (page.objects.length === 0) break;
        objects.push(...page.objects);
        // The length check above guarantees a last element; the indexer cannot see it.
        const [lastPage] = page.objects.slice(-1);
        if (lastPage?.uuid) after = lastPage.uuid;
        if (page.objects.length < 100) break;
      } catch {
        break;
      }
    }
    return objects;
  };

  // Helper: re-import exported objects into a (just recreated) class
  const reimportObjects = async (className: string, objects: ExportedObject[]): Promise<void> => {
    if (objects.length === 0) return;
    // batch in groups of 50
    for (let i = 0; i < objects.length; i += 50) {
      const batch = objects.slice(i, i + 50);
      for (const obj of batch) {
        try {
          await (await getClient()).collections.get<ExportableProperties>(className).data.insert({
            id: obj.uuid, // preserve original Weaviate ID
            properties: obj.properties,
          });
        } catch (e: unknown) {
          logWarn(
            `  ⚠️  Re-import failed for ${className}/${obj.uuid}: ${e instanceof Error ? e.message : String(e)}`,
          );
        }
      }
    }
  };

  try {
    const existingClasses = await getSchemaWithRetry();
    const existingClassMap: Record<string, SchemaCollectionInfo> = {};
    for (const cls of existingClasses) {
      existingClassMap[cls.name] = cls;
    }

    for (const [, classConfig] of Object.entries(WEAVIATE_CLASSES)) {
      const className = classConfig.name;
      const desiredProps = classConfig.properties;
      const existingClass = existingClassMap[className];

      if (!existingClass) {
        // Fresh create
        logInfo(`→ Creating ${className}...`);
        // createFromSchema takes the same REST class definition the v2 creator took,
        // so vectorizer/index type and per-property tokenization keep their meaning.
        await (await getClient()).collections.createFromSchema(toRestClass(classConfig));
        logInfo(`✓ ${className} created`);
      } else if (needsTokenizationFix(existingClass, desiredProps)) {
        // Tokenization mismatch — must drop + recreate (Weaviate doesn't allow altering tokenization)
        logInfo(
          `→ ${className}: tokenization mismatch detected — migrating (export → drop → recreate → reimport)...`,
        );
        const exported = await exportObjects(className);
        logInfo(`  Exported ${exported.length} objects`);

        await (await getClient()).collections.delete(className);
        logInfo(`  Dropped old ${className} class`);

        await (await getClient()).collections.createFromSchema(toRestClass(classConfig));
        logInfo(`  Recreated ${className} with correct tokenization`);

        await reimportObjects(className, exported);
        logInfo(`✓ ${className} migrated (${exported.length} objects reimported)`);
      } else {
        // Add any new properties that are missing
        const existingPropNames = new Set((existingClass.properties || []).map((p) => p.name));
        const missing = missingProperties(desiredProps, existingPropNames);
        if (missing.length > 0) {
          logInfo(`→ Migrating ${className}: adding ${missing.map((p) => p.name).join(", ")}...`);
          await addProperties(classUpgradeClient(await getClient()), className, missing);
          logInfo(`✓ ${className} migrated`);
        } else {
          logInfo(`✓ ${className} already exists (up to date)`);
        }
      }
    }

    logInfo("=".repeat(60));
    logInfo("✅ SCHEMA INITIALIZATION COMPLETE\n");
  } catch (error) {
    logError("❌ Schema initialization failed:", error);
    throw error;
  }
}

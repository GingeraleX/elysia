/**
 * ThemeService — CRUD for tenant themes stored in Weaviate TENANT_THEME class.
 * All queries include mandatory tenancy filter — no cross-tenant reads.
 */

import { Filters } from "weaviate-client";
import type { WeaviateField } from "weaviate-client";
import type { WeaviateService } from "../../infrastructure/weaviate/service";
import { asBoolean, asIsoString, asString } from "../../infrastructure/weaviate/graphql-result";
import type { GraphQLRow } from "../../infrastructure/weaviate/graphql-result";

// Minimal TenantTheme shape mirrored from frontend/app/types/theme.ts
// (kept in sync manually — no shared package yet)
export interface TenantThemeRecord {
  uuid: string;
  tenant_id: string;
  name: string;
  is_default: boolean;
  /** The ADMIN/OWNER who last wrote this preset, as the scope resolved them. */
  author_id?: string | null;
  /** Full TenantTheme minus server-managed fields, serialised as JSON */
  theme_json: string;
  /** Denormalised copy of whiteLabel.primaryDomain for domain-based lookups */
  primary_domain?: string | null;
  created_at: string;
  updated_at: string;
}

const CLASS = "TenantTheme";

/** Rows as the v3 collection API returns them: fields are read through coercions. */
type Row = Record<string, WeaviateField>;

/**
 * A stored theme row.
 *
 * Built field by field instead of asserted: the old read cast the GraphQL payload
 * straight to TenantThemeRecord, which made a renamed property an undefined that
 * every consumer trusted. A row without its uuid is not a theme we can serve, so
 * it is skipped rather than surfaced with an empty id.
 */
function toThemeRow(row: GraphQLRow): TenantThemeRecord | null {
  const uuid = asString(row, "uuid");
  if (!uuid) return null;
  return {
    uuid,
    tenant_id: asString(row, "tenant_id") ?? "",
    name: asString(row, "name") ?? "",
    is_default: asBoolean(row, "is_default") === true,
    author_id: asString(row, "author_id"),
    theme_json: asString(row, "theme_json") ?? "",
    primary_domain: asString(row, "primary_domain"),
    created_at: asIsoString(row, "created_at") ?? "",
    updated_at: asIsoString(row, "updated_at") ?? "",
  };
}

/**
 * Normalise a raw hostname into the canonical form stored in primaryDomain.
 *
 * Rules (modular — handles any TLD):
 *   - Strip protocol prefix if accidentally included
 *   - Strip port number
 *   - Lowercase
 *   - Strip leading "www." only (app/portal/etc. are intentional subdomains)
 *
 * Examples:
 *   www.myclient.com   → myclient.com
 *   app.myclient.it    → app.myclient.it   (kept — intentional subdomain)
 *   myclient.local     → myclient.local
 *   localhost:3001     → localhost
 */
export function normaliseDomain(raw: string): string {
  let d = raw.toLowerCase().trim();
  // Strip accidental protocol
  d = d.replace(/^https?:\/\//, "");
  // Strip port
  d = d.replace(/:\d+$/, "");
  // Strip www. prefix only
  d = d.replace(/^www\./, "");
  return d;
}

export class ThemeService {
  constructor(private readonly weaviate: Pick<WeaviateService, "v3Client">) {}

  // ── Helpers ────────────────────────────────────────────────────────────────

  private async collection() {
    return (await this.weaviate.v3Client()).collections.get<Row>(CLASS);
  }

  /**
   * A stored theme, if the id names one this tenant owns.
   *
   * A theme id arrives from the client and addresses a row in a shared class,
   * so it is not a permission: every mutator below goes through here first, and
   * a foreign or unknown id is indistinguishable from a missing one.
   */
  private async ownedTheme(themeId: string, tenantId: string): Promise<TenantThemeRecord | null> {
    const row = await this.getThemeById(themeId);
    return row && row.tenant_id === tenantId ? row : null;
  }

  /** Extract primaryDomain from a raw theme_json string, or return null. */
  private extractPrimaryDomain(theme_json: string): string | null {
    try {
      const parsed = JSON.parse(theme_json);
      const raw: string | null | undefined = parsed?.whiteLabel?.primaryDomain;
      return raw ? normaliseDomain(raw) : null;
    } catch {
      return null;
    }
  }

  // ── Public API ─────────────────────────────────────────────────────────────

  /** One stored theme by id, whatever tenant it belongs to (callers scope it). */
  async getThemeById(themeId: string): Promise<TenantThemeRecord | null> {
    try {
      const object = await (await this.collection()).query.fetchObjectById(themeId);
      return object ? toThemeRow(object.properties) : null;
    } catch {
      return null;
    }
  }

  /**
   * List all themes for a tenant.
   */
  async listThemes(tenantId: string): Promise<TenantThemeRecord[]> {
    try {
      const collection = await this.collection();
      const { objects } = await collection.query.fetchObjects({
        filters: collection.filter.byProperty("tenant_id").equal(tenantId),
      });

      return objects
        .map((object) => toThemeRow(object.properties))
        .filter((row): row is TenantThemeRecord => row !== null);
    } catch {
      return [];
    }
  }

  /**
   * Get the active (default) theme for a tenant.
   * Returns null if none exists — caller falls back to system defaults.
   */
  async getActiveTheme(tenantId: string): Promise<TenantThemeRecord | null> {
    try {
      const collection = await this.collection();
      const { objects } = await collection.query.fetchObjects({
        filters: Filters.and(
          collection.filter.byProperty("tenant_id").equal(tenantId),
          collection.filter.byProperty("is_default").equal(true),
        ),
        limit: 1,
      });

      const object = objects[0];
      return object ? toThemeRow(object.properties) : null;
    } catch {
      return null;
    }
  }

  /**
   * Look up a theme by the requesting domain.
   *
   * Tries an exact match on the normalised domain first.
   * If that fails and the domain has ≥3 parts (e.g. app.myclient.com),
   * strips the first label and retries (app.myclient.com → myclient.com).
   *
   * Returns null when no tenant has registered this domain.
   * IMPORTANT: this is a cross-tenant query — intentional for the public
   * branding endpoint. No sensitive data is returned by the caller.
   */
  async getThemeByDomain(rawDomain: string): Promise<TenantThemeRecord | null> {
    const domain = normaliseDomain(rawDomain);

    const tryDomain = async (d: string): Promise<TenantThemeRecord | null> => {
      try {
        const collection = await this.collection();
        const { objects } = await collection.query.fetchObjects({
          filters: collection.filter.byProperty("primary_domain").equal(d),
          limit: 1,
        });

        const object = objects[0];
        return object ? toThemeRow(object.properties) : null;
      } catch {
        return null;
      }
    };

    // 1) Exact match
    let result = await tryDomain(domain);
    if (result) return result;

    // 2) If subdomain (e.g. app.myclient.com → myclient.com), strip first label
    const parts = domain.split(".");
    if (parts.length >= 3) {
      result = await tryDomain(parts.slice(1).join("."));
      if (result) return result;
    }

    return null;
  }

  /**
   * Create a new theme preset.
   */
  async createTheme(
    tenantId: string,
    userId: string,
    payload: { name: string; is_default: boolean; theme_json: string },
  ): Promise<TenantThemeRecord> {
    // This value is both the object id handed to Weaviate and the `uuid`
    // property the frontend later PUTs/DELETEs against, so it has to be a real
    // UUID: Weaviate rejects any other object id with a 422 and the save would
    // fail without ever reaching the store.
    const uuid = crypto.randomUUID();
    const now = new Date().toISOString();
    const primary_domain = this.extractPrimaryDomain(payload.theme_json);

    if (payload.is_default) {
      await this.clearDefaultThemes(tenantId, uuid);
    }

    const themeProperties: Row = {
      uuid,
      tenant_id: tenantId,
      name: payload.name,
      is_default: payload.is_default,
      author_id: userId,
      theme_json: payload.theme_json,
      primary_domain: primary_domain ?? "",
      created_at: now,
      updated_at: now,
    };
    await (await this.collection()).data.insert({ id: uuid, properties: themeProperties });

    return {
      uuid,
      tenant_id: tenantId,
      name: payload.name,
      is_default: payload.is_default,
      author_id: userId,
      theme_json: payload.theme_json,
      primary_domain,
      created_at: now,
      updated_at: now,
    };
  }

  /**
   * Update an existing theme preset.
   */
  async updateTheme(
    themeId: string,
    tenantId: string,
    patch: Partial<{ name: string; is_default: boolean; theme_json: string }>,
    authorId: string,
  ): Promise<boolean> {
    if (!(await this.ownedTheme(themeId, tenantId))) return false;

    const now = new Date().toISOString();

    if (patch.is_default) {
      await this.clearDefaultThemes(tenantId, themeId);
    }

    // Keep primary_domain in sync whenever theme_json changes
    const extraProps: Row = {};
    if (patch.theme_json !== undefined) {
      extraProps.primary_domain = this.extractPrimaryDomain(patch.theme_json) ?? "";
    }

    const properties: Row = { ...patch, ...extraProps, author_id: authorId, updated_at: now };
    await (await this.collection()).data.update({ id: themeId, properties });
    return true;
  }

  /**
   * Delete a theme preset.
   */
  async deleteTheme(themeId: string, tenantId: string): Promise<boolean> {
    if (!(await this.ownedTheme(themeId, tenantId))) return false;
    await (await this.collection()).data.deleteById(themeId);
    return true;
  }

  /**
   * Mark a theme as default; unset is_default on all others for the tenant.
   */
  async setDefaultTheme(themeId: string, tenantId: string, authorId: string): Promise<boolean> {
    if (!(await this.ownedTheme(themeId, tenantId))) return false;
    await this.clearDefaultThemes(tenantId, themeId);
    await (
      await this.collection()
    ).data.update({
      id: themeId,
      properties: { is_default: true, author_id: authorId, updated_at: new Date().toISOString() },
    });
    return true;
  }

  /**
   * Unset is_default on all themes for tenant except the given excludeId.
   */
  private async clearDefaultThemes(tenantId: string, excludeId: string): Promise<void> {
    const themes = await this.listThemes(tenantId);
    const collection = await this.collection();
    for (const t of themes) {
      if (t.uuid !== excludeId && t.is_default) {
        await collection.data.update({
          id: t.uuid,
          properties: { is_default: false },
        });
      }
    }
  }

  /**
   * Resolve a CSS variable map for the active theme.
   * Returns an empty map if no theme exists (caller uses defaults).
   */
  async resolveThemeToCssVars(tenantId: string): Promise<Record<string, string>> {
    const record = await this.getActiveTheme(tenantId);
    if (!record) return {};

    try {
      const theme = JSON.parse(record.theme_json);
      const { colors, typography, layout } = theme;
      if (!colors || !typography || !layout) return {};

      return {
        "--color-brand": colors.brand ?? "",
        "--color-brand-fg": colors.brandForeground ?? "",
        "--color-surface": colors.surface ?? "",
        "--color-surface-muted": colors.surfaceMuted ?? "",
        "--color-accent": colors.accent ?? "",
        "--color-accent-fg": colors.accentForeground ?? "",
        "--color-destructive": colors.destructive ?? "",
        "--color-border": colors.border ?? "",
        "--font-base-size": `${typography.baseFontSizePx ?? 14}px`,
        "--font-scale": `${typography.headingScaleRatio ?? 1.25}`,
        "--radius-base": `${layout.borderRadiusBase ?? 6}px`,
        "--spacing-density": layout.spacingDensity ?? "default",
      };
    } catch {
      return {};
    }
  }
}

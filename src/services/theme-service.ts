/**
 * ThemeService — CRUD for tenant themes stored in Weaviate TENANT_THEME class.
 * All queries include mandatory tenancy filter — no cross-tenant reads.
 */

import type { WeaviateService } from "../weaviate/service";

// Minimal TenantTheme shape mirrored from frontend/app/types/theme.ts
// (kept in sync manually — no shared package yet)
export interface TenantThemeRecord {
  uuid: string;
  tenant_id: string;
  name: string;
  is_default: boolean;
  /** Full TenantTheme minus server-managed fields, serialised as JSON */
  theme_json: string;
  /** Denormalised copy of whiteLabel.primaryDomain for domain-based lookups */
  primary_domain?: string | null;
  created_at: string;
  updated_at: string;
}

const CLASS = "TenantTheme";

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
  constructor(
    private readonly weaviate: Pick<WeaviateService, "graphqlClient">
  ) {}

  // ── Helpers ────────────────────────────────────────────────────────────────

  private get client() {
    // Access the client through the service's named seam, not by indexing past
    // its private field: the cast that used to be here survived a rename.
    return this.weaviate.graphqlClient();
  }

  private tenancyFilter(tenantId: string) {
    return {
      path: ["tenant_id"],
      operator: "Equal" as const,
      valueText: tenantId,
    };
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

  /**
   * List all themes for a tenant.
   */
  async listThemes(tenantId: string): Promise<TenantThemeRecord[]> {
    try {
      const res = await this.client.graphql
        .get()
        .withClassName(CLASS)
        .withFields("uuid tenant_id name is_default theme_json primary_domain created_at updated_at")
        .withWhere(this.tenancyFilter(tenantId))
        .do();

      const items = res?.data?.Get?.[CLASS] ?? [];
      return items as TenantThemeRecord[];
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
      const res = await this.client.graphql
        .get()
        .withClassName(CLASS)
        .withFields("uuid tenant_id name is_default theme_json primary_domain created_at updated_at")
        .withWhere({
          operator: "And",
          operands: [
            this.tenancyFilter(tenantId),
            { path: ["is_default"], operator: "Equal", valueBoolean: true },
          ],
        })
        .withLimit(1)
        .do();

      const items = res?.data?.Get?.[CLASS] ?? [];
      return items[0] ?? null;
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
        const res = await this.client.graphql
          .get()
          .withClassName(CLASS)
          .withFields("uuid tenant_id name is_default theme_json primary_domain created_at updated_at")
          .withWhere({
            path: ["primary_domain"],
            operator: "Equal" as const,
            valueText: d,
          })
          .withLimit(1)
          .do();

        const items = res?.data?.Get?.[CLASS] ?? [];
        return items[0] ?? null;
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
    _userId: string,
    payload: { name: string; is_default: boolean; theme_json: string }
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

    await this.client.data.creator()
      .withClassName(CLASS)
      .withId(uuid)
      .withProperties({
        uuid,
        tenant_id: tenantId,
        name: payload.name,
        is_default: payload.is_default,
        theme_json: payload.theme_json,
        primary_domain: primary_domain ?? "",
        created_at: now,
        updated_at: now,
      })
      .do();

    return {
      uuid,
      tenant_id: tenantId,
      name: payload.name,
      is_default: payload.is_default,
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
    patch: Partial<{ name: string; is_default: boolean; theme_json: string }>
  ): Promise<void> {
    const now = new Date().toISOString();

    if (patch.is_default) {
      await this.clearDefaultThemes(tenantId, themeId);
    }

    // Keep primary_domain in sync whenever theme_json changes
    const extraProps: Record<string, unknown> = {};
    if (patch.theme_json !== undefined) {
      extraProps.primary_domain = this.extractPrimaryDomain(patch.theme_json) ?? "";
    }

    await this.client.data.merger()
      .withClassName(CLASS)
      .withId(themeId)
      .withProperties({ ...patch, ...extraProps, updated_at: now })
      .do();
  }

  /**
   * Delete a theme preset.
   */
  async deleteTheme(themeId: string, _tenantId: string): Promise<void> {
    await this.client.data.deleter()
      .withClassName(CLASS)
      .withId(themeId)
      .do();
  }

  /**
   * Mark a theme as default; unset is_default on all others for the tenant.
   */
  async setDefaultTheme(themeId: string, tenantId: string): Promise<void> {
    await this.clearDefaultThemes(tenantId, themeId);
    await this.client.data.merger()
      .withClassName(CLASS)
      .withId(themeId)
      .withProperties({ is_default: true, updated_at: new Date().toISOString() })
      .do();
  }

  /**
   * Unset is_default on all themes for tenant except the given excludeId.
   */
  private async clearDefaultThemes(tenantId: string, excludeId: string): Promise<void> {
    const themes = await this.listThemes(tenantId);
    for (const t of themes) {
      if (t.uuid !== excludeId && t.is_default) {
        await this.client.data.merger()
          .withClassName(CLASS)
          .withId(t.uuid)
          .withProperties({ is_default: false })
          .do();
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
        "--color-brand":         colors.brand ?? "",
        "--color-brand-fg":      colors.brandForeground ?? "",
        "--color-surface":       colors.surface ?? "",
        "--color-surface-muted": colors.surfaceMuted ?? "",
        "--color-accent":        colors.accent ?? "",
        "--color-accent-fg":     colors.accentForeground ?? "",
        "--color-destructive":   colors.destructive ?? "",
        "--color-border":        colors.border ?? "",
        "--font-base-size":      `${typography.baseFontSizePx ?? 14}px`,
        "--font-scale":          `${typography.headingScaleRatio ?? 1.25}`,
        "--radius-base":         `${layout.borderRadiusBase ?? 6}px`,
        "--spacing-density":     layout.spacingDensity ?? "default",
      };
    } catch {
      return {};
    }
  }
}
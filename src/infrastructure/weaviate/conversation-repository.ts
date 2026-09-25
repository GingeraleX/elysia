import { Filters, Sorting } from "weaviate-client";
import type { FilterValue, WeaviateField } from "weaviate-client";
import type { ConversationPageRequest, ConversationSummary } from "@enviria/contracts";
import { asIsoString, asString } from "./graphql-result";
import type { GraphQLRow } from "./graphql-result";
import type { ConversationRow } from "./service";
import { parseTurns } from "./turn";
import type { Turn } from "./turn";
import type { WeaviateQueryPort } from "./tenant-repository";
import { logInfo, logWarn } from "../../shared/pipeline-logger";

/** One page of the sidebar's list, and how many rows the whole history holds. */
export interface ConversationListPage {
  trees: Record<string, ConversationSummary>;
  total: number;
}

const SHOWCASE_FIXTURE_USER_ID =
  process.env.SHOWCASE_SEED_USER_ID?.trim() || "7b41d9c2f0a84e63b5d1c8a2e9f47036";

const UUID_USER_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Real accounts have UUID ids; guests and the fixture owner are 32-hex device ids. */
function isGuestIdentity(userId: string): boolean {
  const id = String(userId ?? "").trim();
  return id.length > 0 && !UUID_USER_RE.test(id) && id !== SHOWCASE_FIXTURE_USER_ID;
}

/** Rows as the v3 collection API returns them: fields are read through coercions. */
type Row = Record<string, WeaviateField>;

function toConversationRow(properties: GraphQLRow): ConversationRow {
  return {
    uuid: asString(properties, "uuid") ?? "",
    user_id: asString(properties, "user_id") ?? "",
    tenant_id: asString(properties, "tenant_id"),
    title: asString(properties, "title"),
    tree_data: asString(properties, "tree_data"),
    last_update_time: asIsoString(properties, "last_update_time"),
    created_at: asIsoString(properties, "created_at"),
  };
}

/**
 * Conversations: saved trees, per-conversation metadata, the persisted turn
 * list and the guest showcase seeding that runs on first read.
 *
 * The port is the narrow one the tenant repository already takes, so this
 * module never sees the service — only the clients and a retry policy. Reads and
 * writes go through the v3 collection API; every read that used to carry a
 * tenant_id operand still carries it.
 */
export class ConversationRepository {
  /** Guests whose showcase rows are being written right now (two tabs, one seed). */
  private readonly showcaseSeeding = new Set<string>();

  constructor(private readonly port: WeaviateQueryPort) {}

  async getSavedTrees(
    userId: string,
    tenantId: string,
    page: ConversationPageRequest,
  ): Promise<ConversationListPage> {
    const first = await this.readSavedTrees(userId, tenantId, page);

    // A visitor lands here with nothing of their own. Copy the nightly demo in
    // rather than leaving the sidebar empty, and read the list back so the
    // copies are returned by this same call. Only the first page seeds: a
    // later page of an empty history is the end of the list, not a new visitor.
    if (first.total > 0 || page.offset > 0 || !isGuestIdentity(userId)) return first;

    const seeded = await this.seedShowcaseForGuest(userId, tenantId).catch((err) => {
      logWarn(
        "[showcase] seeding failed — guest sees an empty list:",
        err instanceof Error ? err.message : err,
      );
      return false;
    });
    return seeded ? this.readSavedTrees(userId, tenantId, page) : first;
  }

  private async readSavedTrees(
    userId: string,
    tenantId: string,
    page: ConversationPageRequest,
  ): Promise<ConversationListPage> {
    return this.port.retry(async () => {
      const collection = (await this.port.v3()).collections.get<Row>("Conversation");
      const filters = Filters.and(
        collection.filter.byProperty("user_id").equal(userId),
        collection.filter.byProperty("tenant_id").equal(tenantId),
      );
      const { objects } = await collection.query.fetchObjects({
        filters,
        limit: page.limit,
        offset: page.offset,
        // Newest first, with the id breaking a tie. Without an order the shard
        // picks the page, so a save — which replaces the row under a new object
        // id — moved a conversation out of the page it had been on, and the
        // reader saw a rename as a deletion.
        sort: new Sorting<Row>().byProperty("last_update_time", false).byProperty("uuid", true),
        returnProperties: ["uuid", "title", "last_update_time"],
      });
      // The whole history, not this page of it: the reader is told how much is
      // left, so a list that ends early always says so.
      const { totalCount } = await collection.aggregate.overAll({ filters });

      const trees: Record<string, ConversationSummary> = {};
      for (const { properties } of objects) {
        const conversationId = asString(properties, "uuid");
        if (!conversationId) continue;
        trees[conversationId] = {
          title: asString(properties, "title") || "Untitled",
          last_update_time: asIsoString(properties, "last_update_time") || new Date().toISOString(),
        };
      }
      return { trees, total: totalCount };
    });
  }

  /**
   * Copy the showcase fixtures into a guest's own history.
   *
   * Copies rather than shared rows: a shared row would be stolen by the first
   * guest who keeps chatting (saveTree replaces by conversation id), and would
   * show up as somebody else's history to everyone else. After copying, the
   * guest owns normal rows — rename, delete, continue, and the nightly reset
   * wipes them like any other guest conversation.
   */

  private async seedShowcaseForGuest(userId: string, tenantId: string): Promise<boolean> {
    if (this.showcaseSeeding.has(userId)) return false;
    this.showcaseSeeding.add(userId);

    try {
      const fixtures = (
        await this.listConversations({ tenantId, userId: SHOWCASE_FIXTURE_USER_ID, limit: 50 })
      ).filter(
        (row) => Array.isArray(row?.tree_data) || String(row?.tree_data ?? "[]").trim() !== "[]",
      );

      if (fixtures.length === 0) return false;

      for (const fixture of fixtures) {
        const turns = this.cloneTurns(fixture.tree_data);
        if (turns.length === 0) continue;
        await this.createConversationRow({
          conversationId: crypto.randomUUID(),
          userId,
          tenantId,
          title: fixture.title || "Conversation",
          turns,
          // Keep the fixture's timestamps so the empty conversation below stays
          // the most recent entry — the app opens the newest conversation.
          createdAt: fixture.created_at || new Date().toISOString(),
          lastUpdateTime: fixture.last_update_time || new Date().toISOString(),
        });
      }

      const now = new Date().toISOString();
      await this.createConversationRow({
        conversationId: crypto.randomUUID(),
        userId,
        tenantId,
        title: "New Conversation",
        turns: [],
        createdAt: now,
        lastUpdateTime: now,
      });

      logInfo(
        `[showcase] seeded ${fixtures.length} demo conversations + empty chat for guest ${userId.slice(0, 8)}…`,
      );
      return true;
    } finally {
      this.showcaseSeeding.delete(userId);
    }
  }

  /** Deep-enough copy of a transcript: fresh query ids, everything else verbatim. */

  private cloneTurns(raw: unknown): Turn[] {
    const ids = new Map<string, string>();
    return parseTurns(raw).map((turn) => {
      const oldId = String(turn.query_id ?? "");
      if (!oldId) return { ...turn };
      if (!ids.has(oldId)) ids.set(oldId, crypto.randomUUID());
      // The prompt and its answer share one query id; a vote is joined on it.
      return { ...turn, query_id: ids.get(oldId) };
    });
  }

  /** Create a conversation row with explicit timestamps (saveTree stamps "now"). */

  private async createConversationRow(row: {
    conversationId: string;
    userId: string;
    tenantId: string;
    title: string;
    turns: unknown[];
    createdAt: string;
    lastUpdateTime: string;
  }): Promise<void> {
    const collection = (await this.port.v3()).collections.get<Row>("Conversation");
    await collection.data.insert({
      properties: {
        uuid: row.conversationId,
        user_id: row.userId,
        tenant_id: row.tenantId,
        title: row.title,
        tree_data: JSON.stringify(row.turns),
        last_update_time: row.lastUpdateTime,
        created_at: row.createdAt,
      },
    });
  }

  /**
   * List stored conversations for diagnostics (all tenants by default).
   *
   * Unlike getSavedTrees (which is scoped to one user and returns metadata
   * only), this returns the raw transcripts so the audit can tell whether a
   * turn still carries the metadata the flow view rebuilds from.
   */

  async listConversations(
    opts: {
      tenantId?: string;
      userId?: string;
      limit?: number;
    } = {},
  ): Promise<ConversationRow[]> {
    const operands: FilterValue[] = [];
    const collection = (await this.port.v3()).collections.get<Row>("Conversation");
    if (opts.tenantId) {
      operands.push(collection.filter.byProperty("tenant_id").equal(opts.tenantId));
    }
    if (opts.userId) {
      operands.push(collection.filter.byProperty("user_id").equal(opts.userId));
    }
    const filters =
      operands.length === 0
        ? undefined
        : operands.length === 1
          ? operands[0]
          : Filters.and(...operands);

    const { objects } = await collection.query.fetchObjects({
      ...(filters ? { filters } : {}),
      limit: Math.min(opts.limit ?? 200, 5000),
      // created_at is requested here on purpose: the GraphQL field list this
      // replaces left it out, so every row came back without one and the showcase
      // copy below could never keep a fixture's timestamps, as its comment claims.
      returnProperties: [
        "uuid",
        "user_id",
        "tenant_id",
        "title",
        "last_update_time",
        "tree_data",
        "created_at",
      ],
    });
    return objects.map((object) => toConversationRow(object.properties));
  }

  /**
   * Title + transcript in one round-trip.
   *
   * The chat pipeline needs both before it can write a turn: the title to keep
   * it stable across turns (rather than renaming the conversation after every
   * message) and the transcript to append to.
   */

  async loadConversationMeta(
    userId: string,
    conversationId: string,
  ): Promise<{ title: string; rebuild: Turn[] }> {
    return this.port.retry(async () => {
      const collection = (await this.port.v3()).collections.get<Row>("Conversation");
      const { objects } = await collection.query.fetchObjects({
        filters: Filters.and(
          collection.filter.byProperty("uuid").equal(conversationId),
          collection.filter.byProperty("user_id").equal(userId),
        ),
        limit: 1,
        returnProperties: ["title", "tree_data"],
      });

      const row = objects[0];
      if (!row) return { title: "", rebuild: [] };
      return {
        title: asString(row.properties, "title") || "",
        rebuild: parseTurns(row.properties.tree_data),
      };
    });
  }

  /**
   * Load a single conversation tree by conversation ID
   * Returns the rebuild data (array of messages)
   */

  async loadTree(userId: string, conversationId: string): Promise<Turn[]> {
    return this.port.retry(async () => {
      const collection = (await this.port.v3()).collections.get<Row>("Conversation");
      const { objects } = await collection.query.fetchObjects({
        filters: Filters.and(
          collection.filter.byProperty("uuid").equal(conversationId),
          collection.filter.byProperty("user_id").equal(userId),
        ),
        limit: 1,
        returnProperties: ["tree_data"],
      });

      const row = objects[0];
      if (!row) return [];
      return parseTurns(row.properties.tree_data);
    });
  }

  async saveTree(
    conversationId: string,
    userId: string,
    tenantId: string,
    title: string,
    treeData: unknown[],
  ): Promise<void> {
    return this.port.retry(async () => {
      const collection = (await this.port.v3()).collections.get<Row>("Conversation");
      // Check if conversation already exists. The object id (needed to replace the
      // row) is `uuid` on the v3 object, not a `_additional` field.
      const { objects } = await collection.query.fetchObjects({
        filters: collection.filter.byProperty("uuid").equal(conversationId),
        limit: 1,
        returnProperties: ["tree_data", "created_at"],
      });
      const existing = objects[0];

      // A title-only save (the inline rename sends an empty rebuild array) must
      // not wipe the transcript: the evaluation view joins every vote back to
      // these turns to show the prompt and the answer that was rated.
      let nextTreeData = Array.isArray(treeData) ? treeData : [];
      if (nextTreeData.length === 0 && existing) {
        const previous = parseTurns(existing.properties.tree_data);
        if (previous.length > 0) nextTreeData = previous;
      }

      if (existing) {
        // Update: delete and recreate
        await collection.data.deleteById(existing.uuid).catch(() => false);
      }

      // Create. The row is replaced rather than updated, so created_at has to be
      // carried over by hand — the old code left it unset on every rewrite, which
      // silently aged every conversation to its last edit.
      const now = new Date().toISOString();
      const properties: Row = {
        uuid: conversationId,
        user_id: userId,
        tenant_id: tenantId,
        title,
        tree_data: JSON.stringify(nextTreeData),
        last_update_time: now,
        created_at: (existing ? asIsoString(existing.properties, "created_at") : undefined) ?? now,
      };
      await collection.data.insert({ properties });
    });
  }

  /**
   * Delete a conversation tree
   */

  async deleteTree(userId: string, conversationId: string): Promise<void> {
    return this.port.retry(async () => {
      const collection = (await this.port.v3()).collections.get<Row>("Conversation");
      const { objects } = await collection.query.fetchObjects({
        filters: Filters.and(
          collection.filter.byProperty("uuid").equal(conversationId),
          collection.filter.byProperty("user_id").equal(userId),
        ),
        limit: 1,
      });

      const row = objects[0];
      if (row) {
        await collection.data.deleteById(row.uuid);
      }
    });
  }

  /**
   * Delete every conversation one reader holds in one tenant — what removing
   * a member owes their transcripts. One filtered delete rather than a page
   * of ids, so a member with more conversations than a page holds is still
   * fully removed.
   */
  async deleteConversationsForUser(userId: string, tenantId: string): Promise<void> {
    const collection = (await this.port.v3()).collections.get<Row>("Conversation");
    await collection.data.deleteMany(
      Filters.and(
        collection.filter.byProperty("user_id").equal(userId),
        collection.filter.byProperty("tenant_id").equal(tenantId),
      ),
    );
  }

  /**
   * Whether a conversation is still stored, under any reader.
   *
   * By id alone, and returning no transcript: a vote can be filed under a
   * second identity — a guest asks, then signs in in the same browser and rates
   * — so a re-run has to ask whether the conversation it is about still exists
   * without knowing who asked it. The caller has already checked that the vote
   * belongs to its tenant; this only answers whether there is anything left.
   */
  async conversationExists(conversationId: string): Promise<boolean> {
    return this.port.retry(async () => {
      const collection = (await this.port.v3()).collections.get<Row>("Conversation");
      const { objects } = await collection.query.fetchObjects({
        filters: collection.filter.byProperty("uuid").equal(conversationId),
        limit: 1,
        returnProperties: ["uuid"],
      });
      return objects.length > 0;
    });
  }

  // ============================================
  // COLLECTION DATA ACCESS (view, object, metadata)
  // ============================================

  /**
   * Build a Weaviate where-filter from a filter_config object.
   * Mirrors: elysia/util/collection.py paginated_collection() filter logic.
   *
   * Supported leaf operators: equal, not_equal, greater_than, less_than,
   * greater_or_equal, less_or_equal, contains, not_contains
   * Compound: { type: "all" | "any", filters: [...] }
   */
}

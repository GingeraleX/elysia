import type { WhereFilter } from "weaviate-ts-client";
import type { ConversationRow, Turn } from "./service";
import type { WeaviateQueryPort } from "./tenant-repository";
import { logInfo } from "../services/pipeline-logger";

const SHOWCASE_FIXTURE_USER_ID = process.env.SHOWCASE_SEED_USER_ID?.trim() || "7b41d9c2f0a84e63b5d1c8a2e9f47036";

const UUID_USER_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Real accounts have UUID ids; guests and the fixture owner are 32-hex device ids. */
function isGuestIdentity(userId: string): boolean {
  const id = String(userId ?? "").trim();
  return id.length > 0 && !UUID_USER_RE.test(id) && id !== SHOWCASE_FIXTURE_USER_ID;
}

/**
 * Conversations: saved trees, per-conversation metadata, the persisted turn
 * list and the guest showcase seeding that runs on first read.
 *
 * The port is the narrow one the tenant repository already takes, so this
 * module never sees the service — only the client and a retry policy.
 */
export class ConversationRepository {
  /** Guests whose showcase rows are being written right now (two tabs, one seed). */
  private readonly showcaseSeeding = new Set<string>();

  constructor(private readonly port: WeaviateQueryPort) {}

  async getSavedTrees(userId: string, tenantId: string): Promise<Record<string, { title: string; last_update_time: string }>> {
    const trees = await this.readSavedTrees(userId, tenantId);

    // A visitor lands here with nothing of their own. Copy the nightly demo in
    // rather than leaving the sidebar empty, and read the list back so the
    // copies are returned by this same call.
    if (Object.keys(trees).length > 0 || !isGuestIdentity(userId)) return trees;

    const seeded = await this.seedShowcaseForGuest(userId, tenantId).catch((err) => {
      console.warn("[showcase] seeding failed — guest sees an empty list:", err instanceof Error ? err.message : err);
      return false;
    });
    return seeded ? this.readSavedTrees(userId, tenantId) : trees;
  }

  private async readSavedTrees(userId: string, tenantId: string): Promise<Record<string, { title: string; last_update_time: string }>> {
    return this.port.retry(async () => {
      const result = await this.port.client.graphql
        .get()
        .withClassName("Conversation")
        .withWhere({
          operator: "And",
          operands: [
            { path: ["user_id"], operator: "Equal", valueString: userId },
            { path: ["tenant_id"], operator: "Equal", valueString: tenantId },
          ],
        })
        .withFields("uuid title last_update_time")
        .do();

      const conversations = result.data?.Get?.Conversation || [];
      const trees: Record<string, { title: string; last_update_time: string }> = {};

      for (const conv of conversations) {
        trees[conv.uuid] = {
          title: conv.title || "Untitled",
          last_update_time: conv.last_update_time || new Date().toISOString(),
        };
      }

      return trees;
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
      ).filter((row) => Array.isArray(row?.tree_data) || String(row?.tree_data ?? "[]").trim() !== "[]");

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

      logInfo(`[showcase] seeded ${fixtures.length} demo conversations + empty chat for guest ${userId.slice(0, 8)}…`);
      return true;
    } finally {
      this.showcaseSeeding.delete(userId);
    }
  }

  /** Deep-enough copy of a transcript: fresh query ids, everything else verbatim. */

  private cloneTurns(raw: unknown): Turn[] {
    let parsed: unknown = raw;
    if (typeof raw === "string") {
      try {
        parsed = JSON.parse(raw);
      } catch {
        return [];
      }
    }
    if (!Array.isArray(parsed)) return [];

    const ids = new Map<string, string>();
    return (parsed as unknown[]).map((turn) => {
      if (!turn || typeof turn !== "object") return turn as Turn;
      const record = turn as Turn;
      const oldId = String(record.query_id ?? "");
      if (!oldId) return { ...record };
      if (!ids.has(oldId)) ids.set(oldId, crypto.randomUUID());
      // The prompt and its answer share one query id; a vote is joined on it.
      return { ...record, query_id: ids.get(oldId) };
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
    await this.port.client.data
      .creator()
      .withClassName("Conversation")
      .withProperties({
        uuid: row.conversationId,
        user_id: row.userId,
        tenant_id: row.tenantId,
        title: row.title,
        tree_data: JSON.stringify(row.turns),
        last_update_time: row.lastUpdateTime,
        created_at: row.createdAt,
      })
      .do();
  }

  /**
   * List stored conversations for diagnostics (all tenants by default).
   *
   * Unlike getSavedTrees (which is scoped to one user and returns metadata
   * only), this returns the raw transcripts so the audit can tell whether a
   * turn still carries the metadata the flow view rebuilds from.
   */

  async listConversations(opts: {
    tenantId?: string;
    userId?: string;
    limit?: number;
  } = {}): Promise<ConversationRow[]> {
    const operands: WhereFilter[] = [];
    if (opts.tenantId) {
      operands.push({ path: ["tenant_id"], operator: "Equal", valueString: opts.tenantId });
    }
    if (opts.userId) {
      operands.push({ path: ["user_id"], operator: "Equal", valueString: opts.userId });
    }

    let query = this.port.client.graphql.get().withClassName("Conversation");
    if (operands.length === 1) query = query.withWhere(operands[0]);
    else if (operands.length > 1) query = query.withWhere({ operator: "And", operands });

    const result = await query
      .withFields("uuid user_id tenant_id title last_update_time tree_data")
      .withLimit(Math.min(opts.limit ?? 200, 5000))
      .do();

    return (result.data?.Get?.Conversation ?? []) as ConversationRow[];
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
    conversationId: string
  ): Promise<{ title: string; rebuild: Turn[] }> {
    return this.port.retry(async () => {
      const result = await this.port.client.graphql
        .get()
        .withClassName("Conversation")
        .withWhere({
          operator: "And",
          operands: [
            { path: ["uuid"], operator: "Equal", valueString: conversationId },
            { path: ["user_id"], operator: "Equal", valueString: userId },
          ],
        })
        .withFields("title tree_data")
        .do();

      const conv = result.data?.Get?.Conversation?.[0];
      if (!conv) return { title: "", rebuild: [] };

      let rebuild: Turn[] = [];
      try {
        const parsed = JSON.parse(conv.tree_data || "[]");
        rebuild = Array.isArray(parsed) ? (parsed as Turn[]) : [];
      } catch {
        rebuild = [];
      }
      return { title: conv.title || "", rebuild };
    });
  }

  /**
   * Load a single conversation tree by conversation ID
   * Returns the rebuild data (array of messages)
   */

  async loadTree(userId: string, conversationId: string): Promise<Turn[]> {
    return this.port.retry(async () => {
      const result = await this.port.client.graphql
        .get()
        .withClassName("Conversation")
        .withWhere({
          operator: "And",
          operands: [
            { path: ["uuid"], operator: "Equal", valueString: conversationId },
            { path: ["user_id"], operator: "Equal", valueString: userId },
          ],
        })
        .withFields("uuid user_id title tree_data _additional { id }")
        .do();

      const conv = result.data?.Get?.Conversation?.[0];
      if (!conv) return [];

      try {
        return JSON.parse(conv.tree_data || "[]") as Turn[];
      } catch {
        return [];
      }
    });
  }

  /**
   * Load a conversation transcript by conversation id alone.
   *
   * A conversation can be rated from a second identity — a guest asks, then
   * signs in in the same browser and votes — but the transcript is stored under
   * the identity that asked. Matching on the uuid (unique, generated by the
   * client) recovers the turns in that case.
   */

  async saveTree(
    conversationId: string,
    userId: string,
    tenantId: string,
    title: string,
    treeData: unknown[]
  ): Promise<void> {
    return this.port.retry(async () => {
      // Check if conversation already exists
      const existing = await this.port.client.graphql
        .get()
        .withClassName("Conversation")
        .withWhere({
          path: ["uuid"],
          operator: "Equal",
          valueString: conversationId,
        })
        .withFields("tree_data _additional { id }")
        .do();

      const existingConv = existing.data?.Get?.Conversation?.[0];

      // A title-only save (the inline rename sends an empty rebuild array) must
      // not wipe the transcript: the evaluation view joins every vote back to
      // these turns to show the prompt and the answer that was rated.
      let nextTreeData = Array.isArray(treeData) ? treeData : [];
      if (nextTreeData.length === 0 && existingConv?.tree_data) {
        try {
          const previous = JSON.parse(existingConv.tree_data);
          if (Array.isArray(previous)) nextTreeData = previous;
        } catch {
          // Unreadable transcript — fall back to the empty array below
        }
      }

      if (existingConv?._additional?.id) {
        // Update: delete and recreate
        await this.port.client.data
          .deleter()
          .withClassName("Conversation")
          .withId(existingConv._additional.id)
          .do()
          .catch(() => {});
      }

      // Create
      await this.port.client.data
        .creator()
        .withClassName("Conversation")
        .withProperties({
          uuid: conversationId,
          user_id: userId,
          tenant_id: tenantId,
          title: title,
          tree_data: JSON.stringify(nextTreeData),
          last_update_time: new Date().toISOString(),
          created_at: existingConv ? undefined : new Date().toISOString(),
        })
        .do();
    });
  }

  /**
   * Delete a conversation tree
   */

  async deleteTree(userId: string, conversationId: string): Promise<void> {
    return this.port.retry(async () => {
      const result = await this.port.client.graphql
        .get()
        .withClassName("Conversation")
        .withWhere({
          operator: "And",
          operands: [
            { path: ["uuid"], operator: "Equal", valueString: conversationId },
            { path: ["user_id"], operator: "Equal", valueString: userId },
          ],
        })
        .withFields("_additional { id }")
        .do();

      const conv = result.data?.Get?.Conversation?.[0];
      if (conv?._additional?.id) {
        await this.port.client.data
          .deleter()
          .withClassName("Conversation")
          .withId(conv._additional.id)
          .do();
      }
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

import { Filters } from "weaviate-client";
import type { WeaviateClient as V3Client, WeaviateField } from "weaviate-client";
import { asIsoString, asNumber, asString } from "./graphql-result";
import type { GraphQLRow } from "./graphql-result";
import type { Turn } from "./turn";
import type { FeedbackHistory } from "@enviria/contracts";
import { parseFeedbackHistory } from "../../domain/feedback/history";

/**
 * Feedback: votes, their aggregates, and the evaluation board's listing.
 *
 * The listing is the reason this is not a one-method repository. A vote is one
 * row; what the board shows is that row joined back to the conversation it was
 * cast on, scoped to a tenant, sorted, and paged. Votes written before the
 * Feedback class carried a tenant are resolved from the voter and patched in the
 * background, so the repair completes the first time each row is seen.
 *
 * The port is wider than the other repositories' because three of those jobs
 * belong to someone else: who owns a user's tenant, and the two ways a
 * transcript can be found.
 */
export interface FeedbackPort {
  v3(): Promise<V3Client>;
  retry<T>(fn: () => Promise<T>): Promise<T>;
  /** The voter's tenant, or null when none can be resolved. */
  resolveTenantForUser(userId: string): Promise<string | null>;
  /** The transcript stored for that (user, conversation) pair. */
  loadTree(userId: string, conversationId: string): Promise<Turn[]>;
  /**
   * The transcript by conversation id alone.
   *
   * A conversation can be rated from a second identity — a guest asks, then
   * signs in in the same browser and votes — but the transcript is stored under
   * the identity that asked.
   */
  loadTreeById(conversationId: string): Promise<Turn[]>;
}

/** Fields are read through coercions; see graphql-result. */
type Row = Record<string, WeaviateField>;

/** A stored Feedback (vote) row. */
interface FeedbackRow {
  user_id: string;
  conversation_id: string;
  query_id: string;
  tenant_id?: string | null;
  feedback?: number;
  created_at?: string;
  /** The turn's history, kept with the rating. */
  history?: string | null;
  _additional?: { id?: string };
  [key: string]: unknown;
}

function toFeedbackRow(row: GraphQLRow, objectId?: string): FeedbackRow {
  return {
    user_id: asString(row, "user_id") ?? "",
    conversation_id: asString(row, "conversation_id") ?? "",
    query_id: asString(row, "query_id") ?? "",
    tenant_id: asString(row, "tenant_id"),
    feedback: asNumber(row, "feedback"),
    created_at: asIsoString(row, "created_at"),
    history: asString(row, "history"),
    _additional: objectId ? { id: objectId } : undefined,
  };
}

/**
 * A vote, read back with the history it kept.
 *
 * The history is what makes the vote replayable: the question, the answer and
 * the trace of the turn it was cast on.
 */
export interface StoredVote {
  /** The rating the reader gave. */
  feedback: number;
  /** The tenant the vote belongs to. */
  tenant_id: string;
  /** The turn's history, when the vote kept one. */
  history: FeedbackHistory | null;
}

/** One row of the evaluation board — a vote joined back to its transcript. */
export interface FeedbackListItem {
  _uuid?: string;
  user_id?: string;
  conversation_id?: string;
  query_id?: string;
  feedback: number;
  feedback_date: string;
  user_prompt: string;
  assistant_response: string;
  conversation_history: { role?: string; content: string }[];
  time_taken_seconds: number | null;
  base_lm_used: string | null;
  complex_lm_used: string | null;
  route: string[];
  reasoning: string;
  collections: unknown;
  tasks_completed: unknown[];
  action_information: unknown[];
}

/** The aggregate the evaluation chart draws: totals, by value, and by day. */
export interface FeedbackMetadata {
  total_feedback: number;
  feedback_by_value: { positive: number; negative: number; superpositive: number };
  feedback_by_date: Record<
    string,
    { mean: number; count: number; positive: number; negative: number; superpositive: number }
  >;
}

function toVoteItem(properties: Row): { feedback: number; created_at: string } {
  return {
    feedback: asNumber(properties, "feedback") ?? 0,
    created_at: asIsoString(properties, "created_at") ?? "",
  };
}

/**
 * Roll a set of votes up into the board's aggregate. Shared by the per-user and
 * per-tenant reads so the two always bucket a vote the same way: 2 is very
 * positive, 1 positive, 0 or less negative; days are the ISO date prefix.
 */
function aggregateFeedback(items: { feedback: number; created_at: string }[]): FeedbackMetadata {
  const feedback_by_value = { positive: 0, negative: 0, superpositive: 0 };
  const feedback_by_date: Record<
    string,
    {
      mean: number;
      count: number;
      positive: number;
      negative: number;
      superpositive: number;
      sum: number;
    }
  > = {};

  for (const item of items) {
    const val = item.feedback ?? 0;
    if (val === 2) feedback_by_value.superpositive++;
    else if (val === 1) feedback_by_value.positive++;
    else if (val <= 0) feedback_by_value.negative++;

    // Group by day. The bucket is created on first sight, so the read below
    // cannot miss: an index-signature lookup would still be `| undefined`.
    const day = item.created_at ? (item.created_at.split("T")[0] ?? "unknown") : "unknown";
    const existing = feedback_by_date[day];
    if (!existing) {
      feedback_by_date[day] = {
        mean: 0,
        count: 0,
        positive: 0,
        negative: 0,
        superpositive: 0,
        sum: 0,
      };
    }
    const d = feedback_by_date[day];
    if (!d) continue;
    d.count++;
    d.sum += val;
    if (val === 2) d.superpositive++;
    else if (val === 1) d.positive++;
    else if (val <= 0) d.negative++;
    d.mean = d.sum / d.count;
  }

  // Strip the internal running sum from the public shape.
  const cleaned: FeedbackMetadata["feedback_by_date"] = {};
  for (const [day, data] of Object.entries(feedback_by_date)) {
    const { sum: _sum, ...rest } = data;
    cleaned[day] = rest;
  }

  return { total_feedback: items.length, feedback_by_value, feedback_by_date: cleaned };
}

export class FeedbackStore {
  constructor(private readonly port: FeedbackPort) {}

  async saveFeedback(params: {
    user_id: string;
    conversation_id: string;
    query_id: string;
    feedback: number;
    tenant_id?: string | null;
    /**
     * The turn's history, kept with the rating.
     *
     * A rating with no history attached is a number nobody can act on: there is
     * no answer to compare, and nothing to replay. Absent on a vote cast on a
     * turn the store cannot see.
     */
    history?: FeedbackHistory | null;
  }): Promise<void> {
    const { user_id, conversation_id, query_id, feedback } = params;

    // Tag the vote with a tenant so the evaluation board can isolate it.
    // Guests resolve to the showcase tenant (resolveTenantForUser's fallback),
    // which keeps their votes visible instead of orphaning them.
    let tenantId = params.tenant_id ?? null;
    if (!tenantId) {
      try {
        tenantId = await this.port.resolveTenantForUser(user_id);
      } catch {
        tenantId = null; // list-time backfill will repair the row
      }
    }

    // Check if feedback already exists for this query — delete it first to avoid duplicates
    try {
      const collection = (await this.port.v3()).collections.get<Row>("Feedback");
      const { objects } = await collection.query.fetchObjects({
        filters: Filters.and(
          collection.filter.byProperty("user_id").equal(user_id),
          collection.filter.byProperty("query_id").equal(query_id),
        ),
        limit: 1,
      });

      const existingId = objects[0]?.uuid;
      if (existingId) {
        await collection.data.deleteById(existingId);
      }
    } catch {
      // ignore — just proceed to create
    }

    await (await this.port.v3()).collections.get<Row>("Feedback").data.insert({
      properties: {
        uuid: `${user_id}-${conversation_id}-${query_id}`,
        user_id,
        tenant_id: tenantId ?? "",
        conversation_id,
        query_id,
        feedback,
        created_at: new Date().toISOString(),
        // The history travels with the rating, as one text property holding the
        // JSON. A vote with no history keeps an empty one rather than the
        // property being absent, so every row reads the same way.
        history: params.history ? JSON.stringify(params.history) : "",
      },
    });
  }

  /**
   * The vote cast on a turn, with the history it kept.
   *
   * Null when nobody voted on that turn: a replay of a vote that was never
   * cast is not a replay.
   *
   * The read is by the vote's own key — the reader, the conversation and the
   * turn — and the tenant is returned with it rather than filtered on: whether
   * the vote may be replayed is a decision for the caller that knows who is
   * asking, not one this row can answer on its own.
   */
  async loadFeedback(params: {
    user_id: string;
    conversation_id: string;
    query_id: string;
  }): Promise<StoredVote | null> {
    const { user_id, conversation_id, query_id } = params;
    const collection = (await this.port.v3()).collections.get<Row>("Feedback");
    const { objects } = await collection.query.fetchObjects({
      filters: Filters.and(
        collection.filter.byProperty("user_id").equal(user_id),
        collection.filter.byProperty("conversation_id").equal(conversation_id),
        collection.filter.byProperty("query_id").equal(query_id),
      ),
      limit: 1,
      returnProperties: [
        "user_id",
        "conversation_id",
        "query_id",
        "tenant_id",
        "feedback",
        "history",
      ],
    });
    const found = objects[0];
    if (!found) return null;
    const row = toFeedbackRow(found.properties, found.uuid);
    return {
      feedback: row.feedback ?? 0,
      tenant_id: row.tenant_id ?? "",
      history: parseFeedbackHistory(row.history),
    };
  }

  /**
   * The ratings one reader cast on the turns of one conversation.
   *
   * A rating is stored with the turn it was cast on, and a chat that cannot
   * read it back shows the reader no rating on an answer they rated — the
   * vote exists, the button does not know. So the votes travel with the
   * transcript they belong to.
   *
   * The read is by the reader and the conversation: a rating is the reader's
   * own, and nobody else's ratings are handed out with it.
   */
  async feedbackForConversation(
    userId: string,
    conversationId: string,
  ): Promise<Record<string, number>> {
    const collection = (await this.port.v3()).collections.get<Row>("Feedback");
    const { objects } = await collection.query.fetchObjects({
      filters: Filters.and(
        collection.filter.byProperty("user_id").equal(userId),
        collection.filter.byProperty("conversation_id").equal(conversationId),
      ),
      limit: 1_000,
      returnProperties: ["query_id", "feedback"],
    });

    const votes: Record<string, number> = {};
    for (const object of objects) {
      const row = toFeedbackRow(object.properties, object.uuid);
      // A vote without a turn cannot be shown on one.
      if (!row.query_id) continue;
      // Zero is a rating ("disliked"), not the absence of one.
      votes[row.query_id] = row.feedback ?? 0;
    }
    return votes;
  }

  /**
   * Delete user feedback for a specific query
   */
  async deleteFeedback(params: {
    user_id: string;
    conversation_id: string;
    query_id: string;
  }): Promise<void> {
    const { user_id, query_id } = params;

    const collection = (await this.port.v3()).collections.get<Row>("Feedback");
    const { objects } = await collection.query.fetchObjects({
      filters: Filters.and(
        collection.filter.byProperty("user_id").equal(user_id),
        collection.filter.byProperty("query_id").equal(query_id),
      ),
      limit: 1,
    });

    const id = objects[0]?.uuid;
    if (id) {
      await collection.data.deleteById(id);
    }
  }

  /**
   * Delete every vote cast on a conversation, with the history each kept.
   *
   * Deleting the transcript alone left the answers readable: a vote carries the
   * whole turn as JSON, and the re-run reads it back. Scoped by reader as well
   * as conversation, so one reader deleting a conversation cannot clear
   * another reader's ratings of it.
   *
   * One filtered delete rather than a page of ids: a conversation with more
   * turns than the page holds would otherwise keep the votes past the cap.
   */
  async deleteFeedbackForConversation(userId: string, conversationId: string): Promise<void> {
    const collection = (await this.port.v3()).collections.get<Row>("Feedback");
    await collection.data.deleteMany(
      Filters.and(
        collection.filter.byProperty("user_id").equal(userId),
        collection.filter.byProperty("conversation_id").equal(conversationId),
      ),
    );
  }

  /**
   * Delete every vote one reader cast — the rest of what removing a member
   * owes their data. A vote carries the whole turn as JSON, so leaving the
   * votes behind would keep the removed member's answers readable.
   */
  async deleteFeedbackForUser(userId: string): Promise<void> {
    const collection = (await this.port.v3()).collections.get<Row>("Feedback");
    await collection.data.deleteMany(collection.filter.byProperty("user_id").equal(userId));
  }

  /**
   * Get aggregated feedback metadata for a user
   * Returns total count, breakdown by value, and breakdown by date
   */
  async getFeedbackMetadata(userId: string): Promise<FeedbackMetadata> {
    const collection = (await this.port.v3()).collections.get<Row>("Feedback");
    const { objects } = await collection.query.fetchObjects({
      filters: collection.filter.byProperty("user_id").equal(userId),
      limit: 10_000,
      returnProperties: ["feedback", "created_at"],
    });
    return aggregateFeedback(objects.map((object) => toVoteItem(object.properties)));
  }

  /**
   * The same aggregate for a whole tenant — every vote cast by the space's
   * members. The admin evaluation board draws its summary chart from this, and
   * the board's list sits right below it, so the two must count the same votes:
   * a legacy row the list resolves to this tenant is a vote the summary counts,
   * not a strict `tenant_id` match that silently drops it.
   */
  async getFeedbackMetadataByTenant(tenantId: string): Promise<FeedbackMetadata> {
    const collection = (await this.port.v3()).collections.get<Row>("Feedback");
    const { objects } = await collection.query.fetchObjects({
      limit: 10_000,
      returnProperties: ["user_id", "tenant_id", "feedback", "created_at"],
    });
    const tenantOf = this.tenantResolver();
    const votes: { feedback: number; created_at: string }[] = [];
    for (const object of objects) {
      const row = toFeedbackRow(object.properties, object.uuid);
      if ((await tenantOf(row)) !== tenantId) continue;
      votes.push({ feedback: row.feedback ?? 0, created_at: row.created_at ?? "" });
    }
    return aggregateFeedback(votes);
  }

  /**
   * Resolve a row's tenant, repairing rows written before the Feedback class
   * carried one. The voter's tenant is looked up once per reader and patched
   * onto the row in the background, so the repair completes the first time each
   * row is seen. Shared by the list and the summary so the board and its chart
   * always agree on which votes belong to a tenant.
   */
  private tenantResolver(): (row: FeedbackRow) => Promise<string | null> {
    const tenantByVoter = new Map<string, string | null>();
    return async (row) => {
      if (row.tenant_id) return String(row.tenant_id);
      if (!tenantByVoter.has(row.user_id)) {
        let resolved: string | null;
        try {
          resolved = await this.port.resolveTenantForUser(row.user_id);
        } catch {
          resolved = null;
        }
        tenantByVoter.set(row.user_id, resolved);
        if (resolved && row._additional?.id) {
          const collection = (await this.port.v3()).collections.get<Row>("Feedback");
          void collection.data
            .update({
              id: row._additional.id,
              properties: { tenant_id: resolved },
            })
            .catch(() => {}); // fire-and-forget repair
        }
      }
      return tenantByVoter.get(row.user_id) ?? null;
    };
  }

  /**
   * List feedback with the query snapshot the evaluation UI renders.
   *
   * Unlike the generic collections viewer, this reads the Feedback class
   * directly: Feedback is not a tenant data collection, so routing it through
   * /collections/:user_id/view/... hits the membership gate and returns an
   * empty page for anyone without a tenant (guests vote with their device
   * fingerprint, which owns no tenant).
   *
   * Prompt, transcript, timing and models are recovered by joining each vote to
   * the Conversation transcript it was cast on. Turns store query_id +
   * timestamp, and newer turns also carry tool/model/duration, so votes cast
   * before those fields existed still render what can be recovered.
   */
  async listFeedback(
    opts: {
      page_size?: number;
      page_number?: number;
      sort_on?: string;
      ascending?: boolean;
      filter?: string;
      /** When set (even to ""), only votes belonging to this tenant are returned; null/undefined = no scope. */
      tenant_id?: string | null;
    } = {},
  ): Promise<{ properties: Record<string, string>; items: FeedbackListItem[]; total: number }> {
    const pageSize = Math.min(Math.max(Math.trunc(opts.page_size ?? 20), 1), 200);
    const pageNumber = Math.max(Math.trunc(opts.page_number ?? 1), 1);
    const feedbackFilter = opts.filter ?? "all";
    const sortOn = opts.sort_on === "time_taken_seconds" ? "time_taken_seconds" : "feedback_date";
    const ascending = opts.ascending === true;
    // "" is a valid scope meaning "matches nothing" — only null/undefined
    // leaves the list unscoped (admin cross-tenant view).
    const tenantScoped = opts.tenant_id !== null && opts.tenant_id !== undefined;
    const tenantFilter = opts.tenant_id ?? "";

    const readAll = await this.port.retry(async () => {
      const collection = (await this.port.v3()).collections.get<Row>("Feedback");
      const { objects } = await collection.query.fetchObjects({
        limit: 10_000,
        returnProperties: [
          "user_id",
          "tenant_id",
          "conversation_id",
          "query_id",
          "feedback",
          "created_at",
        ],
      });
      return objects;
    });

    const rows = readAll.map((object) => toFeedbackRow(object.properties, object.uuid));

    // Votes written before the Feedback class had tenant_id carry none; the
    // shared resolver looks them up from the voter and repairs them.
    const tenantOf = this.tenantResolver();

    // Feedback values: 2 = very positive, 1 = positive, 0 (or less) = negative.
    const matchesFilter = (value: number): boolean => {
      if (feedbackFilter === "positive") return value === 1;
      if (feedbackFilter === "negative") return value <= 0;
      if (feedbackFilter === "very_positive") return value === 2;
      return true;
    };

    // Several votes usually share one conversation — load each transcript once.
    const transcripts = new Map<string, Turn[]>();
    const transcriptFor = async (userId: string, conversationId: string): Promise<Turn[]> => {
      const key = `${userId}:${conversationId}`;
      if (!transcripts.has(key)) {
        let turns: Turn[];
        try {
          const loaded = await this.port.loadTree(userId, conversationId);
          turns = Array.isArray(loaded) ? loaded : [];
        } catch {
          turns = [];
        }
        // The voter may not be the identity that owns the transcript.
        if (turns.length === 0) {
          turns = await this.port.loadTreeById(conversationId);
        }
        transcripts.set(key, turns);
      }
      return transcripts.get(key)!;
    };

    const items: FeedbackListItem[] = [];

    for (const row of rows) {
      const value = Number(row.feedback ?? 0);
      if (!matchesFilter(value)) continue;

      // Tenant isolation happens before the expensive transcript join, so
      // other tenants' conversations are never even loaded.
      if (tenantScoped) {
        const rowTenant = await tenantOf(row);
        if (rowTenant !== tenantFilter) continue;
      }

      const turns = await transcriptFor(row.user_id, row.conversation_id);
      const userIndex = turns.findIndex(
        (turn) => turn?.query_id === row.query_id && turn?.role === "user",
      );
      const userTurn = userIndex >= 0 ? turns[userIndex] : null;
      const assistantIndex = turns.findIndex(
        (turn) => turn?.query_id === row.query_id && turn?.role === "assistant",
      );
      const assistantTurn = assistantIndex >= 0 ? turns[assistantIndex] : null;

      // Everything up to and including the rated answer — the evaluator needs
      // the exchange itself, not just the turns that preceded it.
      const historyEnd = assistantIndex >= 0 ? assistantIndex + 1 : turns.length;
      const conversationHistory = turns
        .slice(0, historyEnd)
        .filter((turn) => turn?.role === "user" || turn?.role === "assistant")
        .map((turn) => ({ role: turn.role, content: String(turn.content ?? "") }));

      // duration_ms is recorded by the query pipeline; older turns stored both
      // halves with the same timestamp, so there is no duration to recover.
      let seconds: number | null = null;
      if (assistantTurn?.duration_ms != null) {
        seconds = Math.round(Number(assistantTurn.duration_ms) / 100) / 10;
      } else if (userTurn?.timestamp && assistantTurn?.timestamp) {
        const delta =
          new Date(assistantTurn.timestamp).getTime() - new Date(userTurn.timestamp).getTime();
        if (delta > 0) seconds = Math.round(delta / 1000);
      }

      items.push({
        _uuid: row._additional?.id,
        user_id: row.user_id,
        conversation_id: row.conversation_id,
        query_id: row.query_id,
        feedback: value,
        feedback_date: row.created_at ?? "",
        user_prompt: userTurn?.content ?? "",
        assistant_response: assistantTurn?.content ?? "",
        conversation_history: conversationHistory,
        time_taken_seconds: seconds,
        base_lm_used: assistantTurn?.base_model ?? null,
        complex_lm_used: assistantTurn?.complex_model ?? null,
        route: assistantTurn?.tool ? [String(assistantTurn.tool)] : [],
        reasoning: assistantTurn?.reasoning ?? "",
        collections: assistantTurn?.collections ?? [],
        tasks_completed: [],
        action_information: [],
      });
    }

    items.sort((a, b) => {
      const aValue =
        sortOn === "time_taken_seconds"
          ? (a.time_taken_seconds ?? 0)
          : new Date(a.feedback_date).getTime() || 0;
      const bValue =
        sortOn === "time_taken_seconds"
          ? (b.time_taken_seconds ?? 0)
          : new Date(b.feedback_date).getTime() || 0;
      return ascending ? aValue - bValue : bValue - aValue;
    });

    const start = (pageNumber - 1) * pageSize;

    return {
      properties: {
        user_prompt: "Prompt",
        feedback_date: "Date",
        time_taken_seconds: "Time",
        feedback: "Feedback",
        user_id: "User",
        query_id: "Query",
      },
      items: items.slice(start, start + pageSize),
      total: items.length,
    };
  }
}

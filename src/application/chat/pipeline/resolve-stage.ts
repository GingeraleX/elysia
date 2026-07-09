import type { ChatTurnService } from "../chat-turn-port";
import type { AccountStatus } from "../../../infrastructure/persistence/repositories/account-repository";
import type { QuotaStore } from "../../../infrastructure/persistence/repositories/quota-repository";
import { consumeGuestMessage, clientIp } from "../../tenancy/guest-quota";
import { detectLocale, getMessages } from "../../../domain/locales";
import type { FrameSender } from "./frame-sender";
import { logWarn } from "../../../shared/pipeline-logger";

export interface ResolveStageInput {
  service: ChatTurnService;
  ws: unknown;
  emit: FrameSender;
  userId: string;
  conversationId: string;
  queryId: string;
  query: string;
  locale: string;
  requestedCollections: string[];
  quotaStore: QuotaStore;
  accountStatus: (id: string) => Promise<AccountStatus | null>;
}

export type ResolveStageResult =
  | { admitted: false }
  | {
      admitted: true;
      /** Collections the caller may actually search. */
      collectionNames: string[];
      /** Wall clock at admission, persisted with the answer. */
      startedAt: number;
      /** Interface language, also handed to the system prompt. */
      messages: ReturnType<typeof getMessages>;
      /**
       * False for device fingerprints, missing or non-APPROVED rows and failed
       * lookups — everything the quota stage treats as a guest. The mode stage
       * pins such callers to cloud.
       */
      approved: boolean;
    };

/**
 * Admit a turn and decide what it may look at.
 *
 * Resolves the requested collections against what the caller can see, applies
 * the guest quota, then emits the status and NER frames. A refusal is a normal
 * outcome, not an error: the caller gets the denial frame and the turn ends.
 */
export async function resolveTurn(input: ResolveStageInput): Promise<ResolveStageResult> {
  const { service, emit, userId, conversationId, queryId, query } = input;

  // ── Collection resolution ──────────────────────────────────────────────
  // An empty list is not "search nothing". The chat selector sends [] when it
  // has nothing selected yet, and it can keep names that were renamed or
  // dropped after its cached list was built. Resolve to what the caller can
  // actually see: drop unknown names, and fall back to the visible set.
  let collectionNames = Array.isArray(input.requestedCollections)
    ? input.requestedCollections
        .filter((n) => typeof n === "string" && n.trim())
        .map((n) => n.trim())
    : [];

  try {
    const scopeTenant = await service.resolveTenantForUser(userId);
    if (scopeTenant) {
      const visible: string[] = (await service.getTenantCollections(scopeTenant))
        .map(
          (c: { weaviate_collection_name?: string; name?: string }) =>
            c.weaviate_collection_name || c.name || "",
        )
        .filter(Boolean);
      const visibleSet = new Set(visible);
      const kept = collectionNames.filter((n) => visibleSet.has(n));
      const dropped = collectionNames.filter((n) => !visibleSet.has(n));
      if (dropped.length > 0) {
        logWarn(
          `[query] dropping ${dropped.length} collection(s) not visible to ${userId}: ${dropped.join(", ")}`,
        );
      }
      if (kept.length === 0 && visible.length > 0) {
        collectionNames = visible;
      } else {
        collectionNames = kept;
      }
    }
  } catch (scopeErr) {
    // Never break chat over this — keep whatever the client sent.
    logWarn("[query] collection scope resolution failed:", (scopeErr as Error).message);
  }

  const startedAt = Date.now();
  const messages = getMessages(detectLocale(input.locale));

  // ── Guest quota ───────────────────────────────────────────────────────
  // `userId` is a device fingerprint for visitors and a real UUID for signed-in
  // callers. Only the latter exists in Postgres, so a lookup miss means "guest"
  // — capped per device AND per client IP. A row that is no longer APPROVED
  // (revoked after login, still holding an unexpired JWT) is capped the same way.
  let approved = false;
  try {
    const knownUser = await input.accountStatus(userId);
    approved = !!knownUser && String(knownUser.status || "APPROVED").toUpperCase() === "APPROVED";
  } catch (statusErr) {
    // An unreadable row is not a licence to spend account budget — fall through
    // as a guest, which also pins the turn to cloud.
    logWarn("[guest-quota] status lookup failed:", (statusErr as Error).message);
  }
  if (!approved) {
    try {
      const ip = clientIp(
        (input.ws as { data?: { request?: { headers?: unknown } } })?.data?.request?.headers,
      );
      const quota = await consumeGuestMessage({
        quotaStore: input.quotaStore,
        fingerprint: userId,
        ip,
      });
      if (!quota.allowed) {
        emit({
          type: "error",
          id: queryId,
          user_id: userId,
          conversation_id: conversationId,
          query_id: queryId,
          payload: {
            text: messages.chat.guestLimitReached
              .replace("{limit}", String(quota.limit))
              .replace("{resets}", quota.resetsAt.slice(11, 16)),
            error: "guest_limit_reached",
            // The quota travels as data as well as in the sentence: the dialog
            // that offers the way forward has to show which limit was reached,
            // how big it is and when it rolls over.
            quota: {
              limit: quota.limit,
              resets_at: quota.resetsAt,
              scope: quota.scope,
            },
          },
        });
        return { admitted: false };
      }
    } catch (quotaErr) {
      // Never break chat because the counter failed.
      logWarn("[guest-quota] check failed, allowing request:", (quotaErr as Error).message);
    }
  }

  emit({
    type: "status",
    id: queryId,
    user_id: userId,
    conversation_id: conversationId,
    query_id: queryId,
    payload: { text: messages.chat.statusThinking, error: "" },
  });

  // ── NER pre-response (immediate, no LLM needed) ────────────────────────
  // Simple regex NER — same logic as POST /util/ner.
  const NER_STOP = new Set([
    "a",
    "an",
    "the",
    "and",
    "or",
    "but",
    "in",
    "on",
    "at",
    "to",
    "for",
    "of",
    "with",
    "by",
    "from",
    "is",
    "are",
    "was",
    "were",
  ]);
  const nerEntityRe = /\b([A-Z][a-z]+(?:\s+[A-Z][a-z]+)+|[A-Z]{2,})\b/g;
  const nerNounRe = /\b([a-zA-Z]{3,})\b/g;
  const entitySpans: [number, number][] = [];
  const nounSpans: [number, number][] = [];
  let match: RegExpExecArray | null;
  while ((match = nerEntityRe.exec(query)) !== null)
    entitySpans.push([match.index, match.index + match[0].length]);
  while ((match = nerNounRe.exec(query)) !== null) {
    // A capture group is `string | undefined`: the noun pattern has one, but the
    // compiler cannot know that, and an absent group must not throw here.
    const noun = match[1] ?? "";
    if (!NER_STOP.has(noun.toLowerCase())) nounSpans.push([match.index, match.index + noun.length]);
  }
  emit({
    type: "ner",
    id: queryId,
    user_id: userId,
    conversation_id: conversationId,
    query_id: queryId,
    payload: { text: query, entity_spans: entitySpans, noun_spans: nounSpans, error: "" },
  });

  return { admitted: true, collectionNames, startedAt, messages, approved };
}

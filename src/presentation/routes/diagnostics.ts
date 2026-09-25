/**
 * Conversation diagnostics — audit, repair and wipe for EVERY tenant.
 *
 * Why this exists: the flow view is rebuilt from the transcript, and the
 * transcript only carries what the pipeline recorded at the time. Conversations
 * written before the tree/metadata fixes therefore cannot show their branches,
 * and titles written by the old "first five words" logic read as truncated
 * sentences. Rather than leaving users with silently broken history, this route
 * reports what is wrong per conversation and repairs (or removes) it.
 *
 * All endpoints are OWNER-only (same gate as /admin/users) and cover every
 * tenant: guests are just rows whose user_id is a device fingerprint.
 *
 *   GET  /admin/conversations/audit?tenant_id=&limit=&user_id=
 *   POST /admin/conversations/repair   { conversation_ids?, tenant_id?, dry_run? }
 *   POST /admin/conversations/wipe     { conversation_ids?, tenant_id?, only_unrepairable?, dry_run? }
 */

import type { DecoratedApp } from "../../app/base";
import { requireOwner } from "./admin-users";
import type { ConversationPort } from "./route-deps";
import { isBrokenTitle, sanitizeTitle } from "../../application/chat/conversation-title";
import { purgeRawAuditForConversation } from "../../application/chat/raw-audit";
import {
  TOOL_SPECS,
  isToolName,
  primaryOutcome,
  type ToolName,
} from "../../domain/graph/tool-registry";
import { STATUS_BY_CODE } from "../http/errors";

interface AuditIssue {
  kind: string;
  detail: string;
}

interface AuditedConversation {
  conversation_id: string;
  user_id: string;
  tenant_id: string;
  title: string;
  turns: number;
  last_update_time?: string;
  tools: string[];
  issues: AuditIssue[];
  /** true when repair can restore titles + flow metadata */
  repairable: boolean;
  /** first user prompt, used as the deterministic title fallback */
  first_question?: string;
}

/** A stored Conversation row as returned by WeaviateService.listConversations. */
interface ConversationRow {
  uuid: string;
  user_id: string;
  tenant_id?: string | null;
  title?: string | null;
  tree_data?: unknown;
  last_update_time?: string;
  [key: string]: unknown;
}

/** One turn of a stored transcript. */
interface TranscriptTurn {
  role?: string;
  content?: unknown;
  tool?: unknown;
  tool_node?: unknown;
  tool_message?: unknown;
  reasoning?: unknown;
  query_id?: unknown;
  [key: string]: unknown;
}

/** Minimal Elysia context shape the OWNER guard needs. */
interface DiagContext {
  set: { status?: number | string };
  headers?: Record<string, string | undefined>;
  request?: Request;
}

function isValidToolName(tool: unknown): tool is ToolName {
  return isToolName(tool);
}

/** Structural check + problem list for one stored transcript. */
function auditConversation(row: ConversationRow): AuditedConversation {
  const rebuild: TranscriptTurn[] = Array.isArray(row.tree_data)
    ? row.tree_data
    : safeParse(row.tree_data);
  const issues: AuditIssue[] = [];

  const assistantTurns = rebuild.filter((t) => t?.role === "assistant");
  const userTurns = rebuild.filter((t) => t?.role === "user");
  const firstQuestion = userTurns[0]?.content ? String(userTurns[0].content) : undefined;

  if (rebuild.length === 0) {
    issues.push({ kind: "empty", detail: "transcript is empty" });
  } else if (assistantTurns.length === 0 && userTurns.length > 0) {
    issues.push({ kind: "no_answers", detail: "questions without answers" });
  }
  if (rebuild.length > 0 && assistantTurns.length !== userTurns.length) {
    issues.push({
      kind: "unbalanced",
      detail: `${userTurns.length} questions vs ${assistantTurns.length} answers`,
    });
  }
  if (rebuild.some((t) => typeof t?.content !== "string")) {
    issues.push({ kind: "corrupt", detail: "a turn has no text content" });
  }

  for (const turn of assistantTurns) {
    if (!isValidToolName(turn.tool)) {
      issues.push({
        kind: "missing_tool",
        detail: `turn ${String(turn.query_id ?? "?").slice(0, 8)} has tool=${JSON.stringify(turn.tool)}`,
      });
      continue;
    }
    const expected = primaryOutcome(turn.tool);
    const node = typeof turn.tool_node === "string" ? turn.tool_node : "";
    if (!node) {
      issues.push({
        kind: "missing_tool_node",
        detail: `turn ${String(turn.query_id ?? "?").slice(0, 8)} has no tool_node`,
      });
    } else if (!TOOL_SPECS[turn.tool as ToolName].outcomes.includes(node)) {
      issues.push({
        kind: "bad_tool_node",
        detail: `${node} is not an outcome of ${turn.tool} (expected ${expected})`,
      });
    }
    if (typeof turn.tool_message !== "string" || !turn.tool_message) {
      issues.push({
        kind: "missing_tool_message",
        detail: `turn ${String(turn.query_id ?? "?").slice(0, 8)} has no tool_message`,
      });
    }
  }

  // A title this pipeline would produce for the same question is the target
  // shape, so repairing is idempotent: rerunning the audit must not keep
  // reporting the title it just wrote as broken.
  const canonicalTitle = firstQuestion ? sanitizeTitle("", firstQuestion) : "";
  if (isBrokenTitle(row.title, firstQuestion) && row.title !== canonicalTitle) {
    issues.push({ kind: "bad_title", detail: `stored title ${JSON.stringify(row.title ?? "")}` });
  }

  const fatal = issues.some(
    (i) => i.kind === "empty" || i.kind === "corrupt" || i.kind === "no_answers",
  );
  return {
    conversation_id: row.uuid,
    user_id: row.user_id,
    tenant_id: row.tenant_id ?? "",
    title: row.title ?? "",
    turns: assistantTurns.length,
    last_update_time: row.last_update_time,
    tools: [...new Set(assistantTurns.map((t) => String(t.tool ?? "?")))],
    issues,
    repairable: !fatal,
    first_question: firstQuestion,
  };
}

function safeParse(raw: unknown): TranscriptTurn[] {
  if (typeof raw !== "string") return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/** Rewrite a transcript so the flow view can rebuild every turn. */
function repairTranscript(
  rebuild: TranscriptTurn[],
  conversationTitle: string,
  firstQuestion?: string,
) {
  const repaired = rebuild.map((turn) => {
    if (turn?.role !== "assistant") return turn;

    // Transcripts written before the pipeline recorded the tool cannot say
    // which branch ran. Leave the turn alone instead of inventing "query" and
    // painting a path that may never have been taken — the title fix below is
    // still applied to the conversation.
    if (!isValidToolName(turn.tool)) return turn;

    const tool: ToolName = turn.tool;
    const expected = TOOL_SPECS[tool].outcomes;
    const node =
      typeof turn.tool_node === "string" && expected.includes(turn.tool_node)
        ? turn.tool_node
        : primaryOutcome(tool);

    return {
      ...turn,
      tool,
      tool_node: node,
      // The old records kept only the decision reasoning. It is still the best
      // description of why this branch ran, so promote it to the node text.
      tool_message: turn.tool_message || turn.reasoning || "",
      reasoning: turn.reasoning ?? "",
    };
  });

  const storedTitleWords = (conversationTitle ?? "").trim().split(/\s+/).filter(Boolean).length;

  return {
    rebuild: repaired,
    // Titles written by the old "first five words of the latest query" logic are
    // rebuilt from the first question. Anything longer is treated as a manual
    // rename and left untouched.
    title:
      isBrokenTitle(conversationTitle, firstQuestion) && storedTitleWords <= 8
        ? sanitizeTitle("", firstQuestion ?? "")
        : sanitizeTitle(conversationTitle ?? "", firstQuestion ?? ""),
  };
}

export function createDiagnosticsRoutes(app: DecoratedApp, weaviateService: ConversationPort) {
  /** Resolve the OWNER caller, mirroring /admin/users. */
  const guardOwner = async (ctx: DiagContext) => {
    const guard = await requireOwner(ctx);
    if (!guard) {
      ctx.set.status = STATUS_BY_CODE.unauthorized;
      return {
        ok: false as const,
        response: { success: false, message: "Authentication required" },
      };
    }
    if (guard.denied) return { ok: false as const, response: guard.body };
    return { ok: true as const, actor: guard.actor };
  };

  // GET /admin/conversations/audit
  const d1 = app.get("/admin/conversations/audit", async (ctx) => {
    const guard = await guardOwner(ctx);
    if (!guard.ok) return guard.response;

    const query = ctx.query as { tenant_id?: string; user_id?: string; limit?: string };
    const tenantId: string | undefined = query?.tenant_id || undefined;
    const userId: string | undefined = query?.user_id || undefined;
    const limit = Math.min(Number(query?.limit) || 200, 1000);

    let rows: ConversationRow[];
    try {
      rows = await weaviateService.listConversations({ tenantId, userId, limit });
    } catch (err) {
      ctx.set.status = STATUS_BY_CODE.internal;
      return { success: false, message: (err as Error).message, conversations: [] };
    }

    const conversations = rows.map(auditConversation);
    const summary = {
      conversations: conversations.length,
      clean: conversations.filter((c) => c.issues.length === 0).length,
      repairable: conversations.filter((c) => c.issues.length > 0 && c.repairable).length,
      unrepairable: conversations.filter((c) => !c.repairable).length,
      by_tenant: conversations.reduce((acc: Record<string, number>, c) => {
        acc[c.tenant_id || "(none)"] = (acc[c.tenant_id || "(none)"] ?? 0) + 1;
        return acc;
      }, {}),
      by_tool: conversations.reduce((acc: Record<string, number>, c) => {
        for (const tool of c.tools) acc[tool] = (acc[tool] ?? 0) + 1;
        return acc;
      }, {}),
    };

    return { success: true, summary, conversations };
  });

  // POST /admin/conversations/repair
  const d2 = d1.post("/admin/conversations/repair", async (ctx) => {
    const guard = await guardOwner(ctx);
    if (!guard.ok) return guard.response;

    const body = (ctx.body ?? {}) as {
      conversation_ids?: string[];
      tenant_id?: string;
      dry_run?: boolean;
    };
    const dryRun = body.dry_run !== false;

    let rows: ConversationRow[];
    try {
      rows = body.conversation_ids?.length
        ? await weaviateService
            .listConversations({ limit: 1000 })
            .then((all) => all.filter((r) => body.conversation_ids!.includes(r.uuid)))
        : await weaviateService.listConversations({ tenantId: body.tenant_id, limit: 1000 });
    } catch (err) {
      ctx.set.status = STATUS_BY_CODE.internal;
      return { success: false, message: (err as Error).message, repaired: [] };
    }

    const repaired: Record<string, unknown>[] = [];
    const skipped: Record<string, unknown>[] = [];

    for (const row of rows) {
      const audit = auditConversation(row);
      if (audit.issues.length === 0) continue;
      if (!audit.repairable) {
        skipped.push({
          conversation_id: audit.conversation_id,
          reason: "unrepairable",
          issues: audit.issues,
        });
        continue;
      }

      const rebuild: TranscriptTurn[] = Array.isArray(row.tree_data)
        ? row.tree_data
        : safeParse(row.tree_data);
      const fixed = repairTranscript(rebuild, row.title ?? "", audit.first_question);

      if (!dryRun) {
        try {
          await weaviateService.saveTree(
            row.uuid,
            row.user_id,
            row.tenant_id ?? "",
            fixed.title,
            fixed.rebuild,
          );
        } catch (err) {
          skipped.push({ conversation_id: audit.conversation_id, reason: (err as Error).message });
          continue;
        }
      }

      repaired.push({
        conversation_id: audit.conversation_id,
        tenant_id: audit.tenant_id,
        user_id: audit.user_id,
        title_before: audit.title,
        title_after: fixed.title,
        issues_fixed: audit.issues.map((i) => i.kind),
      });
    }

    return { success: true, dry_run: dryRun, repaired, skipped };
  });

  // POST /admin/conversations/wipe
  const d3 = d2.post("/admin/conversations/wipe", async (ctx) => {
    const guard = await guardOwner(ctx);
    if (!guard.ok) return guard.response;

    const body = (ctx.body ?? {}) as {
      conversation_ids?: string[];
      tenant_id?: string;
      only_unrepairable?: boolean;
      dry_run?: boolean;
    };
    const dryRun = body.dry_run !== false;

    let rows: ConversationRow[];
    try {
      rows = await weaviateService.listConversations({ tenantId: body.tenant_id, limit: 5000 });
    } catch (err) {
      ctx.set.status = STATUS_BY_CODE.internal;
      return { success: false, message: (err as Error).message, wiped: [] };
    }

    const selected = rows.filter((row) => {
      if (body.conversation_ids?.length) return body.conversation_ids.includes(row.uuid);
      if (body.only_unrepairable === false) return true;
      // Default: only what repair cannot bring back.
      return !auditConversation(row).repairable;
    });

    const wiped: Record<string, unknown>[] = [];
    const failed: Record<string, unknown>[] = [];
    for (const row of selected) {
      if (!dryRun) {
        try {
          await weaviateService.deleteTree(row.user_id, row.uuid);
          // The raw audit buffer lives in this process, so a wipe has to drop
          // the deleted conversations' turns explicitly.
          purgeRawAuditForConversation(row.uuid);
        } catch (err) {
          failed.push({ conversation_id: row.uuid, reason: (err as Error).message });
          continue;
        }
      }
      wiped.push({
        conversation_id: row.uuid,
        tenant_id: row.tenant_id ?? "",
        user_id: row.user_id,
        title: row.title ?? "",
      });
    }

    return { success: true, dry_run: dryRun, wiped, failed };
  });

  return d3;
}

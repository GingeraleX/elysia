import { resolveCallerScope, type ScopeDeps, type ScopeResult } from "../tenancy/caller-scope";

export async function resolveQueryCaller(
  data: Record<string, unknown>,
  deps: ScopeDeps,
): Promise<ScopeResult> {
  const userId = typeof data.user_id === "string" ? data.user_id.trim() : "";
  const authorization = typeof data.authorization === "string" ? data.authorization : undefined;
  if (!userId || (data.authorization !== undefined && !authorization?.match(/^Bearer \S+$/))) {
    return { ok: false, denial: "unauthenticated" };
  }
  try {
    // The generic guest resolver tolerates lookup failures; private chat must not.
    if (!authorization && (await deps.findUser(userId)))
      return { ok: false, denial: "unauthenticated" };
    const result = await resolveCallerScope(
      { authorization, claimedUserId: authorization ? undefined : userId },
      deps,
    );
    if (!result.ok) return result;
    if (result.scope.authenticated && result.scope.userId !== userId) {
      return { ok: false, denial: "tenant_mismatch" };
    }
    return result;
  } catch {
    return { ok: false, denial: "unauthenticated" };
  }
}

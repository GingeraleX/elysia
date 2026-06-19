import { accounts } from "../../infrastructure/persistence/repositories/account-repository";
import type { PresetViewer } from "../presets/preset-auth";

/**
 * The caller, as the preset rules need to see them.
 *
 * `user_id` on the socket is a UUID for a signed-in account and a device
 * fingerprint for a guest, so a lookup miss means "guest" — never an error and
 * never a grant. The tenant comes from the membership resolved for this turn,
 * falling back to the PostgreSQL column, which is the same precedence
 * `routes/presets.ts` uses; reading it from the request instead would let a
 * caller pick which tenant's presets they may select.
 */
export async function loadTurnViewer(
  userId: string,
  tenantId: string | null,
): Promise<PresetViewer | null> {
  try {
    const row = await accounts.findByIdentity(userId);
    if (!row) return null;
    return {
      userId: row.id,
      role: row.role,
      status: row.status,
      tenantId: tenantId ?? row.tenantId,
    };
  } catch {
    // An identity we cannot verify is a guest for authorization purposes.
    return null;
  }
}

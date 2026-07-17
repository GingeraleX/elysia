/**
 * The settings a single turn runs with.
 *
 * Two configs reach a turn: the tenant's Settings, and the override the reader
 * saved in the chat configuration panel. The panel contributes the agent persona
 * and the conversation-scoped settings; the tenant contributes everything else.
 *
 * PROCESSING_MODE is the exception. It is resolved per message against the
 * turn's quota before this point, so neither saved config may name it: a stored
 * mode would send the turn to an endpoint the reader did not choose.
 */

import type { Settings } from "./defaults";
import type { ProcessingMode } from "../inference/model-catalog/modes";

export function turnSettings(
  tenant: Record<string, unknown> | undefined,
  perChat: Partial<Settings> | undefined,
  mode: ProcessingMode,
): Record<string, unknown> {
  return { ...(tenant ?? {}), ...(perChat ?? {}), PROCESSING_MODE: mode };
}

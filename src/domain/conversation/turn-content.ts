/**
 * How much of a previous turn the answer model is shown.
 *
 * A turn is prose followed by a fenced ```display_payload or ```chart_payload
 * block. Cutting the whole thing at a character count lands in the prose and
 * drops the block — which is exactly what a "show them as products" follow-up
 * needs. So the blocks are kept whole and the budget is spent on the prose.
 */

/** Characters of prose per turn, on top of whatever its payload blocks weigh. */
export const TURN_CONTENT_BUDGET = 2000;

const FENCED_BLOCK = /```[\s\S]*?```/g;

export function trimTurnContent(content: string, budget: number): string {
  if (content.length <= budget) return content;

  const blocks = [...content.matchAll(FENCED_BLOCK)];
  const blockWeight = blocks.reduce((sum, block) => sum + block[0].length, 0);
  let proseLeft = Math.max(0, budget - blockWeight);

  let trimmed = "";
  let cursor = 0;
  for (const block of blocks) {
    const start = block.index ?? 0;
    const prose = content.slice(cursor, start);
    trimmed += prose.slice(0, proseLeft) + block[0];
    proseLeft -= Math.min(prose.length, proseLeft);
    cursor = start + block[0].length;
  }
  return trimmed + content.slice(cursor).slice(0, proseLeft);
}

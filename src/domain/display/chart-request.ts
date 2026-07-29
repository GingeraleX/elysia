/**
 * The question that asks for a visual.
 *
 * The wording lives here rather than in the ERP's own intent module because
 * two unrelated callers need it: the routing gate, which has to know whether a
 * chart question is about the ERP at all, and the tools, which have to know
 * whether to render the records they gathered as a chart instead of as rows.
 *
 * A chart of live business records is a legitimate request — "grafico dei
 * preventivi", "chart the open orders" — and the tools that gather the records
 * are the ones that can draw them. Leaving the ERP out of a chart question
 * meant the reader's data was charted from the documents alone, or not at all.
 */

/**
 * Wording that asks for a visual.
 *
 * The same shape the ERP gate already knew, moved here so the gate and the
 * tools read one list: a wording the gate does not recognise is a wording no
 * tool will act on, and the two drifting apart is how a chart request ends up
 * routed one way and drawn another.
 */
const CHART_SHAPE =
  /\b(grafic\w*|chart\w*|plot\w*|dashboard\w*|istogramm\w*|histogram\w*|visualizz\w*|visualiz\w*)\b/i;

/**
 * Whether the question asks for a visual.
 *
 * The reader's own wording decides: a question that names a chart gets one,
 * and a question that does not is answered in rows and prose.
 */
export function asksForChart(question: string): boolean {
  return CHART_SHAPE.test(question);
}

/**
 * The displays an answer can be rendered as.
 *
 * The routing decision names one, the answer instructions describe one, and a
 * recall asks for one to be re-rendered from what was already said. Three
 * readers, one vocabulary — so it is named once, here, rather than written out
 * as a union in each of them.
 */
export type DisplayHint =
  "ticket" | "ecommerce" | "document" | "conversation" | "message" | "table";

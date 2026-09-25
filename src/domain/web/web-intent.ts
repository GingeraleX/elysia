/**
 * Whether a question is about the internet.
 *
 * The web is the least authoritative route this product has: its content
 * belongs to nobody, it goes stale, and it answers questions the tenant's own
 * documents answer better. So the router may propose it — the model is good at
 * reading a question — and this module says whether the proposal stands.
 *
 * Two ways a question earns the web:
 *
 *   - the reader asks for it — "cerca online", "search the web", "google it";
 *   - the question is unmistakably about the outside world — the news, the
 *     weather, today's prices, a score.
 *
 * Everything else is the tenant's own business: a company, a product, a
 * person, a document. Those go to the corpus, which is where the answer about
 * Arcanode actually lives.
 *
 * The lists are multilingual on purpose. The interface language is not the
 * language the question is written in, and a reader who asks in English from
 * an Italian interface must not lose the web because of it — so every pattern
 * from every shipped language is in the same list, and the question is read
 * against all of them.
 *
 * The counterpart of `domain/erp/erp-intent.ts`: that module claims the live
 * business route from the question's shape, this one decides whether the
 * internet is on the table at all.
 */

/**
 * The reader naming the internet.
 *
 * Unambiguous: the person asked for the web in so many words, so the question
 * is answered out there whatever else it says.
 */
const EXPLICIT: readonly RegExp[] = [
  // English
  /\b(search|look)\s+(it\s+|this\s+|that\s+|them\s+)?(up\s+)?(on\s+)?(the\s+)?(web|internet|online)\b/i,
  /\bweb\s+search\b/i,
  // Italian
  /\b(cerca|cercami|guarda|trova|ricerca)\b.*\b(online|internet|web)\b/i,
  // German
  /\b(suche|schau)\b.*\b(im\s+internet|internet|web|netz)\b/i,
  // French
  /\b(cherche|cherchez|recherche)\b.*\b(sur\s+(le\s+|l['’])?web|sur\s+internet|en\s+internet|internet|web)\b/i,
  // Spanish
  /\b(busca|busque|buscar)\b.*\b(en\s+(la\s+)?web|por\s+internet|en\s+internet|internet|web)\b/i,
  // Portuguese
  /\b(procure|procurar|busque|busca)\b.*\b(na\s+web|na\s+internet|internet|web)\b/i,
  // Dutch
  /\b(zoek|zoeken)\b.*\b(op\s+(het\s+)?internet|internet|web)\b/i,
  // Swedish
  /\b(s[öo]k|s[öo]ka)\b.*\b(p[åa]\s+(det\s+)?internet|p[åa]\s+web|p[åa]\s+n[äa]tet|internet|web|n[äa]tet)\b/i,
  // Japanese and Chinese: no word boundaries, so plain substrings.
  /ウェブ|ネット|インターネット/,
  /网上|互联网|网络搜索|搜索引擎/,
  // "google it" is the same request in every language the product ships.
  /\bgoogle\b/i,
];

/**
 * The reader's own data, named in the question.
 *
 * A question about their records is about their records even when it carries
 * a time word: "quanti ordini oggi?" is a question about their orders, not
 * about today's news. So this outranks the outside-world list.
 */
const GUARD: readonly RegExp[] = [
  // English
  /\b(my|our|ours|mine)\b/i,
  /\b(company|business|client|clients|customer|customers|order|orders|invoice|invoices|reports?|documents?|datasets?|database)\b/i,
  /\bhow\s+many\b/i,
  // Italian
  /\b(mio|mia|miei|mie|nostro|nostra|nostri|nostre|azienda|aziende|cliente|clienti|ordine|ordini|fattura|fatture|documento|documenti|quant[oi]|quante)\b/i,
  // German
  /\b(mein|meine|meiner|unser|unsere|firma|kunde|kunden|bestellung|bestellungen|rechnung|rechnungen|dokument|dokumente|wie\s+viele)\b/i,
  // French
  /\b(mon|ma|mes|notre|nous|entreprise|client|clients|commande|commandes|facture|factures|documents?|rapports?|combien)\b/i,
  // Spanish
  /\b(mi|mis|nuestro|nuestra|empresa|cliente|clientes|pedido|pedidos|factura|facturas|documento|documentos|informe|cu[áa]nt[oa]s?)\b/i,
  // Portuguese
  /\b(meu|minha|nosso|nossa|empresa|cliente|clientes|pedido|pedidos|fatura|faturas|documento|documentos|relat[óo]rio|quantos|quantas)\b/i,
  // Dutch
  /\b(mijn|mij|onze|ons|bedrijf|klant|klanten|bestelling|bestellingen|factuur|facturen|document|documenten|rapport|hoeveel)\b/i,
  // Swedish
  /\b(min|mina|v[åa]r|oss|f[öo]retag|kund|kunder|best[äa]llning|best[äa]llningar|faktura|fakturor|dokument|dokument|rapporter|hur\s+m[åa]nga)\b/i,
  // Japanese and Chinese
  /当社|自社|顧客|注文|請求書|何件|どれくらい/,
  /我们的|我们的|客户|订单|发票|文档|多少/,
];

/**
 * The outside world, unmistakably.
 *
 * The facts that change over time and belong to no tenant: what happened
 * today, what the weather is, what a public thing costs now. These cannot be
 * answered out of a corpus, so the web is the only route that can answer them.
 */
const EXTERNAL: readonly RegExp[] = [
  // English
  /\b(news|headlines|latest|breaking|today|tonight|yesterday|right\s+now|currently|weather|forecast|temperature|stock\s+price|share\s+price|exchange\s+rate|bitcoin|crypto|cryptocurrency|ethereum|who\s+won|final\s+score|release\s+date|opening\s+hours|public\s+holiday)\b/i,
  // Italian
  /\b(notizie|ultime|oggi|stasera|ieri|adesso|meteo|che\s+tempo\s+fa|previsioni|temperatura|cambio|bitcoin|crittovaluta|chi\s+ha\s+vinto|risultato\s+finale|data\s+di\s+rilancio|orari\s+di\s+apertura|festivit[àa])\b/i,
  // German
  /\b(neuigkeiten|aktuell|heute|gestern|jetzt|wetter|vorhersage|temperatur|wechselkurs|bitcoin|kryptow[äa]hrung|wer\s+hat\s+gewonnen|endstand|ver[öo]ffentlichungsdatum|[öo]ffnungszeiten|feiertag)\b/i,
  // French
  /\b(actualit[ée]s?|nouvelles|aujourd['’]hui|hier|maintenant|m[ée]t[ée]o|pr[ée]visions?|temp[ée]rature|taux\s+de\s+change|bitcoin|cryptomonnaie|qui\s+a\s+gagn[ée]|score\s+final|date\s+de\s+sortie|horaires\s+d['’]ouverture|jour\s+f[ée]ri[ée])\b/i,
  // Spanish
  /\b(noticias|actualidad|hoy|ayer|ahora|meteorolog[íi]a|previsi[óo]n|temperatura|tipo\s+de\s+cambio|bitcoin|criptomoneda|qui[ée]n\s+gan[óo]|resultado\s+final|fecha\s+de\s+lanzamiento|horario|festivo)\b/i,
  // Portuguese
  /\b(not[íi]cias|atualidade|hoje|ontem|agora|meteorologia|previs[ãa]o|temperatura|c[âa]mbio|bitcoin|criptomoeda|quem\s+ganhou|resultado\s+final|data\s+de\s+lançamento|hor[áa]rio|feriado)\b/i,
  // Dutch
  /\b(nieuws|actueel|vandaag|gisteren|nu|weer|voorspelling|temperatuur|wisselkoers|bitcoin|cryptovaluta|wie\s+won|eindstand|uitgiftedatum|openingstijden|feestdag)\b/i,
  // Swedish
  /\b(nyheter|aktuellt|idag|ig[åa]r|nu|v[äa]der|f[öo]ruts[äa]gelse|temperatur|v[äa]xelkurs|bitcoin|kryptovaluta|vem\s+vann|slutresultat|sl[äa]ppdatum|[öo]ppettider|helgdag)\b/i,
  // Japanese and Chinese
  /今日|昨日|ニュース|天気|予報|株価|最新/,
  /今天|昨天|新闻|天气|气温|汇率|最新|消息/,
];

/**
 * What a question earns: the web, and why.
 *
 * "explicit" — the reader asked for the internet.
 * "external" — the question is unmistakably about the outside world.
 * "none"     — the question belongs to the tenant's own data.
 */
export type WebIntent = "explicit" | "external" | "none";

/**
 * Whether a question earns the web route.
 *
 * The order is the policy: an explicit request wins over everything, the
 * reader's own data wins over the outside world, and the outside world is the
 * last thing a question may be.
 */
export function webIntent(query: string): WebIntent {
  if (EXPLICIT.some((pattern) => pattern.test(query))) return "explicit";
  if (GUARD.some((pattern) => pattern.test(query))) return "none";
  if (EXTERNAL.some((pattern) => pattern.test(query))) return "external";
  return "none";
}

/**
 * Whether the reader asked for the internet in so many words.
 *
 * The one signal that opens the web on its own: the person named it.
 */
export function explicitWebRequest(query: string): boolean {
  return EXPLICIT.some((pattern) => pattern.test(query));
}

/**
 * Whether a question is about the outside world rather than the tenant's data.
 *
 * An explicit request counts: a reader who asks for the internet is asking
 * about the internet, whatever else the question says.
 */
export function looksExternal(query: string): boolean {
  return webIntent(query) !== "none";
}

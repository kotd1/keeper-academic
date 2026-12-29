// Publication dates: finding them in a page's HTML, and checking dates typed
// in the reader. Regex only (no DOM), so the metadata backfill can scan a
// page cheaply without building a document.
//
// Sources, best first:
//   1. meta article:published_time / og:published_time (and close variants)
//   2. JSON-LD datePublished — an Article / NewsArticle / BlogPosting node
//      first, inside @graph or nested, then any node
//   3. itemprop="datePublished" (meta content, <time datetime>, any element)
//   4. Parse.ly (parsely-pub-date, parsely-page's pub_date) and Sailthru
//      (sailthru.date) metas
//   5. other date metas (pubdate, publish-date, dc.date.issued, citation_…)
//   6. a <time datetime> inside <article>
// Obviously wrong values are skipped: before 1990, or in the future.

export const EARLIEST_PUBLISHED = Date.UTC(1990, 0, 1);
// A page's clock may run ahead of ours by a timezone or so.
const FUTURE_SLACK_MS = 36 * 3600 * 1000;

const TIER1 = ['article:published_time', 'og:published_time', 'og:article:published_time', 'article:published', 'article.published'];
const TIER4 = ['parsely-pub-date', 'sailthru.date'];
const TIER5 = [
  'pubdate', 'publishdate', 'publish-date', 'publish_date', 'published_time', 'date', 'dc.date.issued',
  'dcterms.issued', 'dc.date', 'dcterms.date', 'dcterms.created', 'citation_publication_date',
  'citation_date', 'originalpublicationdate', 'article_date_original', 'cxenseparse:recs:publishtime'
];
const ARTICLE_TYPES = /article|posting|report/i;

export function isPlausibleDate(ms, now = Date.now()) {
  return Number.isFinite(ms) && ms >= EARLIEST_PUBLISHED && ms <= now + FUTURE_SLACK_MS;
}

// A date string from a page → ms, or null.
export function parseDateValue(value, now = Date.now()) {
  if (value === undefined || value === null) return null;
  let s = String(value).trim();
  if (!s) return null;
  let ms;
  if (/^\d{13}$/.test(s)) ms = Number(s);
  else if (/^\d{10}$/.test(s)) ms = Number(s) * 1000;
  else if (/^\d{8}$/.test(s)) ms = Date.UTC(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8));
  else {
    // "2026-12-12 10:00:00" (Sailthru) → ISO; "+0200" offsets → "+02:00".
    // "2019/04/01" → "2019-04-01" (read as UTC, like other plain dates).
    s = s.replace(/^(\d{4})\/(\d{1,2})\/(\d{1,2})\b/, (m, y, mo, d) => `${y}-${mo.padStart(2, '0')}-${d.padStart(2, '0')}`);
    s = s.replace(/^(\d{4}-\d{2}-\d{2})\s+(\d)/, '$1T$2').replace(/([+-]\d{2})(\d{2})$/, '$1:$2');
    ms = Date.parse(s);
  }
  return isPlausibleDate(ms, now) ? ms : null;
}

function decodeEntities(s) {
  return String(s)
    .replace(/&quot;/g, '"').replace(/&#0*39;|&apos;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

function attrsOf(tag) {
  const attrs = {};
  const re = /([\w:.-]+)\s*=\s*("([^"]*)"|'([^']*)'|([^\s"'>]+))/g;
  let m;
  while ((m = re.exec(tag))) attrs[m[1].toLowerCase()] = decodeEntities(m[3] ?? m[4] ?? m[5] ?? '');
  return attrs;
}

function metaMap(html) {
  const map = new Map();
  for (const m of html.matchAll(/<meta\b[^>]*>/gi)) {
    const a = attrsOf(m[0]);
    const key = (a.property || a.name || a.itemprop || '').toLowerCase();
    if (key && a.content !== undefined && !map.has(key)) map.set(key, a.content);
  }
  return map;
}

function jsonLdDates(html) {
  const article = [];
  const other = [];
  const visit = (node, depth) => {
    if (!node || typeof node !== 'object' || depth > 8) return;
    if (Array.isArray(node)) { node.forEach(n => visit(n, depth + 1)); return; }
    if (node.datePublished) {
      const types = [].concat(node['@type'] || []).join(' ');
      (ARTICLE_TYPES.test(types) ? article : other).push(node.datePublished);
    }
    for (const value of Object.values(node)) {
      if (value && typeof value === 'object') visit(value, depth + 1);
    }
  };
  const re = /<script\b[^>]*type\s*=\s*["']?application\/ld\+json["']?[^>]*>([\s\S]*?)<\/script>/gi;
  for (const m of html.matchAll(re)) {
    const raw = m[1].replace(/^\s*(<!--|<!\[CDATA\[)/, '').replace(/(-->|\]\]>)\s*$/, '').trim();
    try { visit(JSON.parse(raw), 0); } catch { /* malformed JSON-LD is common; skip it */ }
  }
  return [...article, ...other];
}

function itempropDates(html) {
  const out = [];
  for (const m of html.matchAll(/<[a-z]+\b[^>]*itemprop\s*=\s*["']?datePublished\b[^>]*>/gi)) {
    const a = attrsOf(m[0]);
    if (a.content) out.push(a.content);
    if (a.datetime) out.push(a.datetime);
  }
  return out;
}

function articleTimeDates(html) {
  const out = [];
  for (const art of html.matchAll(/<article\b[\s\S]*?<\/article>/gi)) {
    for (const m of art[0].matchAll(/<time\b[^>]*>/gi)) {
      const a = attrsOf(m[0]);
      if (a.datetime) out.push(a.datetime);
    }
  }
  return out;
}

// The page's publication date in ms, or null when it has none we trust.
export function extractPublishedAt(html, now = Date.now()) {
  const source = String(html || '');
  if (!source) return null;
  const metas = metaMap(source);
  const fromKeys = (keys) => keys.map(k => metas.get(k)).filter(v => v !== undefined);

  let parselyPage = [];
  if (metas.has('parsely-page')) {
    try { parselyPage = [JSON.parse(metas.get('parsely-page')).pub_date].filter(Boolean); } catch { /* ignore */ }
  }

  const tiers = [
    () => fromKeys(TIER1),
    () => jsonLdDates(source),
    () => [...itempropDates(source), ...fromKeys(['datepublished'])],
    () => [...fromKeys(['parsely-pub-date']), ...parselyPage, ...fromKeys(TIER4.slice(1))],
    () => fromKeys(TIER5),
    () => articleTimeDates(source)
  ];
  for (const tier of tiers) {
    for (const value of tier()) {
      const ms = parseDateValue(value, now);
      if (ms !== null) return ms;
    }
  }
  return null;
}

// A date typed in the reader: "YYYY-MM-DD" (from <input type="date">), a
// number of ms, or ''/null to clear. → { ok, value } where value is ms (noon
// UTC for a plain date, so it reads as the same day everywhere) or null.
export function parsePublishedInput(value, now = Date.now()) {
  if (value === null || value === '') return { ok: true, value: null };
  if (typeof value === 'number') return isPlausibleDate(value, now) ? { ok: true, value } : { ok: false };
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value).trim());
  if (!m) return { ok: false };
  const ms = Date.UTC(+m[1], +m[2] - 1, +m[3], 12);
  const back = new Date(ms);
  if (back.getUTCMonth() !== +m[2] - 1 || back.getUTCDate() !== +m[3]) return { ok: false };
  return isPlausibleDate(ms, now) ? { ok: true, value: ms } : { ok: false };
}

// Read at most `max` bytes of a response as text: page metadata sits near the
// top, and the backfill should not download whole multi-MB pages.
export async function readTextLimited(response, max = 1_500_000) {
  if (!response.body || typeof response.body.getReader !== 'function') {
    return (await response.text()).slice(0, max);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let bytes = 0;
  while (bytes < max) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    text += decoder.decode(value, { stream: true });
  }
  try { await reader.cancel(); } catch { /* already closed */ }
  return text + decoder.decode();
}

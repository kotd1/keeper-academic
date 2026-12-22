// Send to Zotero: map Keeper articles to Zotero items, build the child note
// that carries everything written about an article in Keeper, and run one
// export chunk against a Zotero client.
//
// MAINTENANCE: buildItemNote() is the single place that decides what of an
// article reaches Zotero. When a new text field is added to articles (or to
// article_insights), add it here too, and to getExportArticles() in
// database.js, which loads the columns this module reads.
//
// Pure functions plus runExportChunk(), whose Zotero client and key storage
// are passed in, so the whole flow is testable without the network.

import { parseHTML } from 'linkedom';

// Zotero item type → the field that holds the site or paper name.
const ITEM_TYPES = { newspaperArticle: 'publicationTitle', webpage: 'websiteTitle' };
export const EXPORT_ITEM_TYPES = Object.keys(ITEM_TYPES);
export const DEFAULT_ITEM_TYPE = 'newspaperArticle';

// Articles per POST /api/zotero/export/items. Each chunk makes at most six
// Zotero requests, well under the Workers subrequest limit, and Zotero takes
// up to 50 objects per write.
export const EXPORT_CHUNK = 25;

// Tag on every note Keeper writes, so they are easy to find in Zotero.
export const NOTE_TAG = 'Keeper';

const KEY_RE = /^[A-Z0-9]{8}$/;

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// Right-to-left when Hebrew (or Arabic) letters outnumber Latin ones — the
// same majority rule as textDir() in app.js, so "AI" at the start of a Hebrew
// sentence doesn't flip it.
export function isRtl(text) {
  const s = String(text || '');
  const rtl = (s.match(/[\u0590-\u05FF\u0600-\u06FF\uFB1D-\uFDFF\uFE70-\uFEFF]/g) || []).length;
  const ltr = (s.match(/[A-Za-z\u00C0-\u024F]/g) || []).length;
  return rtl > ltr;
}

const dirAttr = (text) => (isRtl(text) ? ' dir="rtl"' : '');

// Plain text → <p> per paragraph (blank-line separated), <br> for single
// newlines, each paragraph with its own direction.
function paragraphs(text) {
  return String(text || '')
    .replace(/\r\n/g, '\n')
    .split(/\n{2,}/)
    .map(p => p.trim())
    .filter(Boolean)
    .map(p => `<p${dirAttr(p)}>${escapeHtml(p).replace(/\n/g, '<br>')}</p>`)
    .join('');
}

function list(items, ordered = false) {
  const tag = ordered ? 'ol' : 'ul';
  return `<${tag}>${items.map(i => `<li${dirAttr(i)}>${escapeHtml(i)}</li>`).join('')}</${tag}>`;
}

// A list field as stored (JSON text or an array) → trimmed strings.
function stringList(value) {
  let v = value;
  if (typeof v === 'string') {
    try { v = JSON.parse(v); } catch { v = v.trim() ? [v] : []; }
  }
  if (!Array.isArray(v)) v = v ? [v] : [];
  return v
    .map(x => (x && typeof x === 'object') ? Object.values(x).join(' — ') : String(x ?? ''))
    .map(s => s.trim())
    .filter(Boolean);
}

function isoDate(ms) {
  return ms ? new Date(ms).toISOString().slice(0, 10) : '';
}

const meta = (text) => `<p><em>${escapeHtml(text)}</em></p>`;

// Research angle parts, current ({observations, questions}) and the older
// profile-driven shape, in display order.
const ANGLE_PARTS = [
  ['observations', 'Observations'],
  ['puzzles', 'Puzzles'],
  ['concepts', 'Concepts'],
  ['field_sites', 'Possible field sites'],
  ['questions', 'Research questions']
];

function isAcademic(article, insights) {
  return article.source === 'zotero' || !!insights.methodology || !!insights.limitations;
}

// One child note with everything written about the article in Keeper, in a
// fixed order, empty parts skipped. Returns null when there is nothing.
// `insights` is the article_insights row (or {}).
export function buildItemNote(article, insights = {}) {
  const parts = [];
  const model = insights.model_used ? `AI-generated, ${insights.model_used}` : 'AI-generated';
  const academic = isAcademic(article, insights);
  const keyPoints = stringList(insights.key_points);

  // 1. My take
  if (article.note && String(article.note).trim()) {
    const date = isoDate(article.note_updated_at);
    parts.push(`<h2>My take</h2>${date ? meta(date) : ''}${paragraphs(article.note)}`);
  }

  // 2. Claude's angle
  if (article.claude_angle && String(article.claude_angle).trim()) {
    const date = isoDate(article.claude_angle_updated_at);
    parts.push(`<h2>Claude's angle</h2>${date ? meta(`Pasted from Claude, ${date}`) : ''}${paragraphs(article.claude_angle)}`);
  }

  // 3. AI summary + key points (for papers, key points are key findings and
  //    go under the academic part instead)
  const summaryPoints = academic ? [] : keyPoints;
  if ((insights.summary && String(insights.summary).trim()) || summaryPoints.length) {
    let html = `<h2>AI summary</h2>${meta(model)}${paragraphs(insights.summary)}`;
    if (summaryPoints.length) html += `<h3>Key points</h3>${list(summaryPoints)}`;
    parts.push(html);
  }

  // 4. Response to my take
  if (insights.take_response && String(insights.take_response).trim()) {
    parts.push(`<h2>Response to my take</h2>${meta(model)}${paragraphs(insights.take_response)}`);
  }

  // 5. Research angle (local model)
  if (insights.research_angle) {
    let angle = insights.research_angle;
    if (typeof angle === 'string') { try { angle = JSON.parse(angle); } catch { angle = null; } }
    if (angle && typeof angle === 'object') {
      const sections = ANGLE_PARTS
        .map(([key, label]) => [label, stringList(angle[key])])
        .filter(([, items]) => items.length)
        .map(([label, items]) => `<h3>${label}</h3>${list(items)}`)
        .join('');
      if (sections) parts.push(`<h2>Research angle</h2>${meta(`${model} (local model)`)}${sections}`);
    }
  }

  // 6. Academic fields
  if (academic) {
    const limitations = stringList(insights.limitations).filter(l => l !== 'Not discussed');
    let html = '';
    if (insights.methodology && String(insights.methodology).trim()) html += `<h3>Methodology</h3>${paragraphs(insights.methodology)}`;
    if (keyPoints.length) html += `<h3>Key findings</h3>${list(keyPoints)}`;
    if (limitations.length) html += `<h3>Limitations</h3>${list(limitations)}`;
    if (insights.relevance && String(insights.relevance).trim()) html += `<h3>Relevance</h3>${paragraphs(insights.relevance)}`;
    if (html) parts.push(`<h2>Academic notes</h2>${meta(model)}${html}`);
  }

  if (!parts.length) return null;
  // Zotero titles a note by its first line.
  return `<h1${dirAttr(article.title)}>Keeper — ${escapeHtml(article.title || 'Untitled')}</h1>${parts.join('')}`;
}

// "First Last" → two-field creator; one word (or an organisation-like name)
// → single field. Several authors split on ; & "and" or commas — except a
// lone "Last, First".
export function parseCreators(author) {
  const text = String(author || '').trim();
  if (!text) return [];
  const loneInverted = /^[^,;&]+,\s*[^,;&\s]+(\s+[^,;&\s]+)?$/.test(text) && !/\s(and|&)\s/i.test(text)
    && text.split(',')[0].trim().split(/\s+/).length === 1;
  if (loneInverted) {
    const [last, first] = text.split(',').map(s => s.trim());
    return [{ creatorType: 'author', firstName: first, lastName: last }];
  }
  return text
    .split(/\s*(?:;|&|,|\band\b)\s*/i)
    .map(s => s.trim())
    .filter(Boolean)
    .map(name => {
      const words = name.split(/\s+/);
      if (words.length === 1) return { creatorType: 'author', name };
      return { creatorType: 'author', firstName: words.slice(0, -1).join(' '), lastName: words[words.length - 1] };
    });
}

// Creators already stored as Zotero JSON (imported papers), cleaned.
function storedCreators(authors) {
  try {
    const list = JSON.parse(authors);
    if (!Array.isArray(list)) return null;
    const out = list
      .filter(c => c && typeof c === 'object')
      .map(c => (c.name
        ? { creatorType: c.creatorType || 'author', name: String(c.name) }
        : { creatorType: c.creatorType || 'author', firstName: String(c.firstName || ''), lastName: String(c.lastName || '') }))
      .filter(c => c.name || c.firstName || c.lastName);
    return out.length ? out : null;
  } catch {
    return null;
  }
}

function zoteroDateTime(ms) {
  return ms ? new Date(ms).toISOString().replace('T', ' ').slice(0, 19) : '';
}

export function articleTags(article) {
  return String(article.tags || '').split(',').map(t => t.trim()).filter(Boolean);
}

// Keeper article → new Zotero item in `collectionKey`.
export function mapArticleToItem(article, { itemType = DEFAULT_ITEM_TYPE, collectionKey } = {}) {
  const type = ITEM_TYPES[itemType] ? itemType : DEFAULT_ITEM_TYPE;
  const url = article.url && /^https?:\/\//i.test(article.url) ? article.url : '';
  const item = {
    itemType: type,
    title: article.title || 'Untitled',
    creators: storedCreators(article.authors) || parseCreators(article.author),
    abstractNote: article.abstract || article.excerpt || '',
    url,
    accessDate: zoteroDateTime(article.created_at),
    tags: articleTags(article).map(tag => ({ tag })),
    collections: collectionKey ? [collectionKey] : []
  };
  item[ITEM_TYPES[type]] = article.site_name || article.publication || '';
  // Keeper stores no publication date for web articles; send one if a
  // future column provides it.
  if (article.published_date) item.date = String(article.published_date);
  return item;
}

// Which articles already exist in Zotero (by stored key) and which are new.
export function planExport(articles) {
  const existing = [], fresh = [];
  for (const a of articles) (KEY_RE.test(a.zotero_key || '') ? existing : fresh).push(a);
  return { existing, fresh };
}

// --- Set-level note ---

// Reduce saved analysis HTML to headings, paragraphs and lists, with every
// text node escaped. Drops its own "Articles" list (the note adds a linked one).
export function safeAnalysisHtml(html) {
  const { document } = parseHTML(`<!DOCTYPE html><html><body>${String(html || '')}</body></html>`);
  const out = [];
  let skippingArticles = false;
  const text = (el) => el.textContent.replace(/\s+/g, ' ').trim();
  const walk = (node) => {
    for (const el of node.children) {
      const tag = el.tagName.toLowerCase();
      if (/^h[1-6]$/.test(tag)) {
        const t = text(el);
        skippingArticles = /^articles$/i.test(t);
        if (!skippingArticles && t) out.push(`<${tag === 'h1' || tag === 'h2' ? 'h2' : 'h3'}${dirAttr(t)}>${escapeHtml(t)}</${tag === 'h1' || tag === 'h2' ? 'h2' : 'h3'}>`);
      } else if (skippingArticles) {
        continue;
      } else if (tag === 'p') {
        const t = text(el);
        if (t) out.push(`<p${dirAttr(t)}>${escapeHtml(t)}</p>`);
      } else if (tag === 'ul' || tag === 'ol') {
        const items = [...el.children].filter(li => li.tagName.toLowerCase() === 'li').map(text).filter(Boolean);
        if (items.length) out.push(list(items, tag === 'ol'));
      } else {
        walk(el);
      }
    }
  };
  walk(document.body);
  return out.join('');
}

// A standalone note for the collection: the set analysis and the articles
// it covers (numbered as in the analysis: oldest first).
export function buildSetNote({ label, date, analysisHtml, articles }) {
  const title = `Keeper analysis – ${label} – ${date}`;
  const items = articles.map(a => {
    const url = a.url && /^https?:\/\//i.test(a.url) ? a.url : '';
    const name = escapeHtml(a.title || 'Untitled');
    return `<li${dirAttr(a.title)}>${url ? `<a href="${escapeHtml(url)}">${name}</a>` : name}</li>`;
  }).join('');
  return `<h1${dirAttr(label)}>${escapeHtml(title)}</h1>${safeAnalysisHtml(analysisHtml)}<h2>Articles covered</h2><ol>${items}</ol>`;
}

// --- One export chunk ---

// The insights columns getExportArticles() returns, prefixed ai_.
export function splitInsights(row) {
  const insights = {};
  for (const [k, v] of Object.entries(row)) if (k.startsWith('ai_')) insights[k.slice(3)] = v;
  return insights;
}

function failureText(failed) {
  if (!failed) return 'Zotero gave no reason';
  return failed.message ? `${failed.message}${failed.code ? ` (${failed.code})` : ''}` : String(failed.code || 'failed');
}

// Export `articles` (rows from getExportArticles) into `collectionKey`.
//   - already in Zotero (zotero_key): added to the collection, not re-created
//     (re-created only if the item is gone from Zotero)
//   - new: created; its key is stored at once, so a later failure in the
//     chunk never loses it
//   - Keeper's child note: replaced if we wrote one before (zotero_note_key),
//     otherwise created
// Returns one result per article: { id, title, item, note, error }, where
// item is 'created' | 'added' | 'failed' and note is 'created' | 'updated' |
// 'none' | 'failed'.
export async function runExportChunk({ articles, client, collectionKey, itemType, store }) {
  const results = new Map(articles.map(a => [a.id, { id: a.id, title: a.title, item: null, note: null, error: null }]));
  const itemKey = new Map();
  const fail = (id, what, message) => {
    const r = results.get(id);
    r[what] = 'failed';
    r.error = r.error ? `${r.error}; ${message}` : message;
  };

  // 1. Existing items: add the collection.
  const { existing, fresh } = planExport(articles);
  const toCreate = [...fresh];
  if (existing.length) {
    const found = new Map(
      (await client.fetchItemsByKeys(existing.map(a => a.zotero_key)))
        .filter(i => i && i.data && !i.data.deleted)
        .map(i => [i.key, i])
    );
    const updates = [], updateFor = [];
    for (const a of existing) {
      const item = found.get(a.zotero_key);
      if (!item) { toCreate.push(a); continue; } // deleted in Zotero: create anew
      itemKey.set(a.id, a.zotero_key);
      const collections = item.data.collections || [];
      if (collections.includes(collectionKey)) { results.get(a.id).item = 'added'; continue; }
      updates.push({ key: a.zotero_key, version: item.version, collections: [...collections, collectionKey] });
      updateFor.push(a);
    }
    if (updates.length) {
      const res = await client.updateItems(updates);
      updateFor.forEach((a, i) => {
        if (res.successful[i] || res.unchanged[i]) results.get(a.id).item = 'added';
        else { itemKey.delete(a.id); fail(a.id, 'item', failureText(res.failed[i])); }
      });
    }
  }

  // 2. New items.
  if (toCreate.length) {
    const res = await client.createItems(toCreate.map(a => mapArticleToItem(a, { itemType, collectionKey })));
    for (let i = 0; i < toCreate.length; i++) {
      const a = toCreate[i];
      const created = res.successful[i];
      if (created && created.key) {
        await store.setItemKey(a.id, created.key);
        itemKey.set(a.id, created.key);
        results.get(a.id).item = 'created';
        if (a.zotero_key !== created.key) a.zotero_note_key = null; // the old note went with the old item
      } else {
        fail(a.id, 'item', failureText(res.failed[i]));
      }
    }
  }

  // 3. Keeper's child notes.
  const withItem = articles.filter(a => itemKey.has(a.id));
  const notes = new Map();
  for (const a of withItem) {
    const html = buildItemNote(a, splitInsights(a));
    if (html) notes.set(a.id, html); else results.get(a.id).note = 'none';
  }
  const previous = withItem.filter(a => notes.has(a.id) && KEY_RE.test(a.zotero_note_key || ''));
  const foundNotes = previous.length
    ? new Map((await client.fetchItemsByKeys(previous.map(a => a.zotero_note_key)))
      .filter(n => n && n.data && !n.data.deleted)
      .map(n => [n.key, n]))
    : new Map();

  const noteUpdates = [], noteUpdateFor = [], noteCreates = [], noteCreateFor = [];
  for (const a of withItem) {
    if (!notes.has(a.id)) continue;
    const old = a.zotero_note_key && foundNotes.get(a.zotero_note_key);
    if (old && old.data.parentItem === itemKey.get(a.id)) {
      noteUpdates.push({ key: old.key, version: old.version, note: notes.get(a.id) });
      noteUpdateFor.push(a);
    } else {
      noteCreates.push({ itemType: 'note', parentItem: itemKey.get(a.id), note: notes.get(a.id), tags: [{ tag: NOTE_TAG }] });
      noteCreateFor.push(a);
    }
  }
  if (noteUpdates.length) {
    const res = await client.updateItems(noteUpdates);
    noteUpdateFor.forEach((a, i) => {
      if (res.successful[i] || res.unchanged[i]) results.get(a.id).note = 'updated';
      else fail(a.id, 'note', failureText(res.failed[i]));
    });
  }
  if (noteCreates.length) {
    const res = await client.createItems(noteCreates);
    for (let i = 0; i < noteCreateFor.length; i++) {
      const a = noteCreateFor[i];
      const created = res.successful[i];
      if (created && created.key) {
        await store.setNoteKey(a.id, created.key);
        results.get(a.id).note = 'created';
      } else {
        fail(a.id, 'note', failureText(res.failed[i]));
      }
    }
  }

  return articles.map(a => results.get(a.id));
}

// Send to Zotero: item mapping, the child note builder, the set note, and the
// duplicate logic of one export chunk (against a fake Zotero client).
// Run: node --test test/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  mapArticleToItem, buildItemNote, parseCreators, planExport, buildSetNote,
  safeAnalysisHtml, runExportChunk, isRtl, NOTE_TAG
} from '../src/zoteroexport.js';
import { getExportArticles, createArticleDb, createTagDb, createInsightsDb } from '../src/database.js';
import { migrate } from './migrate.mjs';

let DatabaseSync = null;
try { ({ DatabaseSync } = await import('node:sqlite')); } catch { /* older Node */ }
const skip = DatabaseSync ? false : 'node:sqlite is not available in this Node version';

const WEB = {
  id: 1,
  title: 'Care homes turn to chatbots',
  url: 'https://en.example/chatbots',
  excerpt: 'Care homes are trialling AI companions.',
  author: 'Sam Reed',
  site_name: 'en.example',
  created_at: Date.UTC(2026, 11, 20, 9, 30, 0),
  source: 'web',
  tags: 'care,surveillance,בריאות,AI Ethics'
};

// --- Item mapping ---

test('article → newspaperArticle item with all tags unchanged', () => {
  const item = mapArticleToItem(WEB, { collectionKey: 'COLL1234' });
  assert.equal(item.itemType, 'newspaperArticle');
  assert.equal(item.title, 'Care homes turn to chatbots');
  assert.equal(item.url, 'https://en.example/chatbots');
  assert.equal(item.publicationTitle, 'en.example');
  assert.equal(item.abstractNote, 'Care homes are trialling AI companions.');
  assert.equal(item.accessDate, '2026-12-20 09:30:00');
  assert.deepEqual(item.creators, [{ creatorType: 'author', firstName: 'Sam', lastName: 'Reed' }]);
  assert.deepEqual(item.tags, [{ tag: 'care' }, { tag: 'surveillance' }, { tag: 'בריאות' }, { tag: 'AI Ethics' }]);
  assert.deepEqual(item.collections, ['COLL1234']);
  assert.equal('date' in item, false, 'no publication date is stored, so none is sent');
});

test('webpage type uses websiteTitle; keeper:// URLs are not sent', () => {
  const item = mapArticleToItem({ ...WEB, url: 'keeper://vibe/x' }, { itemType: 'webpage', collectionKey: 'COLL1234' });
  assert.equal(item.itemType, 'webpage');
  assert.equal(item.websiteTitle, 'en.example');
  assert.equal(item.publicationTitle, undefined);
  assert.equal(item.url, '');
  assert.equal(mapArticleToItem(WEB, { itemType: 'bogus' }).itemType, 'newspaperArticle');
});

test('imported papers keep their stored Zotero creators', () => {
  const authors = JSON.stringify([{ creatorType: 'author', firstName: 'Ada', lastName: 'Lovelace' }, { creatorType: 'editor', name: 'Org' }]);
  const item = mapArticleToItem({ ...WEB, source: 'zotero', authors, author: 'ignored' }, {});
  assert.deepEqual(item.creators, [
    { creatorType: 'author', firstName: 'Ada', lastName: 'Lovelace' },
    { creatorType: 'editor', name: 'Org' }
  ]);
});

test('parseCreators: two-field names, lists, "Last, First", single names', () => {
  assert.deepEqual(parseCreators('נועה לוי'), [{ creatorType: 'author', firstName: 'נועה', lastName: 'לוי' }]);
  assert.deepEqual(parseCreators('Reed, Sam'), [{ creatorType: 'author', firstName: 'Sam', lastName: 'Reed' }]);
  assert.deepEqual(parseCreators('Ann Lee and Bo Chan').map(c => c.lastName), ['Lee', 'Chan']);
  assert.deepEqual(parseCreators('Ann Lee, Bo Chan, Cy Diaz').map(c => c.lastName), ['Lee', 'Chan', 'Diaz']);
  assert.deepEqual(parseCreators('Reuters'), [{ creatorType: 'author', name: 'Reuters' }]);
  assert.deepEqual(parseCreators(''), []);
});

// --- Child note ---

const FULL = {
  ...WEB,
  note: 'A story about labour shortages.\n\nSecond thought.',
  note_updated_at: Date.UTC(2026, 11, 21),
  claude_angle: 'Claude says: look at the narrators.',
  claude_angle_updated_at: Date.UTC(2026, 11, 22),
  ai_summary: 'Care homes use chatbots.',
  ai_key_points: JSON.stringify(['Staff shortages', 'Consent unclear']),
  ai_model_used: 'qwen2.5:7b',
  ai_take_response: 'The article supports your take.',
  ai_research_angle: JSON.stringify({ observations: ['Odd silence about unions'], questions: ['Who sells these devices?'] })
};
const insightsOf = (row) => Object.fromEntries(Object.entries(row).filter(([k]) => k.startsWith('ai_')).map(([k, v]) => [k.slice(3), v]));

test('note holds every part, in order, with headings and the model label', () => {
  const html = buildItemNote(FULL, insightsOf(FULL));
  const order = ['My take', "Claude's angle", 'AI summary', 'Response to my take', 'Research angle'];
  const positions = order.map(h => html.indexOf(`<h2>${h}</h2>`));
  assert.ok(positions.every(p => p >= 0), 'all parts present');
  assert.deepEqual([...positions].sort((a, b) => a - b), positions, 'in the specified order');
  assert.match(html, /^<h1>Keeper — Care homes turn to chatbots<\/h1>/);
  assert.match(html, /<h2>My take<\/h2><p><em>2026-12-21<\/em><\/p><p>A story about labour shortages\.<\/p><p>Second thought\.<\/p>/);
  assert.match(html, /<h2>AI summary<\/h2><p><em>AI-generated, qwen2\.5:7b<\/em><\/p><p>Care homes use chatbots\.<\/p><h3>Key points<\/h3><ul><li>Staff shortages<\/li><li>Consent unclear<\/li><\/ul>/);
  assert.match(html, /<h3>Observations<\/h3><ul><li>Odd silence about unions<\/li><\/ul><h3>Research questions<\/h3><ul><li>Who sells these devices\?<\/li><\/ul>/);
  assert.doesNotMatch(html, /Academic notes/, 'no academic part for a web article without academic fields');
});

test('empty parts are skipped; an article with nothing written gets no note', () => {
  const html = buildItemNote({ ...WEB, note: 'Only my take.' }, {});
  assert.match(html, /<h2>My take<\/h2>/);
  assert.doesNotMatch(html, /Claude's angle|AI summary|Response to my take|Research angle/);
  assert.equal(buildItemNote(WEB, {}), null);
  assert.equal(buildItemNote(WEB, { research_angle: '{}', key_points: '[]' }), null);
});

test('academic items: key findings, methodology and limitations under Academic notes', () => {
  const html = buildItemNote({ ...WEB, source: 'zotero' }, {
    summary: 'A paper.', key_points: JSON.stringify(['Finding one']), methodology: 'Interviews (n=40).',
    limitations: JSON.stringify(['Small sample', 'Not discussed']), relevance: 'Bears on care work.', model_used: 'm'
  });
  assert.doesNotMatch(html, /Key points/);
  assert.match(html, /<h2>Academic notes<\/h2><p><em>AI-generated, m<\/em><\/p><h3>Methodology<\/h3><p>Interviews \(n=40\)\.<\/p><h3>Key findings<\/h3><ul><li>Finding one<\/li><\/ul><h3>Limitations<\/h3><ul><li>Small sample<\/li><\/ul><h3>Relevance<\/h3>/);
});

test('Hebrew paragraphs and list items get dir="rtl"; English ones do not', () => {
  const html = buildItemNote({ ...WEB, title: 'בתי החולים', note: 'AI הוא סיפור על עבודת טיפול.\n\nEnglish paragraph.' },
    { key_points: JSON.stringify(['נקודה ראשונה', 'English point']), summary: 'סיכום' });
  assert.match(html, /^<h1 dir="rtl">/);
  assert.match(html, /<p dir="rtl">AI הוא סיפור על עבודת טיפול\.<\/p><p>English paragraph\.<\/p>/);
  assert.match(html, /<li dir="rtl">נקודה ראשונה<\/li><li>English point<\/li>/);
  assert.equal(isRtl('AI הוא סיפור'), true);
  assert.equal(isRtl('An English line with one מילה'), false);
});

test('all text is escaped', () => {
  const html = buildItemNote({ ...WEB, title: '<b>x</b>', note: '<script>alert(1)</script> & "quotes"' }, { summary: '<img src=x onerror=1>' });
  assert.doesNotMatch(html, /<script>|<img|<b>/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt; &amp; &quot;quotes&quot;/);
});

// --- Set note ---

test('set note: title, sanitised analysis without its own list, linked articles', () => {
  const analysis = '<p class="vibe-meta">3 articles</p><div class="set-analysis"><h2>Themes</h2><h3>Labour</h3><p>Shortages <b>everywhere</b></p><ul><li>[1] One</li></ul><script>bad()</script><h2>Articles</h2><ol><li>Old list</li></ol></div>';
  const html = buildSetNote({ label: 'tag “care”', date: '2026-12-22', analysisHtml: analysis, articles: [
    { title: 'One', url: 'https://a.example/1' }, { title: 'שתיים', url: 'keeper://vibe/x' }
  ] });
  assert.match(html, /^<h1>Keeper analysis – tag “care” – 2026-12-22<\/h1>/);
  assert.match(html, /<h2>Themes<\/h2><h3>Labour<\/h3><p>Shortages everywhere<\/p><ul><li>\[1\] One<\/li><\/ul>/);
  assert.doesNotMatch(html, /bad\(\)|Old list|<b>/);
  assert.match(html, /<h2>Articles covered<\/h2><ol><li><a href="https:\/\/a\.example\/1">One<\/a><\/li><li dir="rtl">שתיים<\/li><\/ol>$/);
  assert.equal(safeAnalysisHtml('<p>&lt;x&gt;</p>'), '<p>&lt;x&gt;</p>', 'stays escaped');
});

// --- Duplicate logic (one chunk against a fake Zotero) ---

function fakeZotero(library = {}) {
  const calls = { create: [], update: [], fetch: [] };
  let n = 0;
  const key = () => `NEW${String(++n).padStart(5, '0')}`;
  return {
    calls, library,
    async fetchItemsByKeys(keys) { calls.fetch.push(keys); return keys.map(k => library[k]).filter(Boolean); },
    async createItems(objects) {
      calls.create.push(objects);
      const successful = {}, failed = {};
      objects.forEach((o, i) => {
        if (o.title === 'FAIL') { failed[i] = { code: 400, message: 'bad item' }; return; }
        const k = key();
        library[k] = { key: k, version: 1, data: { ...o } };
        successful[i] = { key: k, version: 1 };
      });
      return { successful, unchanged: {}, failed };
    },
    async updateItems(objects) {
      calls.update.push(objects);
      const successful = {};
      objects.forEach((o, i) => {
        const item = library[o.key];
        assert.equal(o.version, item.version, 'update carries the current version');
        Object.assign(item.data, o); item.version++;
        successful[i] = { key: o.key };
      });
      return { successful, unchanged: {}, failed: {} };
    }
  };
}

function memoryStore() {
  const keys = {}, notes = {};
  return { keys, notes, setItemKey: async (id, k) => { keys[id] = k; }, setNoteKey: async (id, k) => { notes[id] = k; } };
}

test('planExport splits by stored key', () => {
  const { existing, fresh } = planExport([{ id: 1, zotero_key: 'ABCD1234' }, { id: 2, zotero_key: null }, { id: 3, zotero_key: 'bad' }]);
  assert.deepEqual(existing.map(a => a.id), [1]);
  assert.deepEqual(fresh.map(a => a.id), [2, 3]);
});

test('new article: item created in the collection, key stored, child note created', async () => {
  const z = fakeZotero(), store = memoryStore();
  const [r] = await runExportChunk({ articles: [{ ...FULL }], client: z, collectionKey: 'COLL1234', itemType: 'webpage', store });
  assert.deepEqual([r.item, r.note, r.error], ['created', 'created', null]);
  const itemKey = store.keys[1];
  assert.ok(itemKey);
  assert.deepEqual(z.library[itemKey].data.collections, ['COLL1234']);
  const note = z.library[store.notes[1]].data;
  assert.equal(note.itemType, 'note');
  assert.equal(note.parentItem, itemKey);
  assert.deepEqual(note.tags, [{ tag: NOTE_TAG }]);
  assert.match(note.note, /<h2>My take<\/h2>/);
});

test('already exported: added to the new collection, not re-created; Keeper note replaced, not appended', async () => {
  const z = fakeZotero({
    ITEM0001: { key: 'ITEM0001', version: 7, data: { itemType: 'webpage', collections: ['OLDCOLL1'] } },
    NOTE0001: { key: 'NOTE0001', version: 3, data: { itemType: 'note', parentItem: 'ITEM0001', note: '<p>old</p>' } }
  });
  const store = memoryStore();
  const [r] = await runExportChunk({
    articles: [{ ...FULL, zotero_key: 'ITEM0001', zotero_note_key: 'NOTE0001' }],
    client: z, collectionKey: 'COLL1234', itemType: 'newspaperArticle', store
  });
  assert.deepEqual([r.item, r.note], ['added', 'updated']);
  assert.equal(z.calls.create.length, 0, 'nothing created: no duplicate item, no second note');
  assert.deepEqual(z.library.ITEM0001.data.collections, ['OLDCOLL1', 'COLL1234']);
  assert.match(z.library.NOTE0001.data.note, /Claude's angle/);
  assert.deepEqual(store.keys, {}, 'keys unchanged');
});

test('already exported but Keeper note deleted in Zotero: a new note is created', async () => {
  const z = fakeZotero({ ITEM0001: { key: 'ITEM0001', version: 1, data: { collections: [] } } });
  const store = memoryStore();
  const [r] = await runExportChunk({ articles: [{ ...FULL, zotero_key: 'ITEM0001', zotero_note_key: 'GONE0001' }], client: z, collectionKey: 'COLL1234', store });
  assert.deepEqual([r.item, r.note], ['added', 'created']);
  assert.equal(z.library[store.notes[1]].data.parentItem, 'ITEM0001');
});

test('imported paper (zotero_key, no Keeper note yet): added, and gets a Keeper note', async () => {
  const z = fakeZotero({ PAPR0001: { key: 'PAPR0001', version: 2, data: { collections: ['COLL1234'] } } });
  const store = memoryStore();
  const [r] = await runExportChunk({ articles: [{ ...FULL, source: 'zotero', zotero_key: 'PAPR0001' }], client: z, collectionKey: 'COLL1234', store });
  assert.deepEqual([r.item, r.note], ['added', 'created']);
  assert.equal(z.calls.update.length, 0, 'already in that collection: no update needed');
});

test('item deleted in Zotero since the last export: created again with a fresh note', async () => {
  const z = fakeZotero(), store = memoryStore();
  const [r] = await runExportChunk({ articles: [{ ...FULL, zotero_key: 'GONE0001', zotero_note_key: 'GONE0002' }], client: z, collectionKey: 'COLL1234', store });
  assert.deepEqual([r.item, r.note], ['created', 'created']);
  assert.notEqual(store.keys[1], 'GONE0001');
});

test('partial failure: created keys are stored even when later steps throw', async () => {
  const z = fakeZotero(), store = memoryStore();
  const realCreate = z.createItems.bind(z);
  let call = 0;
  z.createItems = async (objects) => {
    if (++call === 2) throw new Error('network down'); // the notes request
    return realCreate(objects);
  };
  await assert.rejects(runExportChunk({
    articles: [{ ...FULL, id: 1 }, { ...FULL, id: 2, title: 'FAIL' }, { ...FULL, id: 3 }],
    client: z, collectionKey: 'COLL1234', store
  }), /network down/);
  assert.deepEqual(Object.keys(store.keys).sort(), ['1', '3'], 'both created items kept their keys');
});

test('a refused item is reported with its reason; the others go through', async () => {
  const z = fakeZotero(), store = memoryStore();
  const results = await runExportChunk({
    articles: [{ ...FULL, id: 1 }, { ...FULL, id: 2, title: 'FAIL' }],
    client: z, collectionKey: 'COLL1234', store
  });
  assert.deepEqual(results.map(r => r.item), ['created', 'failed']);
  assert.match(results[1].error, /bad item \(400\)/);
  assert.equal(results[1].note, null, 'no note for an item that was not created');
});

// --- Database ---

test('migration 0008 adds zotero_note_key', async () => {
  const { readFileSync } = await import('node:fs');
  const sql = readFileSync(new URL('../migrations/0008_zotero_export.sql', import.meta.url), 'utf8');
  assert.match(sql, /ADD COLUMN zotero_note_key TEXT/);
});

test('getExportArticles returns every written field, tags and insights, never vibes', { skip }, async () => {
  const sqlite = new DatabaseSync(':memory:');
  migrate(sqlite);
  const db = {
    prepare(sql) {
      let params = [];
      const isFts = /articles_fts/.test(sql);
      const stmt = {
        bind: (...p) => { params = p; return stmt; },
        first: async () => isFts ? null : sqlite.prepare(sql).get(...params) ?? null,
        all: async () => ({ results: isFts ? [] : sqlite.prepare(sql).all(...params) }),
        run: async () => {
          if (isFts) return { meta: {} };
          const r = sqlite.prepare(sql).run(...params);
          return { meta: { last_row_id: Number(r.lastInsertRowid), changes: r.changes } };
        }
      };
      return stmt;
    }
  };
  const articles = createArticleDb(db);
  const id = await articles.create({ url: 'https://a.example/1', title: 'A', note: 'mine' });
  const vibe = await articles.create({ url: 'keeper://vibe/1', title: 'V', source: 'vibe' });
  await articles.updateClaudeAngle(id, 'From Claude');
  await createTagDb(db).addToArticle(id, 'care');
  await createTagDb(db).addToArticle(id, 'בריאות');
  await createInsightsDb(db).upsert(id, { summary: 'S', take_response: 'T', research_angle: '{"observations":["o"]}' });
  const rows = await getExportArticles(db, [id, vibe]);
  assert.equal(rows.length, 1, 'vibe entries are not exported');
  const r = rows[0];
  assert.equal(r.note, 'mine');
  assert.equal(r.claude_angle, 'From Claude');
  assert.deepEqual(r.tags.split(',').sort(), ['care', 'בריאות']);
  assert.equal(r.ai_summary, 'S');
  assert.equal(r.ai_take_response, 'T');
  assert.ok('zotero_key' in r && 'zotero_note_key' in r);
  const note = buildItemNote(r, insightsOf(r));
  assert.match(note, /My take[\s\S]*Claude's angle[\s\S]*AI summary[\s\S]*Response to my take[\s\S]*Research angle/);
});

// --- Routes: read-only keys ---

const app = (await import('../src/index.js')).default;
const TOKEN = 'zx-test-token';
const req = (path, body) => new Request(`https://keeper.example.com${path}`, {
  method: body ? 'POST' : 'GET',
  headers: { Authorization: `Bearer ${TOKEN}`, 'CF-Connecting-IP': '198.51.100.21', 'Content-Type': 'application/json' },
  body: body ? JSON.stringify(body) : undefined
});

async function routeEnv() {
  const sqlite = new DatabaseSync(':memory:');
  migrate(sqlite);
  const db = {
    prepare(sql) {
      let params = [];
      const isFts = /articles_fts/.test(sql);
      const stmt = {
        bind: (...p) => { params = p; return stmt; },
        first: async () => isFts ? null : sqlite.prepare(sql).get(...params) ?? null,
        all: async () => ({ results: isFts ? [] : sqlite.prepare(sql).all(...params) }),
        run: async () => {
          if (isFts) return { meta: {} };
          const r = sqlite.prepare(sql).run(...params);
          return { meta: { last_row_id: Number(r.lastInsertRowid), changes: r.changes } };
        }
      };
      return stmt;
    }
  };
  sqlite.prepare("INSERT INTO settings (key, value) VALUES ('zotero_api_key', 'k'), ('zotero_user_id', '123')").run();
  const id = await createArticleDb(db).create({ url: 'https://a.example/1', title: 'A', note: 'mine' });
  return { env: { DB: db, KEEPER_TOKEN: TOKEN }, id, sqlite };
}

function stubFetch(handler) {
  const real = globalThis.fetch;
  globalThis.fetch = async (url, opts) => handler(String(url), opts || {});
  return () => { globalThis.fetch = real; };
}

test('preview reports a read-only key and points to the key settings', { skip }, async () => {
  const { env, id } = await routeEnv();
  const restore = stubFetch(async (url) => {
    if (url.endsWith('/keys/current')) return new Response(JSON.stringify({ userID: 123, access: { user: { library: true, notes: true } } }));
    return new Response('[]');
  });
  try {
    const res = await app.fetch(req(`/api/zotero/export/preview?ids=${id}`), env);
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.deepEqual([body.count, body.inZotero, body.canWrite, body.writeProblem], [1, 0, false, 'read-only']);
    assert.equal(body.keysUrl, 'https://www.zotero.org/settings/keys');
  } finally { restore(); }
});

test('a 403 from Zotero on write becomes a clear 403 with the key settings link', { skip }, async () => {
  const { env } = await routeEnv();
  const restore = stubFetch(async () => new Response('Write access denied', { status: 403 }));
  try {
    const res = await app.fetch(req('/api/zotero/export/collection', { name: 'Keeper – 2026-12-22' }), env);
    const body = await res.json();
    assert.equal(res.status, 403);
    assert.equal(body.code, 'zotero_write_forbidden');
    assert.match(body.error, /Allow write access/);
    assert.equal(body.keysUrl, 'https://www.zotero.org/settings/keys');
  } finally { restore(); }
});

test('items route: creates, stores the key, then exports again without duplicating', { skip }, async () => {
  const { env, id, sqlite } = await routeEnv();
  const library = {};
  let n = 0;
  const restore = stubFetch(async (url, opts) => {
    const u = new URL(url);
    if (opts.method === 'POST' && u.pathname.endsWith('/items')) {
      const objects = JSON.parse(opts.body);
      const successful = {};
      objects.forEach((o, i) => {
        if (o.key) { Object.assign(library[o.key].data, o); library[o.key].version++; successful[i] = { key: o.key }; return; }
        const key = `KEY${String(++n).padStart(5, '0')}`;
        library[key] = { key, version: 1, data: { ...o } };
        successful[i] = { key, version: 1 };
      });
      return new Response(JSON.stringify({ successful, failed: {} }));
    }
    if (u.pathname.endsWith('/items') && u.searchParams.get('itemKey')) {
      return new Response(JSON.stringify(u.searchParams.get('itemKey').split(',').map(k => library[k]).filter(Boolean)));
    }
    return new Response('{}', { status: 404 });
  });
  try {
    let res = await app.fetch(req('/api/zotero/export/items', { collection: 'COLLAAAA', ids: [id] }), env);
    let body = await res.json();
    assert.deepEqual([body.results[0].item, body.results[0].note], ['created', 'created']);
    const row = sqlite.prepare('SELECT zotero_key, zotero_note_key FROM articles WHERE id = ?').get(id);
    assert.ok(row.zotero_key && row.zotero_note_key, 'keys stored');

    res = await app.fetch(req('/api/zotero/export/items', { collection: 'COLLBBBB', ids: [id] }), env);
    body = await res.json();
    assert.deepEqual([body.results[0].item, body.results[0].note], ['added', 'updated']);
    assert.equal(Object.keys(library).length, 2, 'still one item and one note');
    assert.deepEqual(library[row.zotero_key].data.collections, ['COLLAAAA', 'COLLBBBB']);

    assert.equal((await app.fetch(req('/api/zotero/export/items', { collection: 'bad', ids: [id] }), env)).status, 400);
    const tooMany = Array.from({ length: 26 }, (_, i) => i + 1);
    assert.equal((await app.fetch(req('/api/zotero/export/items', { collection: 'COLLAAAA', ids: tooMany }), env)).status, 400);
  } finally { restore(); }
});

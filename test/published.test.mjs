// Publication dates: extraction from page metadata, manual entry, the
// metadata backfill, sorting by date, set order, and the Zotero date.
// Run: node --test test/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractPublishedAt, parseDateValue, parsePublishedInput } from '../src/published.js';
import { createArticleDb, getArticleSet } from '../src/database.js';
import { mapArticleToItem } from '../src/zoteroexport.js';
import { migrate } from './migrate.mjs';

let DatabaseSync = null;
try { ({ DatabaseSync } = await import('node:sqlite')); } catch { /* older Node */ }
const skip = DatabaseSync ? false : 'node:sqlite is not available in this Node version';

const app = (await import('../src/index.js')).default;
const TOKEN = 'published-token';
const NOW = Date.UTC(2026, 11, 29, 12);
const day = (ms) => new Date(ms).toISOString().slice(0, 10);
const page = (head, body = '') => `<!DOCTYPE html><html><head>${head}</head><body>${body}</body></html>`;

// --- Extraction -------------------------------------------------------------------

test('article:published_time and og:published_time', () => {
  assert.equal(day(extractPublishedAt(page('<meta property="article:published_time" content="2026-12-12T08:30:00+02:00">'), NOW)), '2026-12-12');
  assert.equal(day(extractPublishedAt(page('<meta content="2025-03-02T10:00:00Z" property="og:published_time" />'), NOW)), '2025-03-02');
});

test('JSON-LD datePublished, including @graph and NewsArticle', () => {
  const graph = page(`<script type="application/ld+json">{"@context":"https://schema.org","@graph":[
    {"@type":"WebPage","datePublished":"2020-01-01"},
    {"@type":"NewsArticle","headline":"x","datePublished":"2026-11-03T05:00:00Z"}]}</script>`);
  assert.equal(day(extractPublishedAt(graph, NOW)), '2026-11-03', 'the article node beats the WebPage node');
  const list = page(`<script type="application/ld+json">[{"@type":["ReportageNewsArticle"],"datePublished":"2024-06-07"}]</script>`);
  assert.equal(day(extractPublishedAt(list, NOW)), '2024-06-07');
  const broken = page(`<script type="application/ld+json">{ not json</script><meta name="pubdate" content="2023-02-03">`);
  assert.equal(day(extractPublishedAt(broken, NOW)), '2023-02-03', 'bad JSON-LD is skipped');
});

test('itemprop, Parse.ly, Sailthru and other metas', () => {
  assert.equal(day(extractPublishedAt(page('', '<span itemprop="datePublished" content="2022-08-09">Aug 9</span>'), NOW)), '2022-08-09');
  assert.equal(day(extractPublishedAt(page('', '<time itemprop="datePublished" datetime="2022-08-10T00:00:00Z">x</time>'), NOW)), '2022-08-10');
  assert.equal(day(extractPublishedAt(page('<meta name="parsely-pub-date" content="2021-05-06T00:00:00Z">'), NOW)), '2021-05-06');
  assert.equal(day(extractPublishedAt(page(`<meta name="parsely-page" content='{"title":"x","pub_date":"2021-05-07T00:00:00Z"}'>`), NOW)), '2021-05-07');
  assert.equal(day(extractPublishedAt(page('<meta name="sailthru.date" content="2021-05-08 10:00:00">'), NOW)), '2021-05-08');
  assert.equal(day(extractPublishedAt(page('<meta name="citation_publication_date" content="2019/04/01">'), NOW)), '2019-04-01');
});

test('a <time datetime> counts only inside <article>', () => {
  assert.equal(extractPublishedAt(page('', '<header><time datetime="2026-12-29">today</time></header>'), NOW), null);
  assert.equal(day(extractPublishedAt(page('', '<article><h1>x</h1><time datetime="2018-10-11">Oct</time></article>'), NOW)), '2018-10-11');
});

test('obviously wrong dates are ignored: future, before 1990, nonsense', () => {
  assert.equal(extractPublishedAt(page('<meta property="article:published_time" content="2030-01-01">'), NOW), null);
  assert.equal(extractPublishedAt(page('<meta property="article:published_time" content="1970-01-01">'), NOW), null);
  assert.equal(extractPublishedAt(page('<meta property="article:published_time" content="yesterday">'), NOW), null);
  // A bad first choice falls through to the next source.
  assert.equal(day(extractPublishedAt(page('<meta property="article:published_time" content="2099-01-01"><meta name="pubdate" content="2015-07-08">'), NOW)), '2015-07-08');
  assert.equal(extractPublishedAt('', NOW), null);
});

test('parseDateValue: epoch seconds / ms, compact and offset forms', () => {
  assert.equal(day(parseDateValue('1700000000', NOW)), '2023-11-14');
  assert.equal(day(parseDateValue('1700000000000', NOW)), '2023-11-14');
  assert.equal(day(parseDateValue('20240102', NOW)), '2024-01-02');
  assert.equal(day(parseDateValue('2024-01-02T23:00:00+0200', NOW)), '2024-01-02');
});

test('parsePublishedInput: a date, empty to clear, nonsense refused', () => {
  assert.deepEqual(parsePublishedInput('2026-12-12', NOW), { ok: true, value: Date.UTC(2026, 11, 12, 12) });
  assert.deepEqual(parsePublishedInput('', NOW), { ok: true, value: null });
  assert.deepEqual(parsePublishedInput(null, NOW), { ok: true, value: null });
  for (const bad of ['2026-02-30', '12/12/2026', '2031-01-01', '1980-01-01', 'soon']) {
    assert.equal(parsePublishedInput(bad, NOW).ok, false, bad);
  }
});

// --- Database and routes ------------------------------------------------------------

function d1(sqlite) {
  return {
    prepare(sql) {
      let params = [];
      const isFts = /articles_fts/.test(sql);
      const stmt = {
        bind: (...p) => { params = p; return stmt; },
        first: async () => (isFts ? null : sqlite.prepare(sql).get(...params) ?? null),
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
}

function setup() {
  const sqlite = new DatabaseSync(':memory:');
  migrate(sqlite);
  const db = d1(sqlite);
  return { sqlite, db, env: { DB: db, KEEPER_TOKEN: TOKEN }, articleDb: createArticleDb(db) };
}

const req = (method, path, body) => new Request(`https://keeper.example.com${path}`, {
  method,
  headers: { Authorization: `Bearer ${TOKEN}`, 'CF-Connecting-IP': '198.51.100.61', 'Content-Type': 'application/json' },
  body: body ? JSON.stringify(body) : undefined
});

async function withFetch(handler, fn) {
  const real = globalThis.fetch;
  globalThis.fetch = handler;
  try { return await fn(); } finally { globalThis.fetch = real; }
}

const ARTICLE_PAGE = page(
  '<title>Robots in the ward</title><meta property="article:published_time" content="2025-09-14T06:00:00Z">',
  `<article><h1>Robots in the ward</h1>${'<p>Hospitals are trialling robots on night shifts, and nurses have views about it. </p>'.repeat(20)}</article>`
);

test('saving a page stores its publication date as extracted', { skip }, async () => {
  const { env } = setup();
  const res = await withFetch(async () => new Response(ARTICLE_PAGE, { status: 200, headers: { 'Content-Type': 'text/html' } }),
    () => app.fetch(req('POST', '/api/articles', { url: 'https://news.example/robots' }), env));
  assert.equal(res.status, 201);
  const body = await res.json();
  assert.equal(day(body.published_at), '2025-09-14');
  assert.equal(body.published_source, 'extracted');
  assert.ok(body.published_checked_at, 'looked for at save time, so the backfill skips it');
});

test('PATCH published_at sets a manual date; null clears it; bad input → 400', { skip }, async () => {
  const { env, articleDb } = setup();
  const id = await articleDb.create({ url: 'https://news.example/a', title: 'A' });
  let res = await app.fetch(req('PATCH', `/api/articles/${id}`, { published_at: '2024-03-05' }), env);
  assert.equal(res.status, 200);
  let body = await res.json();
  assert.equal(day(body.published_at), '2024-03-05');
  assert.equal(body.published_source, 'manual');
  res = await app.fetch(req('PATCH', `/api/articles/${id}`, { published_at: null }), env);
  body = await res.json();
  assert.equal(body.published_at, null);
  assert.equal(body.published_source, null);
  res = await app.fetch(req('PATCH', `/api/articles/${id}`, { published_at: '2099-01-01' }), env);
  assert.equal(res.status, 400);
});

test('the paste dialog can set the date along with the text', { skip }, async () => {
  const { env, articleDb } = setup();
  const id = await articleDb.create({ url: 'https://news.example/b', title: 'B' });
  const res = await app.fetch(req('PUT', `/api/articles/${id}/text`, { text: 'Pasted paragraph.\n\nAnother one.', published_at: '2023-01-02' }), env);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(day(body.published_at), '2023-01-02');
  assert.equal(body.published_source, 'manual');
  assert.equal(body.text_source, 'pasted');
});

test('backfill: dates for old web articles, blocked sites skipped quietly, never twice', { skip }, async () => {
  const { sqlite, env, articleDb } = setup();
  const ins = sqlite.prepare('INSERT INTO articles (url, title, source, created_at, updated_at, published_at, published_source) VALUES (?, ?, ?, 0, 0, ?, ?)');
  ins.run('https://ok.example/dated', 'Dated', 'web', null, null);
  ins.run('https://blocked.example/x', 'Blocked', 'web', null, null);
  ins.run('https://ok.example/manual', 'Manual', 'web', Date.UTC(2010, 0, 1), 'manual');
  ins.run('keeper://vibe/1', 'Vibe', 'vibe', null, null);
  ins.run('https://doi.org/10.1/z', 'Paper', 'zotero', null, null);
  assert.equal((await articleDb.counts()).publishedPending, 2, 'only web articles without a date');

  const fetched = [];
  const handler = async (url) => {
    fetched.push(String(url));
    if (String(url).includes('blocked')) return new Response('Forbidden', { status: 403 });
    return new Response(page('<meta property="article:published_time" content="2022-02-22T00:00:00Z">'), { status: 200 });
  };
  const res = await withFetch(handler, () => app.fetch(req('POST', '/api/articles/published-backfill'), env));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { checked: 2, found: 1, remaining: 0 });
  const rows = Object.fromEntries(sqlite.prepare('SELECT title, published_at, published_source FROM articles').all().map(r => [r.title, r]));
  assert.equal(day(rows.Dated.published_at), '2022-02-22');
  assert.equal(rows.Dated.published_source, 'extracted');
  assert.equal(rows.Blocked.published_at, null);
  assert.equal(day(rows.Manual.published_at), '2010-01-01', 'a manual date is never touched');
  assert.ok(!fetched.some(u => u.includes('manual')), 'articles with a date are not fetched');

  fetched.length = 0;
  const again = await withFetch(handler, () => app.fetch(req('POST', '/api/articles/published-backfill'), env));
  assert.deepEqual(await again.json(), { checked: 0, found: 0, remaining: 0 });
  assert.equal(fetched.length, 0, 'blocked sites are not retried');
});

test('sort=published_*: dated articles in order, undated last; saved sorts too', { skip }, async () => {
  const { sqlite, env } = setup();
  const ins = sqlite.prepare('INSERT INTO articles (url, title, created_at, updated_at, published_at) VALUES (?, ?, ?, 0, ?)');
  ins.run('https://a.example/1', 'Old pub, saved last', 300, Date.UTC(2001, 0, 1));
  ins.run('https://a.example/2', 'No date', 200, null);
  ins.run('https://a.example/3', 'New pub, saved first', 100, Date.UTC(2020, 0, 1));
  const titles = async (sort) => (await (await app.fetch(req('GET', `/api/articles?done=all&sort=${sort}`), env)).json()).map(a => a.title);
  assert.deepEqual(await titles('published_desc'), ['New pub, saved first', 'Old pub, saved last', 'No date']);
  assert.deepEqual(await titles('published_asc'), ['Old pub, saved last', 'New pub, saved first', 'No date']);
  assert.deepEqual(await titles('saved_desc'), ['Old pub, saved last', 'No date', 'New pub, saved first']);
  assert.deepEqual(await titles('saved_asc'), ['New pub, saved first', 'No date', 'Old pub, saved last']);
  assert.deepEqual(await titles('bogus'), await titles('saved_desc'), 'an unknown sort falls back to newest saved');
});

test('set analyses list articles by publication date where known, else saved', { skip }, async () => {
  const { sqlite, db } = setup();
  const ins = sqlite.prepare('INSERT INTO articles (url, title, created_at, updated_at, published_at) VALUES (?, ?, ?, 0, ?)');
  ins.run('https://a.example/1', 'Saved 2026, published 2001', Date.UTC(2026, 0, 1), Date.UTC(2001, 0, 1));
  ins.run('https://a.example/2', 'Saved 2010, no date', Date.UTC(2010, 0, 1), null);
  ins.run('https://a.example/3', 'Saved 2025, published 2024', Date.UTC(2025, 0, 1), Date.UTC(2024, 0, 1));
  const rows = await getArticleSet(db, { ids: [1, 2, 3] });
  assert.deepEqual(rows.map(r => r.title), ['Saved 2026, published 2001', 'Saved 2010, no date', 'Saved 2025, published 2024']);
  assert.ok('published_at' in rows[0]);
});

test('Send to Zotero uses published_at for the item date', () => {
  const item = mapArticleToItem({ id: 1, title: 'T', url: 'https://a.example/x', site_name: 'A', published_at: Date.UTC(2024, 4, 6, 12), created_at: Date.UTC(2026, 0, 1) }, { collectionKey: 'COLL1234' });
  assert.equal(item.date, '2024-05-06');
  const undated = mapArticleToItem({ id: 2, title: 'U', url: 'https://a.example/y', created_at: Date.UTC(2026, 0, 1) }, { collectionKey: 'COLL1234' });
  assert.equal(undated.date, undefined);
});

test('the list has a sort control with the four orders', async () => {
  const { readFileSync } = await import('node:fs');
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  for (const v of ['saved_desc', 'saved_asc', 'published_desc', 'published_asc']) assert.match(html, new RegExp(`<option value="${v}">`));
  assert.match(html, /id="readerPublishedInput"/);
  assert.match(html, /id="pastePublishedInput"/);
  assert.match(html, /id="replaceTextBtn"/);
});

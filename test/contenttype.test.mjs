// News / Social / Other: the domain rules, save-time classification, the
// backfill, the reader's override and the list filter; tags sorted without
// regard to case.
// Run: node --test test/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classify, isContentType, CONTENT_TYPES } from '../src/contenttype.js';
import { createArticleDb, createTagDb } from '../src/database.js';
import { migrate } from './migrate.mjs';

let DatabaseSync = null;
try { ({ DatabaseSync } = await import('node:sqlite')); } catch { /* older Node */ }
const skip = DatabaseSync ? false : 'node:sqlite is not available in this Node version';

const app = (await import('../src/index.js')).default;
const TOKEN = 'content-type-token';

// --- Domain rules ---------------------------------------------------------------

test('social sites, including subdomains and mobile hosts', () => {
  for (const url of [
    'https://www.facebook.com/groups/123/posts/456',
    'https://m.facebook.com/story.php?id=1',
    'https://fb.com/x',
    'https://x.com/someone/status/1',
    'https://twitter.com/someone/status/1',
    'https://mobile.twitter.com/someone/status/1',
    'https://www.instagram.com/p/abc/',
    'https://www.threads.net/@someone/post/1',
    'https://www.linkedin.com/posts/someone_activity-1',
    'https://old.reddit.com/r/sociology/comments/1/',
    'https://www.tiktok.com/@someone/video/1',
    'https://bsky.app/profile/someone.bsky.social/post/1',
    'https://t.me/channel/123',
    'https://mastodon.social/@someone/1',
    'https://fosstodon.org/@someone/1',
    'https://mastodon.example.org/@someone/1',
    'https://mstdn.jp/@someone/1'
  ]) assert.equal(classify(url, 'web'), 'social', url);
});

test('newsletters, blog platforms and video are other', () => {
  for (const url of [
    'https://someone.substack.com/p/a-post',
    'https://substack.com/home/post/p-1',
    'https://medium.com/@someone/a-post-1',
    'https://www.youtube.com/watch?v=abc',
    'https://youtu.be/abc'
  ]) assert.equal(classify(url, 'web'), 'other', url);
});

test('keeper:// items, vibes and Zotero imports are other', () => {
  assert.equal(classify('keeper://vibe/1234', 'vibe'), 'other');
  assert.equal(classify('keeper://zotero/ABCD1234', 'zotero'), 'other');
  assert.equal(classify('https://doi.org/10.1/x', 'zotero'), 'other');
  assert.equal(classify('keeper://something', 'web'), 'other');
  assert.equal(classify('', 'web'), 'other');
});

test('everything else is news; look-alike domains are not social', () => {
  for (const url of [
    'https://www.haaretz.co.il/news/1',
    'https://www.nytimes.com/2025/01/01/tech/x.html',
    'https://notfacebook.com/x',
    'https://facebook.com.evil.example/x',
    'https://www.ex.com/x',
    'https://example.org/youtube.com'
  ]) assert.equal(classify(url, 'web'), 'news', url);
});

test('isContentType accepts only the three types', () => {
  assert.deepEqual(CONTENT_TYPES, ['news', 'social', 'other']);
  for (const t of CONTENT_TYPES) assert.ok(isContentType(t));
  for (const t of ['vibe', '', null, undefined, 'News']) assert.ok(!isContentType(t));
});

// --- Database and routes ---------------------------------------------------------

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
  return { sqlite, env: { DB: db, KEEPER_TOKEN: TOKEN }, articleDb: createArticleDb(db), tagDb: createTagDb(db) };
}

const req = (method, path, body) => new Request(`https://keeper.example.com${path}`, {
  method,
  headers: { Authorization: `Bearer ${TOKEN}`, 'CF-Connecting-IP': '198.51.100.52', 'Content-Type': 'application/json' },
  body: body ? JSON.stringify(body) : undefined
});

test('create() classifies on save', { skip }, async () => {
  const { articleDb } = setup();
  const a = await articleDb.create({ url: 'https://x.com/a/status/1', title: 'A post' });
  const b = await articleDb.create({ url: 'https://www.haaretz.co.il/news/1', title: 'News' });
  const c = await articleDb.create({ url: 'keeper://vibe/1', title: 'Analysis', source: 'vibe' });
  assert.equal((await articleDb.findById(a)).content_type, 'social');
  assert.equal((await articleDb.findById(b)).content_type, 'news');
  assert.equal((await articleDb.findById(c)).content_type, 'other');
});

test('backfill classifies old rows, skips overrides, reports what is left', { skip }, async () => {
  const { sqlite, env, articleDb } = setup();
  const ins = sqlite.prepare('INSERT INTO articles (url, title, source, created_at, updated_at) VALUES (?, ?, ?, 0, 0)');
  ins.run('https://www.reddit.com/r/x/comments/1', 'R', 'web');
  ins.run('https://www.bbc.co.uk/news/1', 'B', 'web');
  ins.run('keeper://zotero/ABCD1234', 'Z', 'zotero');
  ins.run('https://www.facebook.com/p/1', 'Mine', 'web');
  // The reader already chose a type for the last one.
  sqlite.prepare("UPDATE articles SET content_type = 'news', content_type_manual = 1 WHERE title = 'Mine'").run();

  assert.equal((await articleDb.counts()).unclassified, 3);
  const res = await app.fetch(req('POST', '/api/articles/classify'), env);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { classified: 3, remaining: 0 });

  const byTitle = Object.fromEntries(sqlite.prepare('SELECT title, content_type FROM articles').all().map(r => [r.title, r.content_type]));
  assert.deepEqual(byTitle, { R: 'social', B: 'news', Z: 'other', Mine: 'news' });
  assert.equal((await articleDb.counts()).unclassified, 0);
});

test('backfill works in batches over D1\'s parameter limit', { skip }, async () => {
  const { sqlite, articleDb } = setup();
  const ins = sqlite.prepare('INSERT INTO articles (url, title, created_at, updated_at) VALUES (?, ?, 0, 0)');
  for (let i = 0; i < 250; i++) ins.run(`https://site${i}.example.com/a`, `T${i}`);
  assert.deepEqual(await articleDb.classifyPending(200), { classified: 200, remaining: 50 });
  assert.deepEqual(await articleDb.classifyPending(200), { classified: 50, remaining: 0 });
});

test('PATCH content_type stores an override that the backfill never changes', { skip }, async () => {
  const { sqlite, env, articleDb } = setup();
  const id = await articleDb.create({ url: 'https://www.facebook.com/p/1', title: 'Post' });
  let res = await app.fetch(req('PATCH', `/api/articles/${id}`, { content_type: 'news' }), env);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.content_type, 'news');
  assert.equal(body.content_type_manual, 1);
  // Even if the type were cleared, the override flag keeps the backfill off it.
  sqlite.prepare('UPDATE articles SET content_type = NULL WHERE id = ?').run(id);
  await articleDb.classifyPending();
  assert.equal((await articleDb.findById(id)).content_type, null);

  res = await app.fetch(req('PATCH', `/api/articles/${id}`, { content_type: 'vibe' }), env);
  assert.equal(res.status, 400);
});

test('GET /api/articles?contentType= filters; vibes stay a source', { skip }, async () => {
  const { env, articleDb } = setup();
  await articleDb.create({ url: 'https://x.com/a/status/1', title: 'Social' });
  await articleDb.create({ url: 'https://www.ynet.co.il/1', title: 'News' });
  await articleDb.create({ url: 'https://youtu.be/1', title: 'Video' });
  await articleDb.create({ url: 'keeper://vibe/1', title: 'Analysis', source: 'vibe' });
  const titles = async (qs) => (await (await app.fetch(req('GET', `/api/articles?${qs}`), env)).json()).map(a => a.title).sort();
  assert.deepEqual(await titles('contentType=social'), ['Social']);
  assert.deepEqual(await titles('contentType=news'), ['News']);
  assert.deepEqual(await titles('source=vibe'), ['Analysis']);
  assert.deepEqual(await titles('contentType=bogus'), ['Analysis', 'News', 'Social', 'Video']);
  const list = await (await app.fetch(req('GET', '/api/articles?contentType=social'), env)).json();
  assert.equal(list[0].content_type, 'social', 'list rows carry content_type');
});

test('tags are listed case-insensitively', { skip }, async () => {
  const { tagDb, articleDb } = setup();
  const id = await articleDb.create({ url: 'https://example.com/a', title: 'A' });
  for (const name of ['zebra', 'Apple', 'banana', 'Cherry']) await tagDb.addToArticle(id, name);
  assert.deepEqual((await tagDb.list()).map(t => t.name), ['Apple', 'banana', 'Cherry', 'zebra']);
  assert.deepEqual((await tagDb.getForArticle(id)).map(t => t.name), ['Apple', 'banana', 'Cherry', 'zebra']);
});

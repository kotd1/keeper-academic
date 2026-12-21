// Cross-article analysis: GET /api/articles/set (by ids or tag).
// Run: node --test test/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createArticleDb, createTagDb, createInsightsDb, getArticleSet, SET_MAX_ARTICLES } from '../src/database.js';
import { migrate } from './migrate.mjs';

const app = (await import('../src/index.js')).default;

let DatabaseSync;
try {
  ({ DatabaseSync } = await import('node:sqlite'));
} catch {
  DatabaseSync = null;
}
const skip = DatabaseSync ? false : 'node:sqlite is not available in this Node version';

function d1(sqlite) {
  return {
    prepare(sql) {
      let params = [];
      const isFts = /articles_fts/.test(sql); // FTS5 is not in node:sqlite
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
}

async function library() {
  const sqlite = new DatabaseSync(':memory:');
  migrate(sqlite);
  const db = d1(sqlite);
  const articles = createArticleDb(db);
  const tags = createTagDb(db);
  const ids = [];
  for (let i = 1; i <= 4; i++) {
    ids.push(await articles.create({ url: `https://a.example/${i}`, title: `A${i}`, content: '', note: i === 2 ? 'my take' : undefined }));
  }
  // Distinct, increasing creation times so ordering is testable.
  ids.forEach((id, i) => sqlite.prepare('UPDATE articles SET created_at = ? WHERE id = ?').run(1000 + i, id));
  await tags.addToArticle(ids[0], 'surveillance');
  await tags.addToArticle(ids[2], 'surveillance');
  await tags.addToArticle(ids[2], 'israel');
  await createInsightsDb(db).upsert(ids[2], { summary: 'S3' });
  return { db, ids };
}

test('getArticleSet by tag returns tagged articles, oldest first, with all their tags', { skip }, async () => {
  const { db, ids } = await library();
  const rows = await getArticleSet(db, { tag: 'surveillance' });
  assert.deepEqual(rows.map(r => r.id), [ids[0], ids[2]]);
  assert.deepEqual(rows[1].tags.split(',').sort(), ['israel', 'surveillance'], 'all tags, not just the filter tag');
  assert.equal(rows[1].insight_summary, 'S3');
});

test('getArticleSet by ids returns notes and ignores unknown ids', { skip }, async () => {
  const { db, ids } = await library();
  const rows = await getArticleSet(db, { ids: [ids[3], ids[1], 9999] });
  assert.deepEqual(rows.map(r => r.id), [ids[1], ids[3]]);
  assert.equal(rows[0].note, 'my take');
  assert.deepEqual(await getArticleSet(db, {}), []);
});

const TOKEN = 'set-test-token';
const get = (path) => new Request(`https://keeper.example.com${path}`, {
  headers: { Authorization: `Bearer ${TOKEN}`, 'CF-Connecting-IP': '198.51.100.11' }
});

test('GET /api/articles/set validates input and is not swallowed by /:id', { skip }, async () => {
  const { db, ids } = await library();
  const env = { DB: db, KEEPER_TOKEN: TOKEN };
  assert.equal((await app.fetch(get('/api/articles/set'), env)).status, 400);
  assert.equal((await app.fetch(get('/api/articles/set?ids=abc'), env)).status, 400);
  const tooMany = Array.from({ length: SET_MAX_ARTICLES + 1 }, (_, i) => i + 1).join(',');
  assert.equal((await app.fetch(get(`/api/articles/set?ids=${tooMany}`), env)).status, 400);

  let res = await app.fetch(get(`/api/articles/set?ids=${ids[0]},${ids[1]}`), env);
  assert.equal(res.status, 200);
  assert.equal((await res.json()).length, 2);

  res = await app.fetch(get('/api/articles/set?tag=surveillance'), env);
  assert.deepEqual((await res.json()).map(r => r.title), ['A1', 'A3']);
});

test('getArticleSet returns url always, and content/abstract only with full', { skip }, async () => {
  const { db, ids } = await library();
  const lean = await getArticleSet(db, { ids: [ids[0]] });
  assert.equal(lean[0].url, 'https://a.example/1');
  assert.equal('content' in lean[0], false, 'no full text for the local model');
  const full = await getArticleSet(db, { ids: [ids[0]], full: true });
  assert.ok('content' in full[0] && 'abstract' in full[0]);
});

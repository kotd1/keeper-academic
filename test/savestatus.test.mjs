// "Already read" at save time: POST /api/articles with readingStatus.
// Run: node --test test/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createArticleDb, READING_STATUSES } from '../src/database.js';
import { migrate } from './migrate.mjs';

let DatabaseSync = null;
try { ({ DatabaseSync } = await import('node:sqlite')); } catch { /* older Node */ }
const skip = DatabaseSync ? false : 'node:sqlite is not available in this Node version';

const app = (await import('../src/index.js')).default;
const TOKEN = 'save-status-token';

// node:sqlite behind the D1 interface; FTS statements are no-ops (no FTS5).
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
  return { env: { DB: db, KEEPER_TOKEN: TOKEN }, articleDb: createArticleDb(db) };
}

const PAGE = `<!DOCTYPE html><html><head><title>Robots in the ward</title></head><body><article>
  <h1>Robots in the ward</h1>${'<p>Hospitals are trialling robots on night shifts, and nurses have views about it. </p>'.repeat(20)}
</article></body></html>`;

// The article fetch goes to the network; answer it with a fixed page.
async function withPage(fn) {
  const real = globalThis.fetch;
  globalThis.fetch = async () => new Response(PAGE, { status: 200, headers: { 'Content-Type': 'text/html' } });
  try { return await fn(); } finally { globalThis.fetch = real; }
}

const post = (body) => new Request('https://keeper.example.com/api/articles', {
  method: 'POST',
  headers: { Authorization: `Bearer ${TOKEN}`, 'CF-Connecting-IP': '198.51.100.41', 'Content-Type': 'application/json' },
  body: JSON.stringify(body)
});

test('READING_STATUSES lists the four statuses', () => {
  assert.deepEqual(READING_STATUSES, ['unread', 'reading', 'read', 'reviewed']);
});

test('saving with readingStatus "read" stores it and the time it was set', { skip }, async () => {
  const { env } = setup();
  const before = Date.now();
  const res = await withPage(() => app.fetch(post({ url: 'https://news.example/robots', readingStatus: 'read' }), env));
  assert.equal(res.status, 201);
  const body = await res.json();
  assert.equal(body.reading_status, 'read');
  assert.ok(body.reading_status_updated_at >= before);
});

test('every valid status is accepted', { skip }, async () => {
  const { env } = setup();
  for (const [i, status] of READING_STATUSES.entries()) {
    const res = await withPage(() => app.fetch(post({ url: `https://news.example/s${i}`, readingStatus: status }), env));
    assert.equal(res.status, 201, status);
    assert.equal((await res.json()).reading_status, status);
  }
});

test('without readingStatus a new article is unread, with no status time', { skip }, async () => {
  const { env } = setup();
  const res = await withPage(() => app.fetch(post({ url: 'https://news.example/plain' }), env));
  const body = await res.json();
  assert.equal(body.reading_status, 'unread');
  assert.equal(body.reading_status_updated_at, null);
});

test('an invalid readingStatus is refused with 400 and nothing is saved', { skip }, async () => {
  const { env, articleDb } = setup();
  for (const bad of ['done', 'READ', '', 42, ['read']]) {
    const res = await withPage(() => app.fetch(post({ url: 'https://news.example/bad', readingStatus: bad }), env));
    assert.equal(res.status, 400, JSON.stringify(bad));
    assert.match((await res.json()).error, /readingStatus/);
  }
  assert.equal(await articleDb.findByUrl('https://news.example/bad'), null);
});

test('saving a URL that is already there applies the status to it (409 with the new status)', { skip }, async () => {
  const { env, articleDb } = setup();
  const first = await withPage(() => app.fetch(post({ url: 'https://news.example/again' }), env));
  const { id } = await first.json();

  const res = await withPage(() => app.fetch(post({ url: 'https://news.example/again', readingStatus: 'read' }), env));
  assert.equal(res.status, 409);
  const body = await res.json();
  assert.equal(body.id, id);
  assert.equal(body.reading_status, 'read');
  assert.equal(body.previous_status, 'unread');
  const row = await articleDb.findById(id);
  assert.equal(row.reading_status, 'read');
  assert.ok(row.reading_status_updated_at > 0);
});

test('a duplicate save without readingStatus leaves the existing status alone', { skip }, async () => {
  const { env, articleDb } = setup();
  const first = await withPage(() => app.fetch(post({ url: 'https://news.example/kept', readingStatus: 'reviewed' }), env));
  const { id } = await first.json();
  const res = await withPage(() => app.fetch(post({ url: 'https://news.example/kept' }), env));
  assert.equal(res.status, 409);
  assert.equal((await res.json()).reading_status, 'reviewed');
  assert.equal((await articleDb.findById(id)).reading_status, 'reviewed');
});

// --- Batch status (the selection bar's Mark as read / Mark unread) ---

const batch = (body) => new Request('https://keeper.example.com/api/articles/reading-status', {
  method: 'POST',
  headers: { Authorization: `Bearer ${TOKEN}`, 'CF-Connecting-IP': '198.51.100.42', 'Content-Type': 'application/json' },
  body: JSON.stringify(body)
});

test('batch status marks many articles and returns their previous statuses for Undo', { skip }, async () => {
  const { env, articleDb } = setup();
  const a = await articleDb.create({ url: 'https://b.example/1', title: 'A' });
  const b = await articleDb.create({ url: 'https://b.example/2', title: 'B', readingStatus: 'reading' });
  const res = await app.fetch(batch({ ids: [a, b, a, 99999], status: 'read' }), env);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.status, 'read');
  assert.deepEqual(body.previous, { [a]: 'unread', [b]: 'reading' }, 'only existing ids, once each');
  assert.equal((await articleDb.findById(a)).reading_status, 'read');
  assert.equal((await articleDb.findById(b)).reading_status, 'read');
  assert.ok((await articleDb.findById(b)).reading_status_updated_at > 0);

  // Undo: one request per earlier status puts each back.
  await app.fetch(batch({ ids: [a], status: 'unread' }), env);
  await app.fetch(batch({ ids: [b], status: 'reading' }), env);
  assert.equal((await articleDb.findById(a)).reading_status, 'unread');
  assert.equal((await articleDb.findById(b)).reading_status, 'reading');
});

test('batch status works past D1’s 100-parameter limit', { skip }, async () => {
  const { env, articleDb } = setup();
  const ids = [];
  for (let i = 0; i < 205; i++) ids.push(await articleDb.create({ url: `https://b.example/many/${i}`, title: `T${i}` }));
  const res = await app.fetch(batch({ ids, status: 'read' }), env);
  assert.equal(res.status, 200);
  assert.equal(Object.keys((await res.json()).previous).length, 205);
  assert.equal((await articleDb.findById(ids[204])).reading_status, 'read');
});

test('batch status refuses a bad status, no ids, or too many', { skip }, async () => {
  const { env } = setup();
  assert.equal((await app.fetch(batch({ ids: [1], status: 'done' }), env)).status, 400);
  assert.equal((await app.fetch(batch({ ids: [], status: 'read' }), env)).status, 400);
  assert.equal((await app.fetch(batch({ ids: 'x', status: 'read' }), env)).status, 400);
  const tooMany = Array.from({ length: 501 }, (_, i) => i + 1);
  assert.equal((await app.fetch(batch({ ids: tooMany, status: 'read' }), env)).status, 400);
});

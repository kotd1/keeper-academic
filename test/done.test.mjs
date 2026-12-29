// "Done" is derived from reading_status (migration 0004 retired `archived`).
// These run the real migrations and queries against an in-memory SQLite via
// node:sqlite, wrapped in a minimal D1-shaped adapter.
// Run: node --test test/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createArticleDb, DONE_STATUSES } from '../src/database.js';
import { migrate } from './migrate.mjs';

const MIGRATIONS = new URL('../migrations/', import.meta.url);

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
      const stmt = {
        bind: (...p) => { params = p; return stmt; },
        first: async () => sqlite.prepare(sql).get(...params) ?? null,
        all: async () => ({ results: sqlite.prepare(sql).all(...params) }),
        run: async () => {
          const r = sqlite.prepare(sql).run(...params);
          return { meta: { last_row_id: Number(r.lastInsertRowid), changes: r.changes } };
        }
      };
      return stmt;
    },
    batch: async (stmts) => Promise.all(stmts.map(s => s.run()))
  };
}

function insert(sqlite, url, { archived = 0, status = 'unread', favorite = 0 } = {}) {
  sqlite.prepare(
    `INSERT INTO articles (url, title, archived, favorite, reading_status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(url, url, archived, favorite, status, Date.now(), Date.now());
}

test('migration 0004 moves archived articles to Done without touching finished ones', { skip }, () => {
  const sqlite = new DatabaseSync(':memory:');
  migrate(sqlite, '0003_zotero_metadata.sql');
  insert(sqlite, 'a-unread', { archived: 1, status: 'unread' });
  insert(sqlite, 'a-reading', { archived: 1, status: 'reading' });
  insert(sqlite, 'a-reviewed', { archived: 1, status: 'reviewed' });
  insert(sqlite, 'live-unread', { archived: 0, status: 'unread' });
  insert(sqlite, 'live-reading', { archived: 0, status: 'reading' });

  sqlite.exec(readFileSync(new URL('0004_archive_to_done.sql', MIGRATIONS), 'utf8'));

  const status = Object.fromEntries(
    sqlite.prepare('SELECT url, reading_status FROM articles').all().map(r => [r.url, r.reading_status])
  );
  assert.deepEqual(status, {
    'a-unread': 'read',
    'a-reading': 'read',
    'a-reviewed': 'reviewed',
    'live-unread': 'unread',
    'live-reading': 'reading'
  });
});

test('list({done}) splits the library by reading status; counts() agree', { skip }, async () => {
  const sqlite = new DatabaseSync(':memory:');
  migrate(sqlite);
  insert(sqlite, 'unread');
  insert(sqlite, 'reading', { status: 'reading', favorite: 1 });
  insert(sqlite, 'read', { status: 'read', favorite: 1 });
  insert(sqlite, 'reviewed', { status: 'reviewed' });
  insert(sqlite, 'legacy-null', { status: null });
  // The old flag no longer decides anything.
  insert(sqlite, 'archived-but-unread', { archived: 1, status: 'unread' });

  const db = createArticleDb(d1(sqlite));
  const urls = (rows) => rows.map(r => r.url).sort();

  assert.deepEqual(urls(await db.list({ done: false })),
    ['archived-but-unread', 'legacy-null', 'reading', 'unread']);
  assert.deepEqual(urls(await db.list({ done: true })), ['read', 'reviewed']);
  assert.equal((await db.list({})).length, 6);

  const { unclassified, publishedPending, ...counts } = await db.counts();
  assert.deepEqual(counts, { myList: 4, done: 2, all: 6, favorites: 2, notes: 0 });
});

test('DONE_STATUSES matches the client copy in public/app.js', () => {
  const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const m = app.match(/const DONE_STATUSES = (\[[^\]]*\]);/);
  assert.ok(m, 'public/app.js declares DONE_STATUSES');
  assert.deepEqual(JSON.parse(m[1].replace(/'/g, '"')), DONE_STATUSES);
});

// One Library view with Unread | Read | All segments; internals keep
// "unread" / "done" (upstream merges). "Done" as finish/close stays on its
// buttons.
test('Library replaces My list and Read; segments are the views unread / done / all', () => {
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const mobile = readFileSync(new URL('../public/mobile.html', import.meta.url), 'utf8');
  assert.match(html, /class="nav-item active" data-view="library">\s*<span class="nav-label">Library<\/span>/);
  assert.match(html, /class="bottom-item active" data-view="library">.*<span>Library<\/span>/);
  assert.doesNotMatch(html, /data-view="done"|data-view="unread"|>My list<|<span>List<\/span>/);
  for (const [seg, label] of [['unread', 'Unread'], ['done', 'Read'], ['all', 'All']]) {
    assert.match(html, new RegExp(`data-segment="${seg}"[^>]*>${label} <span class="segment-count"`));
  }
  assert.match(app, /const LIBRARY_VIEWS = \['unread', 'done', 'all'\]/);
  assert.match(app, /done: 'Read'/);
  assert.doesNotMatch(html, /selectionDoneBtn/, 'select mode has no Done button: Clear, Esc, back and batch actions leave it');
  assert.match(html, /id="tidyCloseBtn" class="btn btn-secondary">Done</);
  assert.match(mobile, /id="doneBtn" type="button">Done</);
  assert.doesNotMatch(html, />Done<\/span>/);
});

// "All": GET /api/articles?done=all lists every status, newest first.
test('done=all lists every article, any status, newest first', { skip }, async () => {
  const sqlite = new DatabaseSync(':memory:');
  migrate(sqlite);
  insert(sqlite, 'old-read', { status: 'read' });
  insert(sqlite, 'mid-unread');
  insert(sqlite, 'new-reviewed', { status: 'reviewed' });
  sqlite.prepare("UPDATE articles SET created_at = CASE url WHEN 'old-read' THEN 1 WHEN 'mid-unread' THEN 2 ELSE 3 END").run();
  const app = (await import('../src/index.js')).default;
  const res = await app.fetch(new Request('https://keeper.example.com/api/articles?done=all', {
    headers: { Authorization: 'Bearer done-all-token', 'CF-Connecting-IP': '198.51.100.61' }
  }), { DB: d1(sqlite), KEEPER_TOKEN: 'done-all-token' });
  assert.equal(res.status, 200);
  assert.deepEqual((await res.json()).map(a => a.url), ['new-reviewed', 'mid-unread', 'old-read']);
});

// Swipe right and the batch action: Unread → read, Read → unread, All (and
// other views) → toggle, unread winning when the selection is mixed.
test('readTarget: what swiping right / the batch action does per segment', () => {
  const src = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const fn = src.match(/function readTarget\(articles\) \{[\s\S]*?\n\}/)[0];
  const run = (view, statuses) => new Function('isDone', 'currentView', `${fn}; return readTarget(arguments[2]);`)(
    (a) => DONE_STATUSES.includes(a.reading_status), view, statuses.map(s => ({ reading_status: s })));
  assert.equal(run('unread', ['unread']), 'read');
  assert.equal(run('done', ['read']), 'unread');
  assert.equal(run('all', ['unread']), 'read');
  assert.equal(run('all', ['read']), 'unread');
  assert.equal(run('all', ['read', 'reviewed']), 'unread');
  assert.equal(run('all', ['read', 'unread']), 'read');
  assert.equal(run('favorites', ['reviewed']), 'unread');
  assert.equal(run('all', []), 'read');
});

test('phone bottom bar: Library, Favourites, Save, Notes, Tags & more', () => {
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const bar = html.match(/<nav class="bottom-bar"[\s\S]*?<\/nav>/)[0];
  const items = [...bar.matchAll(/<button class="(bottom-item|bottom-save)[^"]*"[^>]*?(?:data-view="(\w+)"|id="(\w+)")/g)].map(m => m[2] || m[3]);
  assert.deepEqual(items, ['library', 'favorites', 'bottomSaveBtn', 'notes', 'bottomMoreBtn']);
  assert.match(html, /<symbol id="i-note"/);
});

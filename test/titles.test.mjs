// Titles for blocked sites: ID-slug detection, the client's titleHint, site
// suffix stripping, and title edits.
// Run: node --test test/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isIdLike, titleFromUrl, cleanTitleHint, isMissingTitle } from '../src/titles.js';
import { migrate } from './migrate.mjs';

let DatabaseSync = null;
try { ({ DatabaseSync } = await import('node:sqlite')); } catch { /* older Node */ }
const skip = DatabaseSync ? false : 'node:sqlite is not available in this Node version';

const app = (await import('../src/index.js')).default;
const TOKEN = 'titles-token';

const HAARETZ = 'https://www.haaretz.co.il/news/politics/2025-03-02/ty-article/.premium/0000019d-fe4d-df19-af9d-fff697c00000';
const THEMARKER = 'https://www.themarker.com/technation/2025-03-02/ty-article/.highlight/00000195-5f2a-d8b2-a5df-ffbf6b8e0000';

// --- ID-slug detection --------------------------------------------------------

test('UUID-like and hex segments are IDs', () => {
  for (const seg of [
    '0000019d-fe4d-df19-af9d-fff697c00000',
    '00000195-5f2a-d8b2-a5df-ffbf6b8e0000',
    '3f2504e0-4f89-11d3-9a0c-0305e82c3301',
    'a1b2c3d4e5f60718',
    '0000019D-FE4D-DF19-AF9D-FFF697C00000',
    // Groups that happen to be letters only are still part of a UUID.
    '00000198-aaaa-bbbb-cccc-ddddeeeeffff',
    'a1b2-c3d4-eeff-0011'
  ]) assert.equal(isIdLike(seg), true, seg);
});

test('pure numbers and letterless segments are IDs', () => {
  for (const seg of ['123456789', '2025-03-02', '12-34_56', 'ab-12', 'x9']) {
    assert.equal(isIdLike(seg), true, seg);
  }
});

test('ordinary slugs are not IDs, also with a trailing number', () => {
  for (const seg of [
    'robots-at-work',
    'the-big-ai-story',
    'care-homes-turn-to-chatbots.html',
    'ai-agents-2025',
    'the-big-ai-story-12345',
    'dead-beef-cafe-face',
    encodeURIComponent('בינה-מלאכותית-בבתי-חולים')
  ]) assert.equal(isIdLike(seg), false, seg);
});

test('a title made from an old ID slug counts as an ID', () => {
  assert.equal(isIdLike('0000019d Fe4d Df19 Af9d Fff697c00000'), true);
  assert.equal(isIdLike('00000198 Aaaa Bbbb Cccc Ddddeeeeffff'), true);
});

// --- titleFromUrl --------------------------------------------------------------

test('Haaretz and TheMarker URLs fall back to the site name, marked missing', () => {
  assert.deepEqual(titleFromUrl(HAARETZ), { title: 'haaretz.co.il', missing: true });
  assert.deepEqual(titleFromUrl(THEMARKER), { title: 'themarker.com', missing: true });
});

test('a numeric article ID falls back past section names', () => {
  assert.deepEqual(titleFromUrl('https://www.ynet.co.il/news/article/123456789'), { title: 'ynet.co.il', missing: true });
});

test('a normal slug still becomes the title', () => {
  assert.deepEqual(titleFromUrl('https://wall.example/2025/robots-at-work'), { title: 'Robots At Work', missing: false });
  assert.deepEqual(titleFromUrl('https://news.example/the-big-ai-story-12345'), { title: 'The Big Ai Story', missing: false });
});

test('an ID slug uses a word-like previous segment', () => {
  assert.deepEqual(
    titleFromUrl('https://news.example/care-homes-turn-to-chatbots/0000019d-fe4d-df19-af9d-fff697c00000'),
    { title: 'Care Homes Turn To Chatbots', missing: false }
  );
});

test('a slug with a UUID tail keeps only its words', () => {
  assert.deepEqual(
    titleFromUrl('https://news.example/robots-on-night-shifts-00000198-aaaa-bbbb-cccc-ddddeeeeffff'),
    { title: 'Robots On Night Shifts', missing: false }
  );
  assert.deepEqual(
    titleFromUrl('https://www.haaretz.co.il/health/2025-03-05/ty-article/00000198-aaaa-bbbb-cccc-ddddeeeeffff'),
    { title: 'haaretz.co.il', missing: true }
  );
});

test('a Hebrew slug is decoded and kept', () => {
  const url = `https://news.example/${encodeURIComponent('בינה-מלאכותית-בבתי-חולים')}`;
  assert.deepEqual(titleFromUrl(url), { title: 'בינה מלאכותית בבתי חולים', missing: false });
});

// --- cleanTitleHint --------------------------------------------------------------

test('site suffixes are stripped', () => {
  assert.equal(cleanTitleHint('בתי החולים מתחילים להשתמש בבינה מלאכותית - הארץ'), 'בתי החולים מתחילים להשתמש בבינה מלאכותית');
  assert.equal(cleanTitleHint('The chatbot boom in Israeli banks | TheMarker'), 'The chatbot boom in Israeli banks');
  assert.equal(cleanTitleHint('Robots at work — The Guardian'), 'Robots at work');
});

test('a share text "Headline https://…" loses its link', () => {
  assert.equal(cleanTitleHint(`Robots at work ${HAARETZ}`), 'Robots at work');
});

test('a hyphen inside the headline is kept', () => {
  assert.equal(cleanTitleHint('AI-assisted triage is spreading in hospitals'), 'AI-assisted triage is spreading in hospitals');
  // The part after the dash is too long to be a site name.
  assert.equal(cleanTitleHint('Hospitals - and the nurses who run them at night'), 'Hospitals - and the nurses who run them at night');
});

test('useless hints are dropped', () => {
  for (const hint of [HAARETZ, '', '   ', 'Just a moment...', '0000019d-fe4d-df19-af9d-fff697c00000', null, 42]) {
    assert.equal(cleanTitleHint(hint), '', String(hint));
  }
});

// --- isMissingTitle ----------------------------------------------------------------

test('isMissingTitle: empty, Untitled, the site name, an ID, a bot page', () => {
  assert.equal(isMissingTitle({ title: '' }), true);
  assert.equal(isMissingTitle({ title: 'Untitled' }), true);
  assert.equal(isMissingTitle({ title: 'haaretz.co.il', site_name: 'www.haaretz.co.il' }), true);
  assert.equal(isMissingTitle({ title: 'www.haaretz.co.il', url: HAARETZ }), true);
  assert.equal(isMissingTitle({ title: '0000019d Fe4d Df19 Af9d Fff697c00000' }), true);
  assert.equal(isMissingTitle({ title: 'Just a moment...' }), true);
  assert.equal(isMissingTitle({ title: 'Robots at work', site_name: 'wall.example' }), false);
  assert.equal(isMissingTitle({ title: 'בתי החולים מתחילים להשתמש בבינה מלאכותית' }), false);
});

// --- The save route ----------------------------------------------------------------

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
  return { env: { DB: d1(sqlite), KEEPER_TOKEN: TOKEN } };
}

async function withResponse(response, fn) {
  const real = globalThis.fetch;
  globalThis.fetch = async () => response();
  try { return await fn(); } finally { globalThis.fetch = real; }
}
const blocked = () => new Response('Forbidden', { status: 403 });
const page = () => new Response(`<!DOCTYPE html><html><head><title>The page's own headline</title></head><body><article>
  <h1>The page's own headline</h1>${'<p>Hospitals are trialling robots on night shifts, and nurses have views about it. </p>'.repeat(20)}
</article></body></html>`, { status: 200, headers: { 'Content-Type': 'text/html' } });

const req = (method, path, body) => new Request(`https://keeper.example.com${path}`, {
  method,
  headers: { Authorization: `Bearer ${TOKEN}`, 'CF-Connecting-IP': '198.51.100.51', 'Content-Type': 'application/json' },
  body: JSON.stringify(body)
});

test('blocked site: titleHint becomes the title, suffix stripped', { skip }, async () => {
  const { env } = setup();
  const res = await withResponse(blocked, () => app.fetch(req('POST', '/api/articles', {
    url: HAARETZ, titleHint: 'בתי החולים מתחילים להשתמש בבינה מלאכותית - הארץ'
  }), env));
  assert.equal(res.status, 201);
  assert.equal((await res.json()).title, 'בתי החולים מתחילים להשתמש בבינה מלאכותית');
});

test('blocked site without a hint: the site name, never the ID', { skip }, async () => {
  const { env } = setup();
  const res = await withResponse(blocked, () => app.fetch(req('POST', '/api/articles', { url: THEMARKER }), env));
  const body = await res.json();
  assert.equal(body.title, 'themarker.com');
  assert.equal(isMissingTitle(body), true);
  assert.equal(body.text_source, null);
});

test("extraction with a real title: the page's title beats the hint", { skip }, async () => {
  const { env } = setup();
  const res = await withResponse(page, () => app.fetch(req('POST', '/api/articles', {
    url: 'https://news.example/robots', titleHint: 'Something the share sheet said'
  }), env));
  assert.equal((await res.json()).title, "The page's own headline");
});

test('saving again with a hint fills in a missing title only', { skip }, async () => {
  const { env } = setup();
  const first = await withResponse(blocked, () => app.fetch(req('POST', '/api/articles', { url: HAARETZ }), env));
  const { id } = await first.json();
  const again = await withResponse(blocked, () => app.fetch(req('POST', '/api/articles', { url: HAARETZ, titleHint: 'Robots at work | Haaretz' }), env));
  assert.equal(again.status, 409);
  const got = await (await app.fetch(req('GET', `/api/articles/${id}`), env)).json();
  assert.equal(got.title, 'Robots at work');
  // A real title is never overwritten by a later hint.
  await withResponse(blocked, () => app.fetch(req('POST', '/api/articles', { url: HAARETZ, titleHint: 'Another headline' }), env));
  assert.equal((await (await app.fetch(req('GET', `/api/articles/${id}`), env)).json()).title, 'Robots at work');
});

test('PATCH title: trimmed, empty or too long refused', { skip }, async () => {
  const { env } = setup();
  const { id } = await (await withResponse(blocked, () => app.fetch(req('POST', '/api/articles', { url: HAARETZ }), env))).json();
  const ok = await app.fetch(req('PATCH', `/api/articles/${id}`, { title: '  רובוטים   בעבודה ' }), env);
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).title, 'רובוטים בעבודה');
  for (const title of ['', '   ', 'x'.repeat(301), 7]) {
    assert.equal((await app.fetch(req('PATCH', `/api/articles/${id}`, { title }), env)).status, 400, String(title).slice(0, 10));
  }
});

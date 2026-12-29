// Articles with no saved text (blocked sites, paywalls): the shared
// hasFullText() test, the Claude prompts' warning, the local set prompt, and
// saving pasted text (stored, counted, re-indexed for search).
// Run: node --test test/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { DOMParser } from 'linkedom';
import { hasFullText, hasTextToAnalyse, pastedTextToHtml, isPlaceholderExcerpt } from '../src/textstate.js';
import { createArticleDb, getArticleSet } from '../src/database.js';
import { migrate } from './migrate.mjs';

let DatabaseSync = null;
try { ({ DatabaseSync } = await import('node:sqlite')); } catch { /* older Node */ }
const skip = DatabaseSync ? false : 'node:sqlite is not available in this Node version';

// The browser scripts, loaded the way the page loads them: textstate.js first.
function loadScripts(files, extra = {}) {
  const context = { window: {}, DOMParser, console, ...extra };
  vm.createContext(context);
  for (const file of files) {
    vm.runInContext(readFileSync(new URL(`../public/${file}`, import.meta.url), 'utf8'), context);
  }
  return context.window;
}
const { KeeperText, KeeperClaude, Ollama } = loadScripts(
  ['textstate.js', 'claudeprompt.js', 'ollama.js'],
  { localStorage: { getItem: () => null, setItem() {} } }
);

// Exactly what fetcher.js buildFallback() stores for a blocked site.
const BLOCKED = {
  title: 'Big Tech Story',
  url: 'https://paywalled.example/big-tech-story',
  site_name: 'paywalled.example',
  content: '<p>Content could not be fetched (site blocked access). <a href="https://paywalled.example/big-tech-story" target="_blank" rel="noopener noreferrer">Open original article</a></p>',
  excerpt: 'Saved from paywalled.example - content unavailable (blocked by site)',
  created_at: Date.UTC(2026, 11, 1)
};
const LONG_TEXT = 'Platform workers organise across borders. '.repeat(40);
const WITH_TEXT = { ...BLOCKED, title: 'Readable story', content: `<p>${LONG_TEXT}</p><p>${LONG_TEXT}</p><p>${LONG_TEXT}</p>`, excerpt: 'Platform workers organise.' };

// --- hasFullText() ---

test('hasFullText: no content, empty markup and the fetch-failed stand-in are "no text"', () => {
  assert.equal(hasFullText({}), false);
  assert.equal(hasFullText({ content: null }), false);
  assert.equal(hasFullText({ content: '' }), false);
  assert.equal(hasFullText({ content: '<div><p> </p><p>&nbsp;</p></div>' }), false);
  assert.equal(hasFullText(BLOCKED), false);
  assert.equal(hasFullText(null), false);
});

test('hasFullText: short paywall and bot-check pages are "no text", long articles mentioning them are not', () => {
  assert.equal(hasFullText({ content: '<p>Subscribe to continue reading.</p>' }), false);
  assert.equal(hasFullText({ content: '<p>Please enable JavaScript to view this page.</p>' }), false);
  assert.equal(hasFullText({ content: '<p>Verify you are human by completing the action below.</p>' }), false);
  const essay = `<p>${LONG_TEXT}</p><p>Readers were told to subscribe to continue reading.</p>`;
  assert.equal(hasFullText({ content: essay }), true);
  assert.equal(hasFullText(WITH_TEXT), true);
  assert.equal(hasFullText({ content: 'Plain text with no markup at all.' }), true);
});

test('hasTextToAnalyse: an abstract counts (papers), the stand-in excerpt never does', () => {
  assert.equal(hasTextToAnalyse({ abstract: 'We interviewed 40 moderators.' }), true);
  assert.equal(hasTextToAnalyse({ ...BLOCKED, abstract: '  ' }), false);
  assert.equal(hasTextToAnalyse(BLOCKED), false);
  assert.equal(isPlaceholderExcerpt(BLOCKED.excerpt), true);
  assert.equal(isPlaceholderExcerpt('Platform workers organise.'), false);
});

test('browser and server use the same helper', () => {
  for (const a of [BLOCKED, WITH_TEXT, {}, { abstract: 'x' }]) {
    assert.equal(KeeperText.hasFullText(a), hasFullText(a));
    assert.equal(KeeperText.hasTextToAnalyse(a), hasTextToAnalyse(a));
  }
});

// --- pasted text → HTML ---

test('pasted text: blank lines make paragraphs, lone lines too when there are none, all escaped', () => {
  assert.equal(pastedTextToHtml('First para\nstill first\n\nSecond <b>para</b> & co'),
    '<p>First para<br>still first</p>\n<p>Second &lt;b&gt;para&lt;/b&gt; &amp; co</p>');
  assert.equal(pastedTextToHtml('Line one\r\nLine two'), '<p>Line one</p>\n<p>Line two</p>');
  assert.equal(pastedTextToHtml('<script>alert(1)</script>'), '<p>&lt;script&gt;alert(1)&lt;/script&gt;</p>');
  assert.equal(pastedTextToHtml('   '), '');
});

// --- Claude prompts ---

const INSTRUCTIONS = 'You are a sharp, curious social scientist.';

test('Claude prompt with no text: the warning comes first, before the instructions, and no stand-in text', () => {
  const prompt = KeeperClaude.articlePrompt(BLOCKED, INSTRUCTIONS);
  assert.ok(prompt.startsWith('NOTE: The text of this article is not included — only its title,'));
  assert.ok(prompt.indexOf('Do not guess its contents.') < prompt.indexOf(INSTRUCTIONS));
  assert.match(prompt, /Title: Big Tech Story/);
  assert.match(prompt, /URL: https:\/\/paywalled\.example\/big-tech-story/);
  assert.doesNotMatch(prompt, /content unavailable/i);
  assert.doesNotMatch(prompt, /could not be fetched/i);
  assert.doesNotMatch(prompt, /^Excerpt/m);
});

test('Claude prompt with text: no warning, the text is included', () => {
  const prompt = KeeperClaude.articlePrompt(WITH_TEXT, INSTRUCTIONS);
  assert.ok(prompt.startsWith(INSTRUCTIONS));
  assert.doesNotMatch(prompt, /NOTE: The text of this article is not included/);
  assert.match(prompt, /Full text:\n\nPlatform workers organise across borders\./);
});

test('Claude set prompt: the header names every article with no text', () => {
  const prompt = KeeperClaude.setPrompt([WITH_TEXT, BLOCKED, { ...BLOCKED, title: 'Another wall' }], { label: 'platforms' });
  const head = prompt.split('\n---\n')[0];
  assert.match(head, /NO TEXT for these 2 articles/);
  assert.match(head, /- \[2\] Big Tech Story/);
  assert.match(head, /- \[3\] Another wall/);
  assert.doesNotMatch(head, /\[1\] Readable story/);
  assert.doesNotMatch(prompt, /content unavailable/i);
  assert.match(prompt, /## \[2\] Big Tech Story[\s\S]*Text: not included — no text was saved/);
});

test('Claude set prompt: no warning when every article has text', () => {
  const prompt = KeeperClaude.setPrompt([WITH_TEXT, { ...WITH_TEXT, title: 'Second' }]);
  assert.doesNotMatch(prompt, /NO TEXT/);
});

test('local set analysis prompt: lists articles with no text and drops the stand-in excerpt', async () => {
  let sent = null;
  const fetch = async (url, opts) => {
    if (String(url).endsWith('/api/tags')) return new Response(JSON.stringify({ models: [{ name: 'gemma4:e4b' }] }));
    sent = JSON.parse(opts.body).prompt;
    const answer = JSON.stringify({ overview: 'o', themes: [], tensions: [], puzzles: [], field_sites: [], questions: [] });
    return new Response(JSON.stringify({ response: answer, done: true }) + '\n');
  };
  const { Ollama: O } = loadScripts(['textstate.js', 'ollama.js'], {
    fetch, Response, TextDecoder, TextEncoder, AbortController,
    localStorage: { getItem: () => null, setItem() {} }
  });
  const rows = [
    { ...WITH_TEXT, has_text: true, insight_summary: 'Workers organise.' },
    { ...BLOCKED, has_text: false }
  ];
  await O.generateSetAnalysis(rows, 'platforms');
  assert.ok(sent, 'the model was called');
  assert.match(sent, /No full text was saved for \[2\]/);
  assert.match(sent, /Do not guess what those articles say/);
  assert.doesNotMatch(sent, /content unavailable/i);
});

// --- Saving pasted text ---

// Records every statement in order (FTS ones included) over a real node:sqlite
// database, which has no FTS5.
function recordingDb(sqlite, log) {
  return {
    prepare(sql) {
      const norm = sql.replace(/\s+/g, ' ').trim();
      let params = [];
      const isFts = /articles_fts/.test(sql);
      const stmt = {
        bind: (...p) => { params = p; return stmt; },
        first: async () => { log.push(norm); return isFts ? null : sqlite.prepare(sql).get(...params) ?? null; },
        all: async () => { log.push(norm); return { results: isFts ? [] : sqlite.prepare(sql).all(...params) }; },
        run: async () => {
          log.push(norm);
          if (isFts) return { meta: {} };
          const r = sqlite.prepare(sql).run(...params);
          return { meta: { last_row_id: Number(r.lastInsertRowid), changes: r.changes } };
        }
      };
      return stmt;
    }
  };
}

function blockedArticle(articleDb) {
  return articleDb.create({
    url: BLOCKED.url, title: BLOCKED.title, content: BLOCKED.content, excerpt: BLOCKED.excerpt,
    siteName: BLOCKED.site_name, wordCount: 0, readingTime: 0
  });
}

test('a blocked article is saved with no text_source; a fetched one as extracted', { skip }, async () => {
  const sqlite = new DatabaseSync(':memory:');
  migrate(sqlite);
  const articleDb = createArticleDb(recordingDb(sqlite, []));
  const blocked = await blockedArticle(articleDb);
  const fetched = await articleDb.create({ url: 'https://ok.example/a', title: 'OK', content: WITH_TEXT.content, wordCount: 280 });
  assert.equal((await articleDb.findById(blocked)).text_source, null);
  assert.equal((await articleDb.findById(fetched)).text_source, 'extracted');
});

test('migration 0009 marks existing real content as extracted, not the stand-in', { skip }, () => {
  const sqlite = new DatabaseSync(':memory:');
  migrate(sqlite, '0008_zotero_export.sql');
  const ins = sqlite.prepare('INSERT INTO articles (url, title, content, created_at, updated_at) VALUES (?, ?, ?, 0, 0)');
  ins.run('https://a.example/1', 'blocked', BLOCKED.content);
  ins.run('https://a.example/2', 'fetched', WITH_TEXT.content);
  ins.run('https://a.example/3', 'empty', null);
  const sql = readFileSync(new URL('../migrations/0009_text_source.sql', import.meta.url), 'utf8');
  sqlite.exec(sql);
  const rows = sqlite.prepare('SELECT title, text_source FROM articles ORDER BY id').all();
  assert.deepEqual(rows.map(r => [r.title, r.text_source]), [['blocked', null], ['fetched', 'extracted'], ['empty', null]]);
});

test('pasted text is stored as paragraphs, counted, marked pasted, and re-indexed (remove → write → insert)', { skip }, async () => {
  const sqlite = new DatabaseSync(':memory:');
  migrate(sqlite);
  const log = [];
  const articleDb = createArticleDb(recordingDb(sqlite, log));
  const id = await blockedArticle(articleDb);
  log.length = 0;

  const pasted = `${LONG_TEXT}\n\nSecond paragraph with <tags> & ampersands.`;
  const { wordCount, readingTime } = await articleDb.savePastedText(id, pasted, BLOCKED.excerpt);

  const del = log.findIndex(s => s.startsWith('DELETE FROM articles_fts'));
  const write = log.findIndex(s => s.startsWith('UPDATE articles SET content'));
  const insert = log.findIndex(s => s.startsWith('INSERT INTO articles_fts'));
  assert.ok(del >= 0 && write > del && insert > write, `FTS order was ${JSON.stringify(log)}`);

  const row = await articleDb.findById(id);
  assert.equal(row.text_source, 'pasted');
  assert.equal(row.word_count, wordCount);
  assert.equal(wordCount, 5 * 40 + 6);
  assert.equal(row.reading_time, readingTime);
  assert.equal(readingTime, 2);
  assert.match(row.content, /^<p>Platform workers/);
  assert.match(row.content, /<p>Second paragraph with &lt;tags&gt; &amp; ampersands\.<\/p>$/);
  assert.ok(hasFullText(row));
  // The stand-in excerpt is replaced by the opening of the text.
  assert.match(row.excerpt, /^Platform workers organise across borders\./);
  assert.ok(row.excerpt.length <= 300);
});

test('pasting keeps a real excerpt', { skip }, async () => {
  const sqlite = new DatabaseSync(':memory:');
  migrate(sqlite);
  const articleDb = createArticleDb(recordingDb(sqlite, []));
  const id = await articleDb.create({ url: 'https://a.example/x', title: 'X', excerpt: 'A real description.' });
  await articleDb.savePastedText(id, 'Some pasted words.', 'A real description.');
  assert.equal((await articleDb.findById(id)).excerpt, 'A real description.');
});

test('set rows carry has_text, and content only with full', { skip }, async () => {
  const sqlite = new DatabaseSync(':memory:');
  migrate(sqlite);
  const db = recordingDb(sqlite, []);
  const articleDb = createArticleDb(db);
  const a = await blockedArticle(articleDb);
  const b = await articleDb.create({ url: 'https://ok.example/b', title: 'B', content: WITH_TEXT.content });
  const light = await getArticleSet(db, { ids: [a, b] });
  assert.deepEqual(light.map(r => [r.id, r.has_text]), [[a, false], [b, true]]);
  assert.ok(light.every(r => !('content' in r) && !('abstract' in r)));
  const full = await getArticleSet(db, { ids: [a, b], full: true });
  assert.ok(full.every(r => 'content' in r));
});

// --- The route ---

const app = (await import('../src/index.js')).default;
const TOKEN = 'notext-test-token';
const put = (path, body) => new Request(`https://keeper.example.com${path}`, {
  method: 'PUT',
  headers: { Authorization: `Bearer ${TOKEN}`, 'CF-Connecting-IP': '198.51.100.31', 'Content-Type': 'application/json' },
  body: JSON.stringify(body)
});

test('PUT /api/articles/:id/text saves the text and returns the article; bad input is refused', { skip }, async () => {
  const sqlite = new DatabaseSync(':memory:');
  migrate(sqlite);
  const db = recordingDb(sqlite, []);
  const env = { DB: db, KEEPER_TOKEN: TOKEN };
  const id = await blockedArticle(createArticleDb(db));

  const res = await app.fetch(put(`/api/articles/${id}/text`, { text: 'Hello world.\n\nSecond.' }), env);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.text_source, 'pasted');
  assert.equal(body.word_count, 3);
  assert.equal(body.content, '<p>Hello world.</p>\n<p>Second.</p>');

  assert.equal((await app.fetch(put(`/api/articles/${id}/text`, { text: '   ' }), env)).status, 400);
  assert.equal((await app.fetch(put(`/api/articles/${id}/text`, { text: 42 }), env)).status, 400);
  assert.equal((await app.fetch(put('/api/articles/99999/text', { text: 'x' }), env)).status, 404);
});

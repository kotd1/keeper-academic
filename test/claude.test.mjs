// "Ask Claude" export (public/claudeprompt.js) and the Claude's angle field.
// Run: node --test test/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { DOMParser } from 'linkedom';
import { createArticleDb, CLAUDE_ANGLE_MAX_LENGTH } from '../src/database.js';
import { migrate } from './migrate.mjs';

let DatabaseSync = null;
try { ({ DatabaseSync } = await import('node:sqlite')); } catch { /* older Node */ }
const skip = DatabaseSync ? false : 'node:sqlite is not available in this Node version';

function load(file, extra = {}) {
  const context = { window: {}, DOMParser, console, ...extra };
  vm.createContext(context);
  vm.runInContext(readFileSync(new URL(`../public/${file}`, import.meta.url), 'utf8'), context);
  return context.window;
}

const { KeeperClaude } = load('claudeprompt.js');
const { Ollama } = load('ollama.js', { localStorage: { getItem: () => null, setItem() {} } });

const ARTICLE = {
  title: 'Robots in the ward',
  site_name: 'Example News',
  url: 'https://news.example/robots',
  created_at: Date.UTC(2026, 10, 3),
  note: 'I think this is about labour, not tech.',
  claude_angle: 'SHOULD NOT APPEAR',
  content: '<p>First paragraph.</p><p>Second paragraph.</p>'
};

test('article prompt: prose instructions, profile, metadata, take, full text — not Claude\'s angle', () => {
  const instructions = Ollama.researchAnglePrompt('I study care work.', 'prose');
  const p = KeeperClaude.articlePrompt(ARTICLE, instructions);
  assert.match(p, /^You are a sharp, curious social scientist/);
  assert.match(p, /readable prose, not JSON/);
  assert.doesNotMatch(p, /Respond with ONLY valid JSON/);
  assert.match(p, /for orientation only:\nI study care work\./);
  assert.match(p, /Title: Robots in the ward\nSource: Example News\nURL: https:\/\/news\.example\/robots\nSaved: 2026-11-03/);
  assert.match(p, /My take \(the reader's own note, not part of the text\):\nI think this is about labour, not tech\./);
  assert.match(p, /Full text:\n\nFirst paragraph\.\n\nSecond paragraph\./);
  assert.doesNotMatch(p, /SHOULD NOT APPEAR/);
  assert.ok(p.indexOf('for orientation only') < p.indexOf('Title:'), 'instructions and profile come first');
});

test('long text is cut at a boundary and the prompt says so', () => {
  const para = 'A sentence that goes on for a while. '.repeat(40);
  const content = Array.from({ length: 60 }, () => `<p>${para}</p>`).join('');
  const p = KeeperClaude.articlePrompt({ ...ARTICLE, content }, 'Instructions.');
  assert.match(p, /\[The text is long: only the first [\d,]+ of [\d,]+ characters are included below\.\]/);
  assert.match(p, /\[…text truncated here\]$/);
  assert.ok(p.length < KeeperClaude.ARTICLE_TEXT_MAX + 2000);
});

test('without full text the prompt uses the excerpt and says it is one', () => {
  const p = KeeperClaude.articlePrompt({ ...ARTICLE, content: null, excerpt: 'Just the teaser.' }, 'Instructions.');
  assert.match(p, /Excerpt \(no full text saved\):\n\nJust the teaser\./);
});

test('set prompt: numbered items with source, date, summary or excerpt, and takes', () => {
  const p = KeeperClaude.setPrompt([
    { title: 'One', site_name: 'A', created_at: Date.UTC(2026, 0, 1), insight_summary: 'Summary one.', note: 'Take one.' },
    { title: 'Two', site_name: 'B', created_at: Date.UTC(2026, 0, 2), excerpt: 'Excerpt two.' }
  ], { label: 'tag “care”', orientation: Ollama.profileOrientation('I study care work.') });
  assert.match(p, /\(tag “care”\)/);
  assert.match(p, /for orientation only:\nI study care work\./);
  assert.match(p, /\[1\] One\nA · 2026-01-01\nSummary: Summary one\.\nMy take: Take one\./);
  assert.match(p, /\[2\] Two\nB · 2026-01-02\nExcerpt: Excerpt two\./);
  assert.match(p, /full texts are not included/);
  assert.match(p, /not JSON/);
});

test('deliver(): share sheet on touch devices, clipboard otherwise', async () => {
  const shared = [], copied = [];
  const mk = (coarse, share) => load('claudeprompt.js', {
    navigator: { share, clipboard: { writeText: async (t) => copied.push(t) } },
    matchMedia: () => ({ matches: coarse })
  }).KeeperClaude;
  assert.equal(await mk(true, async (d) => shared.push(d.text)).deliver('hello'), 'shared');
  assert.deepEqual(shared, ['hello']);
  assert.equal(await mk(false, async () => { throw new Error('no'); }).deliver('desk'), 'copied');
  assert.equal(await mk(true, async () => { throw new Error('too big'); }).deliver('big'), 'copied');
  const abort = Object.assign(new Error('x'), { name: 'AbortError' });
  assert.equal(await mk(true, async () => { throw abort; }).deliver('nope'), 'cancelled');
  assert.deepEqual(copied, ['desk', 'big']);
});

test('the export makes no network requests', () => {
  const src = readFileSync(new URL('../public/claudeprompt.js', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /fetch\(|XMLHttpRequest|anthropic\.com|sendBeacon/);
});

// --- Claude's angle storage ---

function mockDb(log) {
  return {
    prepare(sql) {
      const norm = sql.replace(/\s+/g, ' ').trim();
      const stmt = {
        bind: () => stmt,
        run: async () => { log.push(norm); return { meta: {} }; },
        first: async () => { log.push(norm); return { title: 't' }; },
        all: async () => ({ results: [] })
      };
      return stmt;
    }
  };
}

test('updateClaudeAngle() keeps the FTS order and indexes claude_angle', async () => {
  const log = [];
  await createArticleDb(mockDb(log)).updateClaudeAngle(1, 'An angle.');
  const del = log.findIndex(s => s.startsWith('DELETE FROM articles_fts'));
  const write = log.findIndex(s => s.startsWith('UPDATE articles SET claude_angle'));
  const ins = log.findIndex(s => s.startsWith('INSERT INTO articles_fts'));
  assert.ok(del !== -1 && del < write && write < ins);
  assert.match(log[ins], /note, claude_angle\)/);
});

test('migration 0007 adds claude_angle to the FTS5 table and rebuilds it', () => {
  const sql = readFileSync(new URL('../migrations/0007_claude_angle.sql', import.meta.url), 'utf8');
  assert.match(sql, /USING fts5\([^)]*\bnote, claude_angle\b/);
  assert.match(sql, /VALUES\('rebuild'\)/);
});

test('Claude\'s angle is stored apart from the note and capped', { skip }, async () => {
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
  const id = await articles.create({ url: 'https://a.example/1', title: 't', note: 'mine' });
  await articles.updateClaudeAngle(id, '  From Claude.  ');
  let a = await articles.findById(id);
  assert.equal(a.claude_angle, 'From Claude.');
  assert.ok(a.claude_angle_updated_at > 0);
  assert.equal(a.note, 'mine', 'the note is untouched');
  await articles.updateClaudeAngle(id, 'x'.repeat(CLAUDE_ANGLE_MAX_LENGTH + 10));
  a = await articles.findById(id);
  assert.equal(a.claude_angle.length, CLAUDE_ANGLE_MAX_LENGTH);
  await articles.updateClaudeAngle(id, '   ');
  a = await articles.findById(id);
  assert.equal(a.claude_angle, null);
  assert.equal(a.claude_angle_updated_at, null);
});

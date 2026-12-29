// "Ask Claude" export (public/claudeprompt.js) and the Claude's angle field.
// Run: node --test test/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { DOMParser } from 'linkedom';
import { createArticleDb, CLAUDE_ANGLE_MAX_LENGTH } from '../src/database.js';
import { migrate } from './migrate.mjs';

const plain = (v) => JSON.parse(JSON.stringify(v));

let DatabaseSync = null;
try { ({ DatabaseSync } = await import('node:sqlite')); } catch { /* older Node */ }
const skip = DatabaseSync ? false : 'node:sqlite is not available in this Node version';

function load(file, extra = {}) {
  const context = { window: {}, DOMParser, console, ...extra };
  vm.createContext(context);
  // claudeprompt.js relies on KeeperText (textstate.js), loaded first as on the page.
  for (const f of ['textstate.js', file]) {
    vm.runInContext(readFileSync(new URL(`../public/${f}`, import.meta.url), 'utf8'), context);
  }
  return context.window;
}

const { KeeperClaude } = load('claudeprompt.js');
const { Ollama } = load('ollama.js', { localStorage: { getItem: () => null, setItem() {} } });

// Enough prose to count as full text (KeeperText.isPartialText).
const PROSE = ' Nurses describe the night shift with the robot as quieter but lonelier than before.'.repeat(4);
const ARTICLE = {
  title: 'Robots in the ward',
  site_name: 'Example News',
  url: 'https://news.example/robots',
  created_at: Date.UTC(2026, 10, 3),
  published_at: Date.UTC(2026, 10, 1),
  note: 'I think this is about labour, not tech.',
  claude_angle: 'SHOULD NOT APPEAR',
  content: `<p>First paragraph.${PROSE}</p><p>Second paragraph.${PROSE}</p><p>Third paragraph.${PROSE}</p>`
};

test('article prompt: prose instructions, profile, metadata, take, full text — not Claude\'s angle', () => {
  const instructions = Ollama.researchAnglePrompt('I study care work.', 'prose');
  const p = KeeperClaude.articlePrompt(ARTICLE, instructions);
  assert.match(p, /^You are a sharp, curious social scientist/);
  assert.match(p, /readable prose, not JSON/);
  assert.doesNotMatch(p, /Respond with ONLY valid JSON/);
  assert.match(p, /for orientation only:\nI study care work\./);
  assert.match(p, /Title: Robots in the ward\nSource: Example News\nURL: https:\/\/news\.example\/robots\nPublished: 2026-11-01\nSaved: 2026-11-03/);
  assert.match(p, /My take \(the reader's own note, not part of the text\):\nI think this is about labour, not tech\./);
  assert.match(p, /Full text:\n\nFirst paragraph\. Nurses[^\n]*\n\nSecond paragraph\./);
  assert.doesNotMatch(p, /PARTIAL|Only part/);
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

test('without full text the prompt warns first and leaves the excerpt out', () => {
  const p = KeeperClaude.articlePrompt({ ...ARTICLE, content: null, excerpt: 'Just the teaser.' }, 'Instructions.');
  assert.ok(p.startsWith(KeeperClaude.NO_TEXT_NOTE + '\n\nInstructions.'));
  assert.doesNotMatch(p, /Just the teaser/);
  assert.match(p, /Text: not included \(no text was saved for this article\)\.$/);
});

test('set prompt contains each URL, summary, take and the article text', () => {
  const p = KeeperClaude.setPrompt([
    { title: 'One', site_name: 'A', url: 'https://a.example/one', created_at: Date.UTC(2026, 0, 1),
      insight_summary: 'Summary one.', note: 'Take one.', content: `<p>Body of one.${PROSE}</p><p>More of one.${PROSE}</p><p>End of one.${PROSE}</p>` },
    { title: 'Two', site_name: 'B', url: 'https://b.example/two', created_at: Date.UTC(2026, 0, 2),
      excerpt: 'Teaser two.', content: '<p>Content could not be fetched (site blocked access). <a href="https://b.example/two">Open original article</a></p>' },
    { title: 'Three', url: 'keeper://vibe/x', abstract: 'Abstract three.' }
  ], { label: 'tag “care”', orientation: Ollama.profileOrientation('I study care work.') });
  assert.match(p, /\(tag “care”\)/);
  assert.match(p, /for orientation only:\nI study care work\./);
  assert.doesNotMatch(p, /full texts are not included/);
  assert.match(p, /All texts are complete\./);
  assert.match(p, /## \[1\] One\nA · published: unknown · saved 2026-01-01\nURL: https:\/\/a\.example\/one\n\nSummary: Summary one\.\n\nMy take: Take one\.\n\nFull text:\n\nBody of one\. Nurses[^\n]*\n\nMore of one\./);
  assert.match(p, /## \[2\] Two\nB · published: unknown · saved 2026-01-02\nURL: https:\/\/b\.example\/two\n\nText: not included — no text was saved \(only the URL\)\./, 'the fetch-failed placeholder is not text');
  assert.match(p, /NO TEXT for this article — only title, source and URL[\s\S]*- \[2\] Two/);
  assert.match(p, /## \[3\] Three\npublished: unknown\n\nAbstract \(no full text saved\):\n\nAbstract three\./);
  assert.doesNotMatch(p, /keeper:\/\//);
  assert.match(p, /not JSON/);
});

test('set texts share the budget evenly; shortened ones are named and marked', () => {
  const para = (w) => `<p>${(w + ' sentence here. ').repeat(50)}</p>`;
  const long = Array.from({ length: 40 }, () => para('long')).join('');   // ~34k chars
  const p = KeeperClaude.setPrompt([
    { title: 'Short', url: 'https://s.example', content: '<p>Tiny text.</p>' },
    { title: 'Long A', url: 'https://l.example/a', content: long },
    { title: 'Long B', url: 'https://l.example/b', content: long }
  ], { budget: 20000 });
  assert.match(p, /these texts were shortened .*: \[2\], \[3\]\./);
  assert.match(p, /Tiny text\./);
  assert.match(p, /## \[2\] Long A[\s\S]*Full text \(shortened: first [\d,]+ of [\d,]+ characters\):/);
  assert.equal((p.match(/\[…text shortened here\]/g) || []).length, 2);
  assert.ok(p.length < 20000 + 4000, 'stays near the budget');
  assert.deepEqual(plain(KeeperClaude.shareBudget([10, 1000, 1000], 1010)), [10, 500, 500], 'unused share goes to the others');
});

test('download file names keep any script and the date', () => {
  assert.match(KeeperClaude.fileName('tag “מעקב” AI', Date.UTC(2026, 11, 21)), /^keeper-tag-מעקב-AI-2026-12-21\.md$/);
  assert.equal(KeeperClaude.fileName('', Date.UTC(2026, 0, 1)), 'keeper-set-2026-01-01.md');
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
  assert.equal(await mk(true, async (d) => shared.push(d.text)).deliver('set', { share: false }), 'copied', 'sets skip the share sheet');
  assert.deepEqual(copied, ['desk', 'big', 'set']);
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

// --- Partial text ---------------------------------------------------------------

test('partial text: the article prompt warns first and labels the text', () => {
  const p = KeeperClaude.articlePrompt({ ...ARTICLE, content: '<p>Only the opening paragraph made it past the paywall.</p>' }, 'Instructions.');
  assert.ok(p.startsWith(KeeperClaude.PARTIAL_TEXT_NOTE + '\n\nInstructions.'));
  assert.match(p, /Partial text \(only part of the article was saved\):\n\nOnly the opening paragraph/);
});

test('partial text in a set is named in the header; dates show per article', () => {
  const p = KeeperClaude.setPrompt([
    { title: 'Full', url: 'https://a.example/1', published_at: Date.UTC(2025, 4, 6), created_at: Date.UTC(2026, 0, 1), content: ARTICLE.content },
    { title: 'Teaser', url: 'https://a.example/2', created_at: Date.UTC(2026, 0, 2), content: '<p>A teaser of twelve words or so, then the paywall.</p>' }
  ]);
  assert.match(p, /PARTIAL TEXT: only part of this article was saved, so do not treat it as complete: \[2\]\./);
  assert.match(p, /## \[1\] Full\npublished 2025-05-06 · saved 2026-01-01/);
  assert.match(p, /## \[2\] Teaser\npublished: unknown · saved 2026-01-02/);
  assert.match(p, /in order of publication where the date is known/);
});

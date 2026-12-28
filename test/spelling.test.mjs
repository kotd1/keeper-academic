// The interface, the AI prompts and the docs use American spelling. Code
// names (hasTextToAnalyse, .analyse-tag-btn, zx.cancelled…) are left alone,
// so a word joined to code — camelCase, a dot or $ before it, a hyphen after —
// is not checked.
// Run: node --test test/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

const BRITISH = [
  'favourites?', 'summaris(e|ed|es|ing)', 'analys(e|ed|ing)', 'colours?', 'coloured',
  'organis(e|ed|ing|ations?)', 'recognis(e|ed)', 'behaviours?', 'artefacts?', 'normalis(e|ed)',
  'neighbours?', 'neighbouring', 'misspelt', 'licences?', 'labelled', 'centre', 'capitalisation',
  'authoris(e|ed)', 'customis(e|ing)', 'cancelled', 'cancelling'
];
const guard = (words) => new RegExp(`(?<![\\w$.])(${words.join('|')})(?![\\w$-])`, 'gi');
const root = new URL('../', import.meta.url);
const read = (p) => readFileSync(new URL(p, root), 'utf8');

function offenders(files, words) {
  const re = guard(words);
  const out = [];
  for (const f of files) {
    read(f).split('\n').forEach((line, i) => {
      for (const m of line.matchAll(re)) out.push(`${f}:${i + 1} ${m[0]}`);
    });
  }
  return out;
}

const pages = readdirSync(new URL('public/', root)).filter(f => f.endsWith('.html')).map(f => `public/${f}`);
const extensionFiles = ['chrome', 'firefox'].flatMap(b =>
  readdirSync(new URL(`extensions/${b}/`, root)).filter(f => /\.(html|js|md)$/.test(f)).map(f => `extensions/${b}/${f}`));
const docs = ['README.md', 'EXTENSIONS.md', 'SETUP.md', 'SECURITY.md', 'CLAUDE.md'];
const scripts = readdirSync(new URL('public/', root)).filter(f => f.endsWith('.js')).map(f => `public/${f}`)
  .concat(readdirSync(new URL('src/', root)).filter(f => f.endsWith('.js')).map(f => `src/${f}`));

test('pages, extensions and docs use American spelling', () => {
  assert.deepEqual(offenders([...pages, ...extensionFiles, ...docs], BRITISH), []);
});

test('UI strings and AI prompts in scripts use American spelling', () => {
  // "cancelled" is also a variable and a return value ('cancelled' from
  // KeeperClaude.deliver), so scripts are checked without it.
  assert.deepEqual(offenders(scripts, BRITISH.filter(w => !w.startsWith('cancell'))), []);
});

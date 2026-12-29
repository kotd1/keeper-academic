// Partial extractions (KeeperText.isPartialText): a teaser, a lead above a
// paywall, or a page of headings and links counts as no text for the model
// features, while a genuinely short pasted text is still full text when it
// is long enough.
// Run: node --test test/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isPartialText, textState, hasTextToAnalyse, hasFullText } from '../src/textstate.js';

const words = (n) => Array.from({ length: n }, (_, i) => `word${i % 50}`).join(' ');
const paras = (count, n) => Array.from({ length: count }, () => `<p>${words(n)}</p>`).join('');

test('a real article is full text', () => {
  const a = { content: paras(6, 40) };
  assert.equal(textState(a), 'full');
  assert.equal(hasTextToAnalyse(a), true);
});

test('under ~150 words is partial', () => {
  const a = { content: `<p>${words(120)}</p>` };
  assert.equal(hasFullText(a), true, 'there is text…');
  assert.equal(isPartialText(a), true, '…but only part of it');
  assert.equal(hasTextToAnalyse(a), false, 'treated like no text');
});

test('fewer than three paragraphs of prose is partial, unless long', () => {
  assert.equal(textState({ content: paras(2, 100) }), 'partial');
  assert.equal(textState({ content: `<p>${words(500)}</p>` }), 'full', 'one long pasted paragraph is the whole text');
});

test('mostly headings and links is partial', () => {
  const links = Array.from({ length: 30 }, (_, i) => `<li><a href="/s${i}">${words(8)}</a></li>`).join('');
  const heads = Array.from({ length: 10 }, () => `<h2>${words(6)}</h2>`).join('');
  assert.equal(textState({ content: `${paras(3, 25)}<ul>${links}</ul>${heads}` }), 'partial');
});

test('no text stays "none"; an abstract still counts for papers', () => {
  assert.equal(textState({ content: '' }), 'none');
  assert.equal(textState({ content: '<p>Content could not be fetched (site blocked access).</p>' }), 'none');
  assert.equal(hasTextToAnalyse({ content: `<p>${words(60)}</p>`, abstract: 'We interviewed 40 moderators.' }), true);
});

test('Hebrew prose counts like any other', () => {
  const he = 'עובדי פלטפורמות מתארגנים מעבר לגבולות ומספרים על משמרות לילה ארוכות '.repeat(4);
  assert.equal(textState({ content: Array.from({ length: 4 }, () => `<p>${he}</p>`).join('') }), 'full');
});

// App icons are versioned by file name (icon-v2.svg, icon-192-v2.png…) so
// browsers and installed PWAs fetch new ones. Every reference must point at a
// file that exists, and the manifest id must never change.
// Run: node --test test/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';

const pub = new URL('../public/', import.meta.url);
const read = (f) => readFileSync(new URL(f, pub), 'utf8');

test('every icon reference points at an existing file', () => {
  const manifest = JSON.parse(read('manifest.json'));
  const refs = [
    ...manifest.icons.map(i => i.src),
    ...manifest.shortcuts.flatMap(s => (s.icons || []).map(i => i.src))
  ];
  for (const page of ['index.html', 'mobile.html', 'bookmarklet.html']) {
    const html = read(page);
    const links = [...html.matchAll(/<link rel="(?:icon|apple-touch-icon)" href="([^"]+)"/g)].map(m => m[1]);
    assert.ok(links.some(h => /icon-v\d+\.svg$/.test(h)), `${page} has the versioned favicon`);
    assert.ok(links.some(h => /icon-192-v\d+\.png$/.test(h)), `${page} has the versioned apple-touch-icon`);
    refs.push(...links);
  }
  for (const src of refs) {
    assert.match(src, /-v\d+\.(svg|png)$/, `${src} carries a version suffix`);
    assert.ok(existsSync(new URL(src.replace(/^\//, ''), pub)), `${src} exists`);
  }
});

test('the manifest keeps its id; old unversioned icons are gone', () => {
  const manifest = JSON.parse(read('manifest.json'));
  assert.equal(manifest.id, '/', 'changing the id makes installed apps a different app');
  for (const old of ['icon.svg', 'icon-192.png', 'icon-512.png', 'icon-maskable-512.png']) {
    assert.ok(!existsSync(new URL(old, pub)), `${old} was removed`);
  }
});

// Back navigation inside Keeper: public/layers.js against a fake history
// that behaves like the browser's (traversals are async and end in popstate).
// Run: node --test test/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const context = vm.createContext({ console, setTimeout });
vm.runInContext(readFileSync(new URL('../public/layers.js', import.meta.url), 'utf8'), context);
const { KeeperLayers } = context;

// Deterministic async: scheduled flushes and history traversals wait in a
// queue; tick() runs everything, step() runs one item.
const queue = [];
const tick = async () => { while (queue.length) queue.shift()(); };
const step = () => { if (queue.length) queue.shift()(); };
const schedule = (fn) => queue.push(fn);

function fakeHistory() {
  queue.length = 0;
  const h = {
    entries: [{ state: null }],
    index: 0,
    onpop: null,
    get state() { return h.entries[h.index].state; },
    get length() { return h.entries.length; },
    pushState(state) { h.entries.splice(h.index + 1); h.entries.push({ state }); h.index++; },
    replaceState(state) { h.entries[h.index] = { state }; },
    go(n) {
      queue.push(() => {
        const to = Math.max(0, Math.min(h.entries.length - 1, h.index + n));
        if (to === h.index) return;
        h.index = to;
        h.onpop && h.onpop(h.state);
      });
    },
    back() { h.go(-1); }
  };
  return h;
}

// Layers in bottom-to-top order, like app.js registers them. 'view' is
// "away from My list", always at the bottom.
function setup(keys = ['view', 'select', 'sidebar', 'reader', 'modal', 'zotero']) {
  const history = fakeHistory();
  const open = Object.fromEntries(keys.map(k => [k, false]));
  const refuse = new Set();
  const layers = keys.map(key => ({
    key,
    bottom: key === 'view',
    isOpen: () => open[key],
    close: () => { if (!refuse.has(key)) open[key] = false; }
  }));
  const stack = KeeperLayers.create({ history, layers, schedule });
  history.onpop = (state) => stack.onPopState(state);
  const show = (k) => { open[k] = true; stack.sync(); };
  const hide = (k) => { open[k] = false; stack.sync(); };
  const back = async () => { history.back(); await tick(); };
  return { history, open, refuse, stack, show, hide, back };
}

test('opening the reader pushes one entry; Back closes it and stays in the app', async () => {
  const t = setup();
  t.show('reader');
  assert.equal(t.history.index, 1);
  await t.back();
  assert.equal(t.open.reader, false);
  assert.equal(t.history.index, 0);
  assert.deepEqual([...t.stack.stack()], []);
});

test('Back closes the topmost layer first, one at a time', async () => {
  const t = setup();
  t.show('select'); t.show('reader'); t.show('modal');
  assert.equal(t.history.index, 3);
  await t.back();
  assert.deepEqual([t.open.modal, t.open.reader, t.open.select], [false, true, true]);
  await t.back();
  assert.deepEqual([t.open.reader, t.open.select], [false, true]);
  await t.back();
  assert.equal(t.open.select, false);
  assert.equal(t.history.index, 0);
});

test('closing a layer by its own button gives its entry back', async () => {
  const t = setup();
  t.show('reader'); t.show('modal');
  t.hide('modal');            // the modal's ✕
  await tick();
  assert.equal(t.history.index, 1);
  t.hide('reader');           // the reader's back arrow
  await tick();
  assert.equal(t.history.index, 0);
  assert.equal(t.history.state, null);
});

test('closing two layers at once goes back by two in one step', async () => {
  const t = setup();
  t.show('select'); t.show('modal');
  t.open.select = false; t.open.modal = false; t.stack.sync();
  await tick();
  assert.equal(t.history.index, 0);
});

test('closing a lower layer while a higher one stays open (Analyse from select mode)', async () => {
  const t = setup();
  t.show('select');
  t.show('modal');            // the Analyse window opens…
  t.hide('select');           // …and select mode ends
  await tick();
  assert.deepEqual([...t.stack.stack()], ['modal']);
  assert.equal(t.history.index, 1);
  await t.back();
  assert.equal(t.open.modal, false);
  assert.equal(t.history.index, 0);
});

test('close then open at once reuses the entry (a set article opens in the reader)', async () => {
  const t = setup();
  t.show('modal');
  t.open.modal = false; t.open.reader = true; t.stack.sync();
  await tick();
  assert.equal(t.history.index, 1);
  await t.back();
  assert.equal(t.open.reader, false);
  assert.equal(t.history.index, 0);
});

test('a layer opened while a traversal is in flight is pushed after it lands', async () => {
  const t = setup();
  t.show('modal');
  t.hide('modal');
  step(); // the flush ran: history.go() is in flight, popstate not yet
  t.show('reader');
  await tick();
  assert.equal(t.history.index, 1);
  assert.equal(t.history.state.keeperLayer, 1);
  await t.back();
  assert.equal(t.open.reader, false);
  assert.equal(t.history.index, 0);
});

test('a layer that refuses to close keeps its entry', async () => {
  const t = setup();
  t.show('zotero');
  t.refuse.add('zotero');     // "Stop sending?" → Cancel
  await t.back();
  assert.equal(t.open.zotero, true);
  assert.equal(t.history.index, 1);
  t.refuse.delete('zotero');
  await t.back();
  assert.equal(t.open.zotero, false);
  assert.equal(t.history.index, 0);
});

test('Back at the root is not intercepted', async () => {
  const t = setup();
  t.show('reader');
  await t.back();
  assert.equal(t.history.index, 0);
  t.history.back();           // would leave the app: nothing of ours runs
  await tick();
  assert.equal(t.history.index, 0);
  assert.deepEqual([...t.stack.stack()], []);
});

test('Forward into an entry whose layer is gone steps back again', async () => {
  const t = setup();
  t.show('reader');
  await t.back();
  t.history.go(1);
  await tick();
  await tick();
  assert.equal(t.history.index, 0);
  assert.equal(t.open.reader, false);
});

test('after a reload with layer entries, init returns to the root entry', async () => {
  const history = fakeHistory();
  history.entries = [{ state: null }, { state: { keeperLayer: 1 } }, { state: { keeperLayer: 2 } }];
  history.index = 2;
  const stack = KeeperLayers.create({ history, schedule, layers: [{ key: 'reader', isOpen: () => false, close() {} }] });
  history.onpop = (s) => stack.onPopState(s);
  stack.init();
  await tick();
  assert.equal(history.index, 0);
});

test('an old select-mode entry is cleared on load', () => {
  const history = fakeHistory();
  history.entries = [{ state: null }, { state: { keeperSelect: true } }];
  history.index = 1;
  const stack = KeeperLayers.create({ history, layers: [] });
  stack.init();
  assert.equal(history.state, null);
});

test('home → Read pushes one entry; Back returns home, then Back leaves', async () => {
  const t = setup();
  t.show('view');
  assert.equal(t.history.index, 1);
  t.stack.sync(); t.stack.sync(); // Read → Favourites → a tag: still the same entry
  assert.equal(t.history.index, 1);
  await t.back();
  assert.equal(t.open.view, false);
  assert.equal(t.history.index, 0);
});

test('layers stack on the view: Back closes the reader first, then the view', async () => {
  const t = setup();
  t.show('view'); t.show('reader'); t.show('modal');
  await t.back();
  assert.deepEqual([t.open.modal, t.open.reader, t.open.view], [false, true, true]);
  await t.back();
  assert.deepEqual([t.open.reader, t.open.view], [false, true]);
  await t.back();
  assert.equal(t.open.view, false);
  assert.equal(t.history.index, 0);
});

test('a view opened during select mode still sits under it', async () => {
  const t = setup();
  t.show('select');
  t.show('view');            // the selection survives a view change
  assert.deepEqual([...t.stack.stack()], ['view', 'select']);
  await t.back();
  assert.deepEqual([t.open.select, t.open.view], [false, true]);
  await t.back();
  assert.equal(t.open.view, false);
});

test('choosing a view in the drawer reuses the drawer\'s entry', async () => {
  const t = setup();
  t.show('sidebar');
  t.open.sidebar = false; t.open.view = true; t.stack.sync();
  await tick();
  assert.equal(t.history.index, 1);
  await t.back();
  assert.equal(t.open.view, false);
  assert.equal(t.history.index, 0);
});

test('tapping My list closes the view and gives its entry back', async () => {
  const t = setup();
  t.show('view');
  t.hide('view');
  await tick();
  assert.equal(t.history.index, 0);
});

test('the app registers every layer and drops its old select-mode history code', () => {
  const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  assert.match(html, /<script src="layers\.js"><\/script>[\s\S]*<script src="app\.js">/);
  assert.match(app, /KeeperLayers\.create\(/);
  assert.doesNotMatch(app, /keeperSelect: true/);
  for (const id of [...html.matchAll(/<div id="(\w+)" class="modal/g)].map(m => m[1])) {
    assert.ok(app.includes('.modal') || app.includes(id), id);
  }
});

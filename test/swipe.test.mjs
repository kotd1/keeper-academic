// Touch gestures on cards (public/swipe.js): the decision helpers, and the
// gesture handling driven with synthetic pointer events on a linkedom page.
// Run: node --test test/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { parseHTML } from 'linkedom';

function loadSwipe(extra = {}) {
  const context = { window: { innerWidth: 400, ...extra }, setTimeout, clearTimeout, Date, Math, Promise, console };
  vm.createContext(context);
  vm.runInContext(readFileSync(new URL('../public/swipe.js', import.meta.url), 'utf8'), context);
  return context.window.KeeperSwipe;
}
const S = loadSwipe();
const both = { right: true, left: true };

// --- Pure helpers ---

test('direction locks only after ~10 px, to the dominant axis', () => {
  assert.equal(S.lockDirection(5, 5), null);
  assert.equal(S.lockDirection(9, 0), null);
  assert.equal(S.lockDirection(12, 3), 'h');
  assert.equal(S.lockDirection(-12, 3), 'h');
  assert.equal(S.lockDirection(4, 15), 'v');
  assert.equal(S.lockDirection(10, 10), 'v', 'a tie scrolls');
});

test('touches that start within 24 px of either screen edge never swipe', () => {
  assert.equal(S.startsAtEdge(10, 400), true);
  assert.equal(S.startsAtEdge(390, 400), true);
  assert.equal(S.startsAtEdge(24, 400), false);
  assert.equal(S.startsAtEdge(200, 400), false);
});

test('commit past 35% of the width, or on a fast flick; otherwise spring back', () => {
  assert.equal(S.commitDirection(140, 400, 0, both), 'right');
  assert.equal(S.commitDirection(-140, 400, 0, both), 'left');
  assert.equal(S.commitDirection(130, 400, 0.1, both), null);
  assert.equal(S.commitDirection(60, 400, 1.2, both), 'right', 'flick');
  assert.equal(S.commitDirection(-60, 400, -1.2, both), 'left', 'flick');
  assert.equal(S.commitDirection(20, 400, 2, both), null, 'a flick must travel a little');
  assert.equal(S.commitDirection(60, 400, -1.2, both), null, 'flicking back cancels');
  assert.equal(S.commitDirection(0, 400, 0, both), null);
});

test('a direction that is not allowed gives a little and never commits', () => {
  const leftOnly = { right: false, left: true };
  assert.equal(S.dragOffset(-150, leftOnly), -150);
  assert.ok(S.dragOffset(300, leftOnly) <= 24);
  assert.ok(S.dragOffset(300, leftOnly) > 0);
  assert.equal(S.commitDirection(300, 400, 2, leftOnly), null);
});

test('flick speed comes from the last 100 ms only', () => {
  assert.equal(S.velocityOf([{ x: 0, t: 0 }]), 0);
  const v = S.velocityOf([{ x: 0, t: 0 }, { x: 10, t: 400 }, { x: 20, t: 450 }, { x: 120, t: 500 }]);
  assert.equal(v, (120 - 10) / (500 - 400));
});

// --- Gesture handling on a page ---

function page({ reduced = false } = {}) {
  const { document, window } = parseHTML(`<!DOCTYPE html><html><body><div id="list">
    <div class="article-card" data-id="1" dir="rtl"><h3>כותרת</h3><button class="fav">★</button></div>
    <div class="article-card" data-id="2"><h3>Two</h3></div>
  </div></body></html>`);
  const KS = loadSwipe({ matchMedia: () => ({ matches: reduced }) });
  const list = document.getElementById('list');
  for (const card of list.querySelectorAll('.article-card')) {
    card.getBoundingClientRect = () => ({ width: 300 });
  }
  const calls = [];
  const state = { selectMode: false, allowed: both };
  KS.attach(list, {
    canSwipe: () => (state.selectMode ? null : state.allowed),
    canLongPress: () => !state.selectMode,
    onSwipe: (dir, card) => calls.push(['swipe', dir, card.dataset.id]),
    onLongPress: (card) => calls.push(['long', card.dataset.id])
  });
  let clicks = 0;
  list.addEventListener('click', () => { clicks++; });
  const card = (id) => list.querySelector(`[data-id="${id}"]`);
  let t = 1000;
  const fire = (target, type, x, y, extra = {}) => {
    const e = new window.Event(type, { bubbles: true, cancelable: true });
    Object.assign(e, { pointerType: 'touch', isPrimary: true, pointerId: 7, clientX: x, clientY: y, timeStamp: (t += 16) }, extra);
    target.dispatchEvent(e);
    return e;
  };
  // A drag from (x0, y) by the given steps of dx (and optional dy).
  const drag = (target, x0, y, steps, { dy = 0, end = 'pointerup' } = {}) => {
    fire(target, 'pointerdown', x0, y);
    let x = x0, yy = y;
    for (const d of steps) { x += d; yy += dy; fire(target, 'pointermove', x, yy); }
    fire(target, end, x, yy);
  };
  const click = (target) => target.dispatchEvent(new window.Event('click', { bubbles: true, cancelable: true }));
  return { document, list, card, fire, drag, click, calls, state, clicks: () => clicks };
}
const wait = (ms) => new Promise(r => setTimeout(r, ms));

test('swipe right past the threshold commits "right", and the click after it is swallowed', async () => {
  const p = page();
  p.drag(p.card(2), 100, 50, [6, 6, 30, 30, 40]); // 112 px of 300 = 37%
  assert.ok(p.card(2).classList.contains('swiping'));
  assert.ok(p.list.querySelector('.swipe-bg.swipe-read'), 'the blue "Read" layer is revealed');
  await wait(220);
  assert.deepEqual(p.calls, [['swipe', 'right', '2']]);
  p.click(p.card(2));
  assert.equal(p.clicks(), 0, 'a swipe never also opens the article');
});

test('swipe left reveals the red layer and commits "left"', async () => {
  const p = page();
  p.drag(p.card(2), 300, 50, [-6, -6, -40, -40, -40]);
  assert.ok(p.list.querySelector('.swipe-bg.swipe-delete'));
  await wait(220);
  assert.deepEqual(p.calls, [['swipe', 'left', '2']]);
});

test('a short drag springs back with no action', async () => {
  const p = page();
  p.drag(p.card(2), 100, 50, [6, 6, 20]);
  await wait(260);
  assert.deepEqual(p.calls, []);
  assert.equal(p.card(2).style.transform, '');
  assert.equal(p.list.querySelector('.swipe-bg'), null, 'the layer is removed');
});

test('mostly vertical movement is a scroll: no swipe, no layer', async () => {
  const p = page();
  p.drag(p.card(2), 100, 50, [3, 3, 3, 3], { dy: 20 });
  await wait(220);
  assert.deepEqual(p.calls, []);
  assert.equal(p.card(2).classList.contains('swiping'), false);
});

test('no swipe from the screen edge, in select mode, or with a mouse', async () => {
  const p = page();
  p.drag(p.card(2), 12, 50, [40, 40, 40, 40]);
  p.state.selectMode = true;
  p.drag(p.card(2), 100, 50, [40, 40, 40, 40]);
  p.state.selectMode = false;
  p.fire(p.card(2), 'pointerdown', 100, 50, { pointerType: 'mouse' });
  p.fire(p.card(2), 'pointermove', 250, 50, { pointerType: 'mouse' });
  p.fire(p.card(2), 'pointerup', 250, 50, { pointerType: 'mouse' });
  await wait(220);
  assert.deepEqual(p.calls, []);
});

test('a direction the card does not allow (e.g. read in Done) does nothing', async () => {
  const p = page();
  p.state.allowed = { right: false, left: true };
  p.drag(p.card(2), 100, 50, [40, 40, 40, 40]);
  await wait(260);
  assert.deepEqual(p.calls, []);
});

test('directions stay physical in RTL cards', async () => {
  const p = page();
  p.drag(p.card(1), 100, 50, [40, 40, 40]);
  await wait(220);
  assert.deepEqual(p.calls, [['swipe', 'right', '1']]);
  const bg = p.list.querySelector('.swipe-bg');
  assert.ok(!bg || bg.getAttribute('dir') === 'ltr');
});

test('long-press (still finger) fires once and swallows the click; moving cancels it', async () => {
  const p = page();
  p.fire(p.card(1), 'pointerdown', 100, 50);
  await wait(560);
  p.fire(p.card(1), 'pointerup', 100, 50);
  p.click(p.card(1));
  assert.deepEqual(p.calls, [['long', '1']]);
  assert.equal(p.clicks(), 0);
  // The very next tap gets through (it toggles selection in the app).
  p.fire(p.card(2), 'pointerdown', 100, 120);
  p.fire(p.card(2), 'pointerup', 100, 120);
  p.click(p.card(2));
  assert.equal(p.clicks(), 1);

  const q = page();
  q.fire(q.card(2), 'pointerdown', 100, 50);
  q.fire(q.card(2), 'pointermove', 100, 70);
  await wait(560);
  assert.deepEqual(q.calls, []);
});

test('no long-press in select mode; taps still click', async () => {
  const p = page();
  p.state.selectMode = true;
  p.fire(p.card(2), 'pointerdown', 100, 50);
  await wait(560);
  p.fire(p.card(2), 'pointerup', 100, 50);
  p.click(p.card(2));
  assert.deepEqual(p.calls, []);
  assert.equal(p.clicks(), 1);
});

test('context menu is suppressed on cards only', () => {
  const p = page();
  const e = new p.document.defaultView.Event('contextmenu', { bubbles: true, cancelable: true });
  p.card(2).dispatchEvent(e);
  assert.equal(e.defaultPrevented, true);
  const outside = new p.document.defaultView.Event('contextmenu', { bubbles: true, cancelable: true });
  p.list.dispatchEvent(outside);
  assert.equal(outside.defaultPrevented, false);
});

test('reduced motion: the committed card fades instead of sliding away', async () => {
  const p = page({ reduced: true });
  p.drag(p.card(2), 100, 50, [40, 40, 40]);
  assert.equal(p.card(2).style.opacity, '0');
  assert.doesNotMatch(p.card(2).style.transition, /transform/);
  await wait(220);
  assert.deepEqual(p.calls, [['swipe', 'right', '2']]);
});

// KeeperSwipe: touch gestures on article cards — swipe right / left and
// long-press. Pointer Events, touch only: a mouse or pen is ignored, so the
// desktop behaves exactly as before. app.js decides what each gesture does.
//
// Rules (see also CLAUDE.md):
// - Direction locks after LOCK_PX of movement: mostly vertical → the browser
//   scrolls and no swipe happens; mostly horizontal → swipe, no scroll (cards
//   have touch-action: pan-y, so the browser never claims sideways moves).
// - A touch that starts within EDGE_PX of either screen edge never swipes
//   (Android's back gesture lives there).
// - Commit past COMMIT_RATIO of the card width, or on a quick flick;
//   otherwise the card springs back.
// - Long-press (LONG_MS without moving more than LONG_SLOP) is reported once;
//   any movement first cancels it.
// - Directions are physical (screen left/right), also in RTL cards.
// - After a swipe or a long-press the click that follows is swallowed, so a
//   gesture never also opens the article.
//
// Plain script that sets a global (like tagtools.js); the decision helpers are
// pure, so Node tests can check them.

(function (root) {
  const LOCK_PX = 10;
  const EDGE_PX = 24;
  const COMMIT_RATIO = 0.35;
  const FLICK_SPEED = 0.6;   // px per ms (600 px/s)
  const FLICK_MIN_PX = 40;   // a flick still has to travel a little
  const LONG_MS = 500;
  const LONG_SLOP = 10;
  const RESIST_MAX = 24;     // how far a card gives in a direction it can't go
  const VELOCITY_WINDOW = 100; // ms of samples used for the flick speed
  // The click that ends a gesture is swallowed; it arrives right after the
  // finger lifts. Cleared by the next pointerdown, and capped in time.
  const SWALLOW_MAX_MS = 1000;

  // 'h', 'v', or null while still inside the slop circle.
  function lockDirection(dx, dy, slop = LOCK_PX) {
    if (Math.hypot(dx, dy) < slop) return null;
    return Math.abs(dx) > Math.abs(dy) ? 'h' : 'v';
  }

  function startsAtEdge(x, viewportWidth, edge = EDGE_PX) {
    return x < edge || x > viewportWidth - edge;
  }

  // Where the card is drawn for a finger offset dx. allowed: { right, left }.
  // A direction that isn't allowed gives a little, then stops.
  function dragOffset(dx, allowed) {
    const ok = dx > 0 ? allowed.right : allowed.left;
    if (ok) return dx;
    return Math.sign(dx) * Math.min(RESIST_MAX, Math.abs(dx) * 0.2);
  }

  // 'right', 'left' or null (spring back). velocity in px/ms, signed.
  function commitDirection(dx, width, velocity, allowed) {
    const dir = dx > 0 ? 'right' : dx < 0 ? 'left' : null;
    if (!dir || !allowed[dir]) return null;
    if (width > 0 && Math.abs(dx) >= width * COMMIT_RATIO) return dir;
    const flick = Math.abs(velocity) >= FLICK_SPEED && Math.abs(dx) >= FLICK_MIN_PX && Math.sign(velocity) === Math.sign(dx);
    return flick ? dir : null;
  }

  // Speed over the last VELOCITY_WINDOW ms of [{ x, t }] samples.
  function velocityOf(samples) {
    if (samples.length < 2) return 0;
    const last = samples[samples.length - 1];
    let first = samples[0];
    for (const s of samples) {
      if (last.t - s.t <= VELOCITY_WINDOW) { first = s; break; }
    }
    const dt = last.t - first.t;
    return dt > 0 ? (last.x - first.x) / dt : 0;
  }

  function reducedMotion() {
    return !!(root.matchMedia && root.matchMedia('(prefers-reduced-motion: reduce)').matches);
  }

  const later = (ms, fn) => setTimeout(fn, ms);

  function widthOf(el) {
    const r = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
    return (r && r.width) || el.offsetWidth || 0;
  }

  // The coloured layer revealed behind a card. A sibling in the list (the
  // list is position: relative), laid exactly under the card; always dir=ltr
  // so "right" means the screen's right in Hebrew cards too.
  // rightLabel: what a right swipe does here ("Read", or "Unread" for an
  // article already read).
  function makeBackground(card, rightLabel = 'Read') {
    const doc = card.ownerDocument;
    const bg = doc.createElement('div');
    bg.className = 'swipe-bg';
    bg.setAttribute('aria-hidden', 'true');
    bg.dir = 'ltr';
    bg.innerHTML =
      `<span class="swipe-label swipe-label-read"><svg class="icon"><use href="#${rightLabel === 'Read' ? 'i-done' : 'i-undo'}"/></svg>${rightLabel === 'Unread' ? 'Unread' : 'Read'}</span>` +
      '<span class="swipe-label swipe-label-delete">Delete<svg class="icon"><use href="#i-trash"/></svg></span>';
    bg.style.top = `${card.offsetTop}px`;
    bg.style.left = `${card.offsetLeft}px`;
    bg.style.width = `${card.offsetWidth}px`;
    bg.style.height = `${card.offsetHeight}px`;
    card.parentNode.insertBefore(bg, card);
    return bg;
  }

  function clearCard(card) {
    card.classList.remove('swiping');
    card.style.transform = '';
    card.style.transition = '';
    card.style.opacity = '';
    if (card._swipeBg) { card._swipeBg.remove(); card._swipeBg = null; }
  }

  // Put a dragged card back where it was.
  function reset(card, { animate = true } = {}) {
    if (!animate || reducedMotion()) { clearCard(card); return; }
    card.style.transition = 'transform 200ms cubic-bezier(.2,.8,.3,1)';
    card.style.transform = 'translateX(0)';
    later(220, () => clearCard(card));
  }

  // Remove a card from the list: it slides off and the gap closes, or with
  // reduced motion it just fades. Resolves when it is gone.
  function collapse(card) {
    return new Promise(resolve => {
      const done = () => { if (card._swipeBg) card._swipeBg.remove(); card.remove(); resolve(); };
      if (reducedMotion()) {
        card.style.transition = 'opacity 150ms';
        card.style.opacity = '0';
        later(160, done);
        return;
      }
      const h = card.offsetHeight;
      card.style.overflow = 'hidden';
      card.style.height = `${h}px`;
      void card.offsetHeight;
      card.style.transition = 'height 200ms ease, padding 200ms ease, margin 200ms ease, opacity 200ms';
      card.style.height = '0px';
      card.style.paddingTop = '0px';
      card.style.paddingBottom = '0px';
      card.style.marginTop = '0px';
      card.style.marginBottom = '0px';
      card.style.opacity = '0';
      if (card._swipeBg) {
        card._swipeBg.style.transition = 'opacity 200ms';
        card._swipeBg.style.opacity = '0';
      }
      later(220, done);
    });
  }

  // opts:
  //   canSwipe(card)     → { right, left, rightLabel? } or null (no swipe at all, e.g. select mode)
  //   canLongPress(card) → boolean
  //   onSwipe(direction, card) — called after the card has left the screen
  //     ('right' | 'left'); the card is still in the DOM: call collapse() or reset()
  //   onLongPress(card)
  function attach(list, opts) {
    let s = null;
    let swallowUntil = 0;

    const stopLongPress = () => {
      if (s && s.longTimer) { clearTimeout(s.longTimer); s.longTimer = null; }
    };

    const abandon = () => { stopLongPress(); s = null; };

    list.addEventListener('pointerdown', (e) => {
      swallowUntil = 0; // a new touch: its own click must get through
      if (e.pointerType !== 'touch' || e.isPrimary === false) return;
      const card = e.target.closest && e.target.closest('.article-card');
      if (!card || !list.contains(card) || card.classList.contains('swiping')) return;
      abandon();
      const allowed = opts.canSwipe(card);
      const vw = root.innerWidth || (card.ownerDocument.documentElement || {}).clientWidth || 0;
      s = {
        card,
        id: e.pointerId,
        x0: e.clientX,
        y0: e.clientY,
        swipe: allowed && (allowed.right || allowed.left) && !startsAtEdge(e.clientX, vw) ? allowed : null,
        lock: null,
        dx: 0,
        samples: [{ x: e.clientX, t: e.timeStamp || Date.now() }],
        longTimer: null
      };
      if (opts.canLongPress(card)) {
        const state = s;
        state.longTimer = setTimeout(() => {
          if (s !== state || state.lock) return;
          s = null;
          swallowUntil = Date.now() + SWALLOW_MAX_MS;
          opts.onLongPress(card);
        }, LONG_MS);
      }
    });

    list.addEventListener('pointermove', (e) => {
      if (!s || e.pointerId !== s.id) return;
      const dx = e.clientX - s.x0;
      const dy = e.clientY - s.y0;
      if (Math.hypot(dx, dy) > LONG_SLOP) stopLongPress();
      if (!s.lock) {
        s.lock = lockDirection(dx, dy);
        if (!s.lock) return;
        if (s.lock === 'v' || !s.swipe) { abandon(); return; } // let the page scroll
        const card = s.card;
        if (card.setPointerCapture) { try { card.setPointerCapture(e.pointerId); } catch { /* already gone */ } }
        card._swipeBg = makeBackground(card, s.swipe.rightLabel);
        card.classList.add('swiping');
      }
      if (e.cancelable) e.preventDefault();
      s.dx = dragOffset(dx, s.swipe);
      s.samples.push({ x: e.clientX, t: e.timeStamp || Date.now() });
      if (s.samples.length > 12) s.samples.shift();
      s.card.style.transform = `translateX(${s.dx}px)`;
      const bg = s.card._swipeBg;
      if (bg) {
        bg.classList.toggle('swipe-read', s.dx > 0);
        bg.classList.toggle('swipe-delete', s.dx < 0);
      }
    });

    const finish = (e, cancelled) => {
      if (!s || e.pointerId !== s.id) return;
      const state = s;
      abandon();
      if (state.lock !== 'h') return;
      swallowUntil = Date.now() + SWALLOW_MAX_MS;
      const card = state.card;
      const width = widthOf(card);
      const dir = cancelled ? null : commitDirection(state.dx, width, velocityOf(state.samples), state.swipe);
      if (!dir) { reset(card); return; }
      if (reducedMotion()) {
        card.style.transition = 'opacity 150ms';
        card.style.opacity = '0';
      } else {
        card.style.transition = 'transform 180ms ease-out';
        card.style.transform = `translateX(${dir === 'right' ? width + 40 : -(width + 40)}px)`;
      }
      later(190, () => opts.onSwipe(dir, card));
    };

    list.addEventListener('pointerup', (e) => finish(e, false));
    list.addEventListener('pointercancel', (e) => finish(e, true));

    // A gesture never also opens the article (or toggles a selection).
    list.addEventListener('click', (e) => {
      if (Date.now() < swallowUntil) {
        swallowUntil = 0;
        e.stopImmediatePropagation();
        e.stopPropagation();
        e.preventDefault();
      }
    }, true);

    // Long-press must not open the browser's context menu on a card.
    list.addEventListener('contextmenu', (e) => {
      if (e.target.closest && e.target.closest('.article-card')) e.preventDefault();
    });
  }

  root.KeeperSwipe = {
    attach, reset, collapse,
    lockDirection, startsAtEdge, dragOffset, commitDirection, velocityOf,
    LOCK_PX, EDGE_PX, COMMIT_RATIO, LONG_MS
  };
})(typeof window !== 'undefined' ? window : globalThis);

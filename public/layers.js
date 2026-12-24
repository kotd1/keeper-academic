// KeeperLayers: the Android back gesture (and the browser's Back) closes
// Keeper's topmost layer instead of leaving the app.
//
// Every layer that opens (select mode, the phone drawer, the reader, a
// modal) gets one history entry, pushed with pushState — no URL change, so
// the links you share stay as they are. popstate closes layers from the top
// until the stack matches the entry's depth. A layer closed any other way
// (its ✕, Esc, a batch action finishing) gives its entry back with
// history.go(-n), so the stack and the history never drift apart.
//
// The module never looks at the DOM itself: the app passes each layer's
// isOpen() and close(), and calls sync() whenever something might have opened
// or closed (app.js does it from a MutationObserver on the layers' classes).
// That way the many places that show or hide a modal need no changes.
//
// Plain script that sets a global; tests drive it with a fake history.

(function (root) {
  'use strict';

  function create({ history, layers, schedule = (fn) => setTimeout(fn, 0) }) {
    const stack = [];          // keys of open layers, oldest first
    let backBy = 0;            // entries to give back at the next flush
    let flushQueued = false;
    let traversals = 0;        // our own history.go() calls not yet answered by popstate
    let pushesWaiting = 0;     // layers opened while a traversal was in flight
    let closingFromHistory = null;

    const byKey = new Map(layers.map(l => [l.key, l]));
    const isOpen = (layer) => { try { return !!layer.isOpen(); } catch { return false; } };

    function push() {
      history.pushState({ keeperLayer: stack.length }, '');
    }

    function opened(key) {
      // A `bottom` layer (the view away from My list) always sits under the
      // others, so Back closes the reader or a modal before leaving the view.
      // Entries carry only a depth, so inserting below is safe.
      if (byKey.get(key).bottom) stack.unshift(key); else stack.push(key);
      if (backBy > 0) {
        // A layer just closed and its entry has not been given back yet:
        // reuse it ("close the Analyse window, open the reader").
        backBy--;
        history.replaceState({ keeperLayer: stack.length + backBy }, '');
        return;
      }
      if (traversals > 0) { pushesWaiting++; return; }
      push();
    }

    function closed(key) {
      stack.splice(stack.indexOf(key), 1);
      if (key === closingFromHistory) return; // its entry is already gone
      if (pushesWaiting > 0) { pushesWaiting--; return; } // never pushed
      backBy++;
      if (!flushQueued) { flushQueued = true; schedule(flush); }
    }

    function flush() {
      flushQueued = false;
      if (backBy <= 0) return;
      const n = backBy;
      backBy = 0;
      traversals++;
      history.go(-n);
    }

    // Compare every layer with the stack; push or give back entries.
    // Closes first, so "close the drawer, show Read" reuses the drawer's
    // entry. Declared order is bottom to top, so layers that open together
    // stack in that order.
    function sync() {
      for (const layer of layers) {
        if (!isOpen(layer) && stack.includes(layer.key)) closed(layer.key);
      }
      for (const layer of layers) {
        if (isOpen(layer) && !stack.includes(layer.key)) opened(layer.key);
      }
    }

    function onPopState(state) {
      let depth = (state && Number.isInteger(state.keeperLayer)) ? state.keeperLayer : 0;
      if (traversals > 0) {
        // The answer to our own history.go(): nothing to close.
        traversals--;
        if (traversals === 0) while (pushesWaiting > 0) { pushesWaiting--; push(); }
        return;
      }
      if (depth > stack.length) {
        // Forward into entries whose layers are gone: step back again.
        traversals++;
        history.go(stack.length - depth);
        return;
      }
      // Back: close from the top until the stack is as deep as this entry.
      while (stack.length > depth) {
        const key = stack[stack.length - 1];
        const layer = byKey.get(key);
        closingFromHistory = key;
        try { layer.close(); } catch (err) { console.error(err); }
        if (!isOpen(layer)) stack.pop();
        closingFromHistory = null;
        if (stack[stack.length - 1] === key) {
          // The layer refused ("Stop sending?" → Cancel): restore entries so
          // the next Back tries again.
          while (depth < stack.length) { history.pushState({ keeperLayer: depth + 1 }, ''); depth++; }
          break;
        }
      }
      // Anything else that changed while closing (a layer closing another).
      sync();
    }

    // After a reload the browser keeps our entries but no layer is open:
    // return to the root entry, so Back at the list leaves the app.
    function init() {
      const state = history.state;
      if (state && Number.isInteger(state.keeperLayer) && state.keeperLayer > 0) {
        traversals++;
        history.go(-state.keeperLayer);
      } else if (state && state.keeperSelect) {
        history.replaceState(null, ''); // left by an older version
      }
      sync();
    }

    return { sync, onPopState, init, stack: () => stack.slice() };
  }

  root.KeeperLayers = { create };
})(typeof globalThis !== 'undefined' ? globalThis : window);

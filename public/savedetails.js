// KeeperSaveDetails: the save page (mobile.html) never loses the tags, note,
// pasted text and "Already read" you entered, however you leave it.
//
// The page keeps what it has already applied to the saved article. diff()
// says what is still unsent; requests() turns that into API calls that are
// safe to repeat (a tag POST, a status PATCH, the note PUT as *full text*),
// so a retry or a replay can never append the note twice.
//
// Leaving the page (pagehide / hidden) sends the diff with keepalive fetches
// and also writes it to localStorage; it is removed once the requests
// succeed. A save still in flight when you leave is queued by URL instead.
// replayPending() sends whatever is left — on the next visit to the save
// page or the library (app.js).
//
// Plain script that sets a global; tests run it in node:vm.

(function (root) {
  'use strict';

  const STORE_KEY = 'keeper_pending_details';

  // The note text to write, or null when nothing needs writing.
  //  serverNote  - the article's note as last known (what we last wrote, or
  //                what was there when the page found the article)
  //  appliedNote - the note text this page already wrote ('' if none)
  //  note        - what is in the box now
  // A link already in the library keeps its earlier note; ours goes below
  // it. Editing after a save replaces only what this page wrote. Clearing
  // the box never deletes a saved note.
  function noteToWrite(serverNote, appliedNote, note) {
    const text = String(note || '').trim();
    if (!text || text === appliedNote) return null;
    let base = String(serverNote || '');
    if (appliedNote) {
      if (base.endsWith(appliedNote)) base = base.slice(0, base.length - appliedNote.length);
      else if (base.includes(text)) return null;
    } else if (base.includes(text)) {
      return null; // already there (e.g. sent by an earlier visit)
    }
    base = base.replace(/\s+$/, '');
    return base ? `${base}\n\n${text}` : text;
  }

  // The article text pasted on the save page (social posts have none the
  // server can fetch), or null when nothing needs writing. PUT /text replaces
  // the text, so sending it twice is harmless; an empty box writes nothing.
  function textToWrite(appliedText, text) {
    const t = String(text || '').trim();
    return t && t !== (appliedText || '') ? t : null;
  }

  // What is still unsent.
  //  fields:  { tags: [..], note, read, text }  - the form now
  //  applied: { tags: [..], note, status, serverNote, previousStatus, text }
  // → { tags: [..], noteText: string|null, status: string|null, text: string|null }
  function diff(fields, applied) {
    const done = new Set(applied.tags || []);
    const tags = [...new Set((fields.tags || []).map(t => String(t).trim()).filter(Boolean))].filter(t => !done.has(t));
    const noteText = noteToWrite(applied.serverNote, applied.note || '', fields.note);
    const wanted = fields.read ? 'read' : (applied.previousStatus || 'unread');
    const status = wanted !== (applied.status || applied.previousStatus || 'unread') ? wanted : null;
    const text = textToWrite(applied.text, fields.text);
    return { tags, noteText, status, text };
  }

  function isEmpty(d) {
    return !d || (!d.tags.length && d.noteText == null && !d.status && d.text == null);
  }

  // API calls for a diff on article `id`, in a safe order: status, text,
  // note, tags.
  function requests(id, d) {
    const out = [];
    if (d.status) out.push({ path: `/api/articles/${id}/reading-status`, method: 'PATCH', body: { status: d.status } });
    if (d.text != null) out.push({ path: `/api/articles/${id}/text`, method: 'PUT', body: { text: d.text } });
    if (d.noteText != null) out.push({ path: `/api/articles/${id}/note`, method: 'PUT', body: { note: d.noteText } });
    for (const tag of d.tags) out.push({ path: `/api/articles/${id}/tags`, method: 'POST', body: { tag } });
    return out;
  }

  // --- The localStorage queue ------------------------------------------------
  // Records: { rid, at, id, url, diff }    - article known, diff ready to send
  //          { rid, at, url, fields }      - save was still in flight
  function readQueue(storage) {
    try { const v = JSON.parse(storage.getItem(STORE_KEY) || '[]'); return Array.isArray(v) ? v : []; } catch { return []; }
  }
  function writeQueue(storage, list) {
    try {
      if (list.length) storage.setItem(STORE_KEY, JSON.stringify(list));
      else storage.removeItem(STORE_KEY);
    } catch { /* storage full or blocked: the keepalive requests still go */ }
  }
  function enqueue(storage, record) {
    const rec = { rid: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`, at: Date.now(), ...record };
    writeQueue(storage, [...readQueue(storage).filter(r => r.rid !== rec.rid), rec]);
    return rec.rid;
  }
  function dequeue(storage, rid) {
    writeQueue(storage, readQueue(storage).filter(r => r.rid !== rid));
  }

  // send(path, options) → Response. Runs every request; true if all were ok.
  async function sendAll(send, list, extra = {}) {
    let ok = true;
    for (const r of list) {
      try {
        const res = await send(r.path, {
          method: r.method,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(r.body),
          ...extra
        });
        if (!res || !res.ok) ok = false;
      } catch { ok = false; }
    }
    return ok;
  }

  // One queued record. A save that never landed is made again (POST answers
  // 409 with the id if it did land), then the details go on with the note
  // rule above — the "already there" check keeps it from doubling.
  async function replayRecord(send, rec) {
    if (rec.id && rec.diff) return sendAll(send, requests(rec.id, rec.diff));
    if (!rec.url || !rec.fields) return true; // malformed: drop it
    const res = await send('/api/articles', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: rec.url, tags: [], ...(rec.fields.titleHint ? { titleHint: rec.fields.titleHint } : {}) })
    });
    if (!res || (res.status !== 201 && res.status !== 409)) return false;
    const body = await res.json().catch(() => ({}));
    if (!body.id) return false;
    let serverNote = body.note || '';
    if (res.status === 409) {
      const got = await send(`/api/articles/${body.id}`, {});
      if (!got || !got.ok) return false;
      serverNote = (await got.json().catch(() => ({}))).note || '';
    }
    const previousStatus = (res.status === 409 ? body.previous_status || body.reading_status : body.reading_status) || 'unread';
    const d = diff(rec.fields, { tags: [], note: '', serverNote, previousStatus, status: res.status === 409 ? body.reading_status : previousStatus });
    return sendAll(send, requests(body.id, d));
  }

  // Send everything queued; drop what went through. Records older than a
  // week are dropped too, so a broken record can't retry forever.
  async function replayPending(send, storage, { skip = () => false } = {}) {
    const week = 7 * 24 * 3600 * 1000;
    let sent = 0;
    for (const rec of readQueue(storage)) {
      if (skip(rec)) continue;
      if (Date.now() - (rec.at || 0) > week) { dequeue(storage, rec.rid); continue; }
      if (await replayRecord(send, rec)) { dequeue(storage, rec.rid); sent++; }
    }
    return sent;
  }

  root.KeeperSaveDetails = {
    STORE_KEY, noteToWrite, textToWrite, diff, isEmpty, requests,
    readQueue, enqueue, dequeue, sendAll, replayRecord, replayPending
  };
})(typeof globalThis !== 'undefined' ? globalThis : window);

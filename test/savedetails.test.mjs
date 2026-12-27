// The save page never loses tags / note / "Already read": the "what is
// still unsent" diff, the no-duplicate note rule, and the localStorage queue.
// Run: node --test test/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const context = vm.createContext({ console });
vm.runInContext(readFileSync(new URL('../public/savedetails.js', import.meta.url), 'utf8'), context);
const D = context.KeeperSaveDetails;
const plain = (v) => JSON.parse(JSON.stringify(v)); // vm objects → this realm

const fresh = (over = {}) => ({ tags: [], note: '', serverNote: '', status: 'unread', previousStatus: 'unread', ...over });

// --- noteToWrite: the no-duplicate rule --------------------------------------

test('a new article gets the note as typed', () => {
  assert.equal(D.noteToWrite('', '', '  Care work, not tech.  '), 'Care work, not tech.');
});

test('nothing to write: empty box, or the same text again', () => {
  assert.equal(D.noteToWrite('', '', '   '), null);
  assert.equal(D.noteToWrite('Care work.', 'Care work.', 'Care work.'), null);
});

test('an article already in the library keeps its note; ours goes below', () => {
  assert.equal(D.noteToWrite('Earlier take.', '', 'New take.'), 'Earlier take.\n\nNew take.');
});

test('never appended twice: text already in the note is not added again', () => {
  assert.equal(D.noteToWrite('Earlier take.\n\nNew take.', '', 'New take.'), null);
});

test('editing after a save replaces only what this page wrote', () => {
  const after = D.noteToWrite('Earlier take.', '', 'New take.');
  assert.equal(D.noteToWrite(after, 'New take.', 'New take, revised.'), 'Earlier take.\n\nNew take, revised.');
  assert.equal(D.noteToWrite('New take.', 'New take.', 'Rewritten.'), 'Rewritten.');
});

test('clearing the box never deletes a saved note', () => {
  assert.equal(D.noteToWrite('Earlier take.\n\nNew take.', 'New take.', ''), null);
});

test('Hebrew notes follow the same rule', () => {
  const first = D.noteToWrite('', '', 'זה סיפור על עבודת טיפול.');
  assert.equal(first, 'זה סיפור על עבודת טיפול.');
  assert.equal(D.noteToWrite(first, '', 'זה סיפור על עבודת טיפול.'), null);
});

// --- diff: what is still unsent ------------------------------------------------

test('diff: new tags, the note text and the status', () => {
  const d = plain(D.diff({ tags: ['care', 'ai', 'care', ' '], note: 'Mine.', read: true }, fresh({ tags: ['ai'] })));
  assert.deepEqual(d, { tags: ['care'], noteText: 'Mine.', status: 'read', text: null });
});

test('diff: nothing changed → empty', () => {
  const d = D.diff({ tags: ['ai'], note: 'Mine.', read: false }, fresh({ tags: ['ai'], note: 'Mine.', serverNote: 'Mine.' }));
  assert.equal(D.isEmpty(d), true);
});

test('diff: "Already read" off again restores the status it had', () => {
  const d = D.diff({ tags: [], note: '', read: false }, fresh({ status: 'read', previousStatus: 'reading' }));
  assert.equal(d.status, 'reading');
  assert.equal(D.diff({ tags: [], note: '', read: false }, fresh({ status: 'reading', previousStatus: 'reading' })).status, null);
});

test('after the diff is applied, a second flush sends nothing (no duplicates)', () => {
  const applied = fresh({ serverNote: 'Earlier take.' });
  const fields = { tags: ['care'], note: 'New take.', read: true };
  const d = D.diff(fields, applied);
  // What mobile.html's markApplied() records:
  applied.status = d.status;
  applied.serverNote = d.noteText;
  applied.note = fields.note.trim();
  applied.tags.push(...d.tags);
  assert.equal(D.isEmpty(D.diff(fields, applied)), true);
  assert.equal(applied.serverNote, 'Earlier take.\n\nNew take.');
});

test('requests: status, then the note as full text, then tags', () => {
  const r = plain(D.requests(7, { tags: ['care', 'ai'], noteText: 'Earlier.\n\nMine.', status: 'read' }));
  assert.deepEqual(r, [
    { path: '/api/articles/7/reading-status', method: 'PATCH', body: { status: 'read' } },
    { path: '/api/articles/7/note', method: 'PUT', body: { note: 'Earlier.\n\nMine.' } },
    { path: '/api/articles/7/tags', method: 'POST', body: { tag: 'care' } },
    { path: '/api/articles/7/tags', method: 'POST', body: { tag: 'ai' } }
  ]);
});

// --- The queue and replay ---------------------------------------------------------

function memoryStorage() {
  const m = new Map();
  return { getItem: k => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: k => m.delete(k) };
}

// A tiny server: one article store behind the API paths the replay uses.
function fakeServer(articles = {}) {
  let nextId = 100;
  const calls = [];
  const res = (status, body) => ({ status, ok: status >= 200 && status < 300, json: async () => body });
  async function send(path, options = {}) {
    const method = options.method || 'GET';
    const body = options.body ? JSON.parse(options.body) : {};
    calls.push({ path, method, body });
    if (path === '/api/articles' && method === 'POST') {
      const found = Object.values(articles).find(a => a.url === body.url);
      if (found) return res(409, { id: found.id, reading_status: found.reading_status, previous_status: found.reading_status });
      const a = { id: nextId++, url: body.url, note: null, reading_status: 'unread', tags: [] };
      articles[a.id] = a;
      return res(201, a);
    }
    const m = path.match(/^\/api\/articles\/(\d+)(?:\/(\w[\w-]*))?$/);
    const a = m && articles[m[1]];
    if (!a) return res(404, {});
    if (!m[2]) return res(200, a);
    if (m[2] === 'note') { a.note = body.note; return res(200, a); }
    if (m[2] === 'text') { a.text = body.text; return res(200, a); }
    if (m[2] === 'reading-status') { a.reading_status = body.status; return res(200, a); }
    if (m[2] === 'tags') { if (!a.tags.includes(body.tag)) a.tags.push(body.tag); return res(200, a.tags); }
    return res(404, {});
  }
  return { send, articles, calls };
}

test('a queued diff for a known article is sent and dropped from the queue', async () => {
  const storage = memoryStorage();
  const server = fakeServer({ 5: { id: 5, url: 'https://a.example/x', note: null, reading_status: 'unread', tags: [] } });
  D.enqueue(storage, { id: 5, url: 'https://a.example/x', diff: { tags: ['care'], noteText: 'Mine.', status: 'read' } });
  assert.equal(await D.replayPending(server.send, storage), 1);
  assert.deepEqual(plain(server.articles[5]), { id: 5, url: 'https://a.example/x', note: 'Mine.', reading_status: 'read', tags: ['care'] });
  assert.equal(D.readQueue(storage).length, 0);
});

test('replaying the same diff twice changes nothing more (idempotent)', async () => {
  const storage = memoryStorage();
  const server = fakeServer({ 5: { id: 5, url: 'https://a.example/x', note: null, reading_status: 'unread', tags: [] } });
  const rec = { id: 5, url: 'https://a.example/x', diff: { tags: ['care'], noteText: 'Mine.', status: 'read' } };
  await D.replayRecord(server.send, rec);
  await D.replayRecord(server.send, rec);
  assert.equal(server.articles[5].note, 'Mine.');
  assert.deepEqual(plain(server.articles[5].tags), ['care']);
});

test('a save that was still in flight: the article is saved, then the details', async () => {
  const storage = memoryStorage();
  const server = fakeServer();
  D.enqueue(storage, { url: 'https://haaretz.example/story', fields: { tags: ['ai'], note: 'Mine.', read: true, titleHint: 'Robots at work - הארץ' } });
  assert.equal(await D.replayPending(server.send, storage), 1);
  const a = Object.values(server.articles)[0];
  assert.deepEqual([a.note, a.reading_status, plain(a.tags)], ['Mine.', 'read', ['ai']]);
  assert.equal(server.calls[0].body.titleHint, 'Robots at work - הארץ');
});

test('an in-flight save that did land: its note is not added a second time', async () => {
  const storage = memoryStorage();
  const server = fakeServer({ 9: { id: 9, url: 'https://a.example/y', note: 'Earlier.\n\nMine.', reading_status: 'read', tags: ['ai'] } });
  D.enqueue(storage, { url: 'https://a.example/y', fields: { tags: ['ai'], note: 'Mine.', read: true } });
  await D.replayPending(server.send, storage);
  assert.equal(server.articles[9].note, 'Earlier.\n\nMine.');
  assert.equal(server.calls.filter(c => c.path.endsWith('/note')).length, 0);
});

test('a failed replay stays queued; skip() leaves a record for the page itself', async () => {
  const storage = memoryStorage();
  const down = async () => ({ ok: false, status: 503, json: async () => ({}) });
  const kept = D.enqueue(storage, { id: 5, url: 'u', diff: { tags: ['x'], noteText: null, status: null } });
  assert.equal(await D.replayPending(down, storage), 0);
  assert.equal(D.readQueue(storage).length, 1);
  const server = fakeServer({ 5: { id: 5, url: 'u', note: null, reading_status: 'unread', tags: [] } });
  assert.equal(await D.replayPending(server.send, storage, { skip: r => r.rid === kept }), 0);
  assert.equal(D.readQueue(storage).length, 1);
});

test('records older than a week are dropped', async () => {
  const storage = memoryStorage();
  storage.setItem(D.STORE_KEY, JSON.stringify([{ rid: 'old', at: Date.now() - 8 * 24 * 3600 * 1000, id: 1, diff: { tags: ['x'], noteText: null, status: null } }]));
  await D.replayPending(async () => { throw new Error('should not send'); }, storage);
  assert.equal(D.readQueue(storage).length, 0);
});

test('the save page and the library load savedetails.js', () => {
  const mobile = readFileSync(new URL('../public/mobile.html', import.meta.url), 'utf8');
  const index = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  assert.match(mobile, /<script src="savedetails\.js"><\/script>/);
  assert.match(mobile, /keepalive: true/);
  assert.match(mobile, /addEventListener\('pagehide', flushOnLeave\)/);
  assert.match(index, /<script src="savedetails\.js"><\/script>[\s\S]*<script src="app\.js">/);
});

// --- Pasted text (social posts) ------------------------------------------------

test('pasted text: written once, before the note; an empty box writes nothing', () => {
  const d = plain(D.diff({ tags: [], note: 'Mine.', read: false, text: '  The post says…  ' }, fresh({ text: '' })));
  assert.equal(d.text, 'The post says…');
  assert.deepEqual(plain(D.requests(3, d)).map(r => r.path), ['/api/articles/3/text', '/api/articles/3/note']);
  assert.equal(D.diff({ tags: [], note: '', read: false, text: '   ' }, fresh()).text, null);
  assert.equal(D.isEmpty(D.diff({ tags: [], note: '', read: false, text: 'Post.' }, fresh({ text: 'Post.' }))), true);
  assert.equal(D.isEmpty(D.diff({ tags: [], note: '', read: false, text: 'Post.' }, fresh())), false);
});

test('pasted text queued while the save was in flight is sent after the save', async () => {
  const storage = memoryStorage();
  const server = fakeServer();
  D.enqueue(storage, { url: 'https://x.com/a/status/1', fields: { tags: [], note: '', read: false, text: 'What the post said.' } });
  assert.equal(await D.replayPending(server.send, storage), 1);
  assert.equal(Object.values(server.articles)[0].text, 'What the post said.');
});

test('the save page offers "Paste the text" for social posts', () => {
  const mobile = readFileSync(new URL('../public/mobile.html', import.meta.url), 'utf8');
  assert.match(mobile, /<script src="contenttype\.js"><\/script>/);
  assert.match(mobile, /id="pasteText"/);
  assert.match(mobile, /KeeperContentType\.classify\(url, 'web'\) !== 'social'/);
  assert.match(mobile, /text: \$\('pasteText'\)\.value/, 'the pasted text is one of the fields that must never be lost');
});

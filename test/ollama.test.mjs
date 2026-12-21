// public/ollama.js: JSON parsing, structured-output requests, one retry.
// The file is a browser script; load it in a sandbox with a fake Ollama.
// Run: node --test test/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { DOMParser } from 'linkedom';

// Objects from the sandbox have its own prototypes; compare plain copies.
const plain = (v) => JSON.parse(JSON.stringify(v));

const SOURCE = readFileSync(new URL('../public/ollama.js', import.meta.url), 'utf8');

// replies: model outputs to return, one per /api/generate call.
function loadOllama(replies = []) {
  const store = new Map();
  const requests = [];
  const context = {
    window: {},
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v))
    },
    TextDecoder, TextEncoder, Response, AbortController, DOMParser,
    console,
    async fetch(url, opts = {}) {
      if (String(url).endsWith('/api/tags')) {
        return new Response(JSON.stringify({ models: [{ name: 'qwen2.5:7b' }] }));
      }
      const body = JSON.parse(opts.body);
      requests.push(body);
      const out = replies.shift() ?? '';
      return new Response(JSON.stringify({ response: out, done: false }) + '\n' + JSON.stringify({ done: true }) + '\n');
    }
  };
  vm.createContext(context);
  vm.runInContext(SOURCE, context);
  return { Ollama: context.window.Ollama, requests };
}

test('parseJsonResponse handles fences, surrounding text and curly-quote delimiters', () => {
  const { Ollama } = loadOllama();
  assert.deepEqual(plain(Ollama.parseJsonResponse('```json\n{"summary": "s"}\n```')), { summary: 's' });
  assert.deepEqual(plain(Ollama.parseJsonResponse('Here you go: {"a": 1} hope it helps')), { a: 1 });
  assert.deepEqual(plain(Ollama.parseJsonResponse('{\u201Csummary\u201D: \u201Cs\u201D}')), { summary: 's' });
});

test('parseJsonResponse keeps curly quotes inside an otherwise valid string', () => {
  const { Ollama } = loadOllama();
  const out = Ollama.parseJsonResponse('{"summary": "He called it \u201Cthe future\u201D."}');
  assert.equal(out.summary, 'He called it \u201Cthe future\u201D.');
});

test('parseJsonResponse never puts raw output into summary', () => {
  const { Ollama } = loadOllama();
  const out = Ollama.parseJsonResponse('Sorry, I cannot do that {"summary": ');
  assert.equal(out._parseError, true);
  assert.equal(out.summary, undefined);
  assert.match(out.raw, /Sorry/);
  assert.equal(Ollama.parseJsonResponse('[1, 2]')._parseError, true, 'a bare array is not an answer');
});

test('generateInsights sends a JSON schema as format and retries once on bad output', async () => {
  const { Ollama, requests } = loadOllama(['not json at all', '{"summary": "ok", "key_points": [], "suggested_tags": []}']);
  const out = await Ollama.generateInsights({ title: 't', content: '<p>body</p>' }, []);
  assert.equal(out.summary, 'ok');
  assert.equal(requests.length, 2, 'one retry');
  assert.equal(requests[0].format.type, 'object');
  assert.deepEqual(requests[0].format.required, ['summary', 'key_points', 'suggested_tags']);
});

test('after the retry fails, the caller gets _parseError, not raw text', async () => {
  const { Ollama, requests } = loadOllama(['nope', 'still nope']);
  const out = await Ollama.generateInsights({ title: 't', content: '<p>x</p>' }, []);
  assert.equal(out._parseError, true);
  assert.equal(requests.length, 2);
});

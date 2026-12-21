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
// models: what /api/tags reports as installed.
function loadOllama(replies = [], models = ['qwen2.5:7b']) {
  const store = new Map();
  const requests = [];
  const context = {
    window: {},
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k)
    },
    TextDecoder, TextEncoder, Response, AbortController, DOMParser,
    console,
    async fetch(url, opts = {}) {
      if (String(url).endsWith('/api/tags')) {
        return new Response(JSON.stringify({ models: models.map(name => ({ name })) }));
      }
      const body = JSON.parse(opts.body);
      requests.push(body);
      const out = replies.shift() ?? '';
      return new Response(JSON.stringify({ response: out, done: false }) + '\n' + JSON.stringify({ done: true }) + '\n');
    }
  };
  vm.createContext(context);
  vm.runInContext(SOURCE, context);
  return { Ollama: context.window.Ollama, requests, store };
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

test('summaries never ask for a research angle, even with a profile', async () => {
  const { Ollama, requests } = loadOllama(['{"summary": "ok", "key_points": [], "suggested_tags": []}']);
  Ollama.setResearchProfile('I study chatbots and care work.');
  await Ollama.generateInsights({ title: 't', content: '<p>body</p>' }, []);
  assert.equal(requests[0].format.properties.research_angle, undefined);
  assert.doesNotMatch(requests[0].prompt, /chatbots and care work/);
});

test('generateResearchAngle: flat schema, profile as orientation, own model, capped lists', async () => {
  const reply = JSON.stringify({ observations: ['a', 'b', 'c', 'd'], questions: ['q1', 'q2', 'q3'] });
  const { Ollama, requests, store } = loadOllama([reply], ['qwen2.5:7b', 'gemma3:12b']);
  store.set('keeper_ollama_angle_model', 'gemma3:12b');
  Ollama.setResearchProfile('I study chatbots and care work.');
  const out = plain(await Ollama.generateResearchAngle({ title: 't', site_name: 'Example', content: '<p>body</p>' }));
  assert.deepEqual(out, { observations: ['a', 'b', 'c'], questions: ['q1', 'q2'] });
  const req = requests[0];
  assert.equal(req.model, 'gemma3:12b');
  assert.deepEqual(plain(req.format.required), ['observations', 'questions']);
  assert.equal(req.format.properties.observations.maxItems, 3);
  assert.equal(req.format.properties.questions.maxItems, 2);
  assert.match(req.prompt, /^You are a sharp, curious social scientist/);
  assert.match(req.prompt, /for orientation only:\nI study chatbots and care work\./);
  assert.match(req.prompt, /Do not force the reader's concepts/);
});

test('an uninstalled angle model falls back to the main model without changing it', async () => {
  const { Ollama, requests, store } = loadOllama(['{"observations": [], "questions": []}'], ['qwen2.5:7b']);
  store.set('keeper_ollama_angle_model', 'gone:1b');
  const out = plain(await Ollama.generateResearchAngle({ title: 't', content: '<p>body</p>' }));
  assert.deepEqual(out, { observations: [], questions: [] });
  assert.equal(requests[0].model, 'qwen2.5:7b');
  assert.equal(store.get('keeper_ollama_model'), undefined, 'main setting untouched');
  assert.equal(store.get('keeper_ollama_angle_model'), 'gone:1b');
});

test('the research angle prompt without a profile has no background block; prose mode asks for prose', () => {
  const { Ollama } = loadOllama();
  const json = Ollama.researchAnglePrompt('', 'json');
  assert.doesNotMatch(json, /Background about the reader/);
  assert.match(json, /"observations"/);
  const prose = Ollama.researchAnglePrompt('Profile text', 'prose');
  assert.match(prose, /readable prose, not JSON/);
  assert.match(prose, /Profile text/);
});

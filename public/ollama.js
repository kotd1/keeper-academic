// Ollama client for local LLM processing
// All calls go to localhost Ollama instance from the browser

const OLLAMA_DEFAULTS = {
  url: 'http://localhost:11434',
  model: 'qwen2.5:7b',
  numCtx: 8192,
  // Cap output by default. Unbounded generation (0) lets a chatty or
  // reasoning-capable model grow the KV cache until memory runs out.
  numPredict: 1024
};

function getSettings() {
  return {
    url: localStorage.getItem('keeper_ollama_url') || OLLAMA_DEFAULTS.url,
    model: localStorage.getItem('keeper_ollama_model') || OLLAMA_DEFAULTS.model,
    numCtx: parseInt(localStorage.getItem('keeper_ollama_ctx')) || OLLAMA_DEFAULTS.numCtx,
    // Optional model for the Research angle; '' means use `model`.
    angleModel: localStorage.getItem('keeper_ollama_angle_model') || ''
  };
}

function saveSettings(settings) {
  localStorage.setItem('keeper_ollama_url', settings.url);
  localStorage.setItem('keeper_ollama_model', settings.model);
  localStorage.setItem('keeper_ollama_ctx', settings.numCtx.toString());
  if (settings.angleModel !== undefined) {
    if (settings.angleModel) localStorage.setItem('keeper_ollama_angle_model', settings.angleModel);
    else localStorage.removeItem('keeper_ollama_angle_model');
  }
}

// Check if Ollama is running and list available models
async function checkConnection() {
  const { url } = getSettings();
  try {
    const res = await fetch(`${url}/api/tags`);
    if (!res.ok) return { connected: false, models: [] };
    const data = await res.json();
    const models = (data.models || []).map(m => m.name);
    return { connected: true, models };
  } catch {
    return { connected: false, models: [] };
  }
}

// Resolve the configured model against what Ollama actually has installed.
// getSettings() falls back to the default only when the key is absent — a model
// deleted from Ollama leaves a live key holding a dead name, which every call
// would otherwise send verbatim and fail on.
async function resolveModel(url, configured, signal) {
  const res = await fetch(`${url}/api/tags`, { signal });
  if (!res.ok) throw new Error('Cannot reach Ollama to list models');
  const available = ((await res.json()).models || []).map(m => m.name);

  if (available.length === 0) {
    throw new Error(`Ollama has no models installed. Run: ollama pull ${OLLAMA_DEFAULTS.model}`);
  }
  if (available.includes(configured)) return { model: configured, fellBack: false };

  // Prefer another tag of the same family, then the built-in default, then anything.
  const base = (configured || '').split(':')[0];
  const replacement =
    available.find(m => m.split(':')[0] === base) ||
    available.find(m => m === OLLAMA_DEFAULTS.model) ||
    available[0];

  return { model: replacement, fellBack: true, previous: configured };
}

// Strip HTML to plain text.
//
// DOMParser, not `div.innerHTML = html`. Article content is untrusted (it comes
// from whatever page was saved) and this is the one path that does not go
// through sanitizeHtml(). A detached div will not run <script>, but browsers
// still load <img src> from detached subtrees, so an onerror= payload fires.
// A DOMParser document is inert by spec: no resource loads, no handlers.
function htmlToText(html) {
  const doc = new DOMParser().parseFromString(String(html || ''), 'text/html');
  return doc.body.textContent || '';
}

// Room left for the article itself once the rest of the prompt and the
// answer are accounted for. Ollama drops the START of an over-long prompt —
// the instructions — so the article has to give way, not the other way round.
function textBudget(otherPromptChars, { minPredict = 0, max = 6000 } = {}) {
  const { numCtx } = getSettings();
  const stored = parseInt(localStorage.getItem('keeper_ollama_num_predict'), 10);
  const numPredict = Math.max(minPredict, Number.isFinite(stored) && stored > 0 ? stored : OLLAMA_DEFAULTS.numPredict);
  const ctx = numCtx || OLLAMA_DEFAULTS.numCtx;
  const budget = ctx - numPredict - Math.ceil(otherPromptChars / 4) - 200;
  return Math.max(1000, Math.min(max, budget));
}

// --- Research profile ---
//
// Free text the user writes about their own research (stored server-side,
// loaded by app.js). Used as background orientation only: by the on-demand
// Research angle, set analysis and research themes — never by summaries.
let promptProfile = '';
const PROFILE_PROMPT_LIMIT = 4000;

function setResearchProfile(text) {
  promptProfile = String(text || '').trim().slice(0, PROFILE_PROMPT_LIMIT);
}

// The profile as background, with the instruction not to force it. Shared
// by the Research angle and set analysis.
function profileOrientation(profile) {
  const text = String(profile || '').trim();
  if (!text) return '';
  return `Background about the reader, for orientation only:
${text}
Do not force the reader's concepts or frameworks into your answer, do not
name their projects or publications, and avoid academic labels unless they
genuinely fit. A plain, specific observation beats a labeled one.`;
}

// The Research angle instructions. output 'json' for the local model (the
// schema enforces the shape), 'prose' for pasting into Claude.
function researchAnglePrompt(profile, output = 'json') {
  const orientation = profileOrientation(profile);
  const answer = output === 'prose'
    ? `Write your answer as readable prose, not JSON: the observations as short
paragraphs, then the questions.`
    : `Respond with ONLY valid JSON in this shape:
{"observations": ["up to 3 strings"], "questions": ["up to 2 strings"]}`;
  return `You are a sharp, curious social scientist reading the text below.
Offer a few abductive observations: things that are surprising, odd,
under-explained or telling about the social world — anomalies rather
than confirmations.
Treat the text itself as a social artifact, not just a report: who is
telling this story, to whom, in what genre, and why now? Do not take its
claims at face value.
Then pose one or two open research questions, phrased as a sociologist
would — about actors, practices, meanings, institutions, power, or the
circulation of stories — not as engineering, policy or ethics fixes.
${orientation ? orientation + '\n' : ''}Each observation 1–2 sentences. Prefer the specific and unexpected. Any
list may be empty. Answer in the language of the text.

${answer}`;
}

const ANGLE_SCHEMA = {
  type: 'object',
  properties: {
    observations: { type: 'array', items: { type: 'string' }, maxItems: 3 },
    questions: { type: 'array', items: { type: 'string' }, maxItems: 2 }
  },
  required: ['observations', 'questions']
};

// Research angle for one article: on demand only (never in batch runs), with
// the optional separate model from AI settings.
async function generateResearchAngle(article, callbacks = {}) {
  const date = article.created_at ? new Date(article.created_at).toISOString().slice(0, 10) : '';
  const head = `${researchAnglePrompt(promptProfile, 'json')}

Title: ${article.title}
Source: ${article.site_name || article.publication || ''}${date ? `
Saved: ${date}` : ''}

`;
  const body = article.content ? prepareText(article.content, textBudget(head.length)) : (article.abstract || article.excerpt || '');
  const result = await generateJson(head + body, ANGLE_SCHEMA, { ...callbacks, model: getSettings().angleModel || undefined });
  if (result._parseError) return result;
  const list = (v) => (Array.isArray(v) ? v : v ? [v] : []).map(s => String(s).trim()).filter(Boolean);
  return { observations: list(result.observations).slice(0, 3), questions: list(result.questions).slice(0, 2) };
}

// Prepare article text, truncating if needed
function prepareText(content, maxTokens = 6000) {
  let text = htmlToText(content);
  const estimatedTokens = text.length / 4;
  if (estimatedTokens > maxTokens) {
    text = text.substring(0, maxTokens * 4) + '\n\n[Article truncated for processing]';
  }
  return text;
}

// Stream a generation from Ollama, calling onToken for each chunk
// minPredict: a floor on the output limit for prompts whose answer is known to
// be long (set analysis); 0 ("unlimited") is left alone.
// format: optional JSON schema. Ollama then constrains decoding so the output
// is valid JSON of that shape (structured outputs).
// model: optional override (the Research angle's own model). If it is not
// installed, generation falls back to the main model without touching the
// stored setting.
async function generate(prompt, { onToken, onThinking, onDone, onError, onModelFallback, signal, minPredict = 0, format, model: modelOverride } = {}) {
  const { url, model: configuredModel, numCtx } = getSettings();
  const stored = localStorage.getItem('keeper_ollama_num_predict');
  const configuredPredict = stored === null
    ? OLLAMA_DEFAULTS.numPredict
    : parseInt(stored) || 0;
  const numPredict = configuredPredict > 0 ? Math.max(configuredPredict, minPredict) : 0;
  try {
    let resolved = modelOverride ? await resolveModel(url, modelOverride, signal) : null;
    if (resolved && resolved.fellBack) {
      if (onModelFallback) onModelFallback(modelOverride, configuredModel);
      resolved = null;
    }
    if (!resolved) resolved = await resolveModel(url, configuredModel, signal);
    if (resolved.fellBack && resolved.previous === configuredModel) {
      // Persist so the correction sticks and AI Settings reflects reality.
      localStorage.setItem('keeper_ollama_model', resolved.model);
      if (onModelFallback) onModelFallback(resolved.previous, resolved.model);
    }
    const model = resolved.model;

    const options = { num_ctx: numCtx };
    if (numPredict > 0) options.num_predict = numPredict;

    const res = await fetch(`${url}/api/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        prompt,
        stream: true,
        // Reasoning-capable models (gemma4, qwen3, deepseek-r1) otherwise emit a
        // long thinking trace we never render and then discard. We only want the JSON.
        think: false,
        ...(format ? { format } : {}),
        options
      }),
      signal
    });

    if (!res.ok) {
      const err = await res.text();
      throw new Error(`Ollama error: ${err}`);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let fullResponse = '';
    let buffer = '';

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop(); // keep incomplete line

      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const chunk = JSON.parse(line);
          // If a model ignores think:false, surface it as progress instead of
          // streaming nothing — otherwise the UI looks hung during reasoning.
          if (chunk.thinking && onThinking) onThinking(chunk.thinking);
          if (chunk.response) {
            fullResponse += chunk.response;
            if (onToken) onToken(chunk.response, fullResponse);
          }
        } catch { /* skip malformed lines */ }
      }
    }

    if (onDone) onDone(fullResponse);
    return fullResponse;
  } catch (error) {
    if (onError) onError(error);
    throw error;
  }
}

// The reader's own take on an item ("notes"), as prompt pieces. The summary
// must stay an account of the article; the take gets its own output field so
// the model engages with it instead of blending the reader's opinion into
// what the article is said to claim.
const NOTE_PROMPT_LIMIT = 2000;

function takePrompt(article, jsonLabel) {
  const note = (article.note || '').trim();
  if (!note) return { field: '', rule: '', block: '' };
  return {
    field: `, "take_response": "2-3 sentences responding to my take"`,
    rule: `
- take_response: 2-3 sentences engaging with MY TAKE below: where the ${jsonLabel} supports it, where it challenges or complicates it, and anything I may have missed. Address me as "you". Base this on the ${jsonLabel}'s content, not general knowledge
- Keep the summary and other fields about the ${jsonLabel} itself; do not attribute my take to the author`,
    block: `

MY TAKE (my own notes on this ${jsonLabel}, written by me, not the author):
"""
${note.slice(0, NOTE_PROMPT_LIMIT)}
"""`
  };
}

// Generate article insights (summary + key points + suggested tags)
async function generateInsights(article, existingTags, callbacks = {}) {
  const tagList = existingTags.length > 0
    ? `\nExisting tags in the library: ${existingTags.join(', ')}`
    : '';
  const take = takePrompt(article, 'article');

  const head = `Analyze this article and provide a JSON response with exactly this format:
{"summary": "3-5 sentence summary of the article", "key_points": ["point 1", "point 2", "point 3"], "suggested_tags": ["tag1", "tag2", "tag3"]${take.field}}

Rules:
- summary: 3-5 concise sentences covering the main argument and conclusions
- key_points: 3-7 key takeaways, each one sentence
- suggested_tags: 3-5 lowercase tags. Prefer from existing tags when relevant.${tagList}${take.rule}

Respond with ONLY valid JSON, no other text.${take.block}

Title: ${article.title}
Author: ${article.author || 'Unknown'}
Source: ${article.site_name || ''}

`;
  const prompt = head + prepareText(article.content, textBudget(head.length));

  const schema = jsonSchema({
    summary: STR, key_points: STRS, suggested_tags: STRS,
    ...(take.field ? { take_response: STR } : {})
  }, ['summary', 'key_points', 'suggested_tags', ...(take.field ? ['take_response'] : [])]);
  return generateJson(prompt, schema, callbacks);
}

// Generate academic paper insights (methodology, findings, limitations)
async function generateAcademicInsights(article, existingTags, callbacks = {}) {
  // Prefer abstract for academic papers, fall back to content
  const text = article.abstract || prepareText(article.content || '');
  const tagList = existingTags.length > 0
    ? `\nExisting tags in the library: ${existingTags.join(', ')}`
    : '';
  const take = takePrompt(article, 'paper');

  const prompt = `Analyze this academic paper and provide a JSON response with exactly this format:
{"summary": "3-5 sentence summary", "methodology": "1-2 sentences on research method", "key_findings": ["finding 1", "finding 2"], "limitations": ["limitation 1"], "relevance": "1-2 sentences on broader significance", "suggested_tags": ["tag1", "tag2"]${take.field}}

Rules:
- summary: 3-5 sentences on the research question, approach, and conclusions
- methodology: 1-2 sentences on the research method/design (write "Not available" if insufficient information)
- key_findings: 3-5 main results or contributions
- limitations: 1-3 noted limitations or gaps (write ["Not discussed"] if none apparent)
- relevance: 1-2 sentences on why this paper matters or how it connects to broader themes
- suggested_tags: 3-5 lowercase tags. Prefer from existing tags when relevant.${tagList}${take.rule}

Respond with ONLY valid JSON, no other text.${take.block}

Title: ${article.title}
Authors: ${article.author || 'Unknown'}
Publication: ${article.publication || article.site_name || ''}
Type: ${article.item_type || 'article'}
DOI: ${article.doi || ''}

${text}`;

  const schema = jsonSchema({
    summary: STR, methodology: STR, key_findings: STRS, limitations: STRS, relevance: STR, suggested_tags: STRS,
    ...(take.field ? { take_response: STR } : {})
  }, ['summary', 'key_findings', 'suggested_tags', ...(take.field ? ['take_response'] : [])]);
  return generateJson(prompt, schema, callbacks);
}

// Generate Range Vibe summary
async function generateRangeVibe(articles, rangeLabel, callbacks = {}) {
  const articleSummaries = articles.map(a => {
    const tags = a.tags ? ` [${a.tags}]` : '';
    const summary = a.insight_summary ? `\n  Summary: ${a.insight_summary.substring(0, 200)}` : '';
    return `- "${a.title}" (${a.site_name || 'unknown'})${tags}${summary}${rangeNoteLine(a)}`;
  }).join('\n');

  const hasSummaries = articles.some(a => a.insight_summary);
  const hasNotes = articles.some(a => a.note);
  const contextNote = (hasSummaries
    ? ' Some articles include AI-generated summaries — use them for deeper insight into what I actually read, not just titles.'
    : '') + (hasNotes
    ? ' Lines marked "My take" are my own notes — use them to describe what I think about these topics, not only what I read, and point out where my views seem to be forming or shifting.'
    : '');

  const prompt = `I saved ${articles.length} articles ${rangeLabel}. Based on the titles, sources, tags, and summaries below, write 3-4 sentences describing my reading interests and patterns during this period. Be specific about themes, not generic. If there are clear topic clusters, mention them.${contextNote}

Articles saved:
${articleSummaries}

Provide ONLY the 3-4 sentence insight, no preamble:`;

  return await generate(prompt, callbacks);
}

// The reader's note on an item, trimmed for multi-article prompts.
function rangeNoteLine(a) {
  if (!a.note) return '';
  const note = a.note.replace(/\s+/g, ' ').trim();
  return `\n  My take: ${note.length > 300 ? note.substring(0, 300) + '…' : note}`;
}

// Generate research theme analysis across articles
async function generateResearchThemes(articles, rangeLabel, callbacks = {}) {
  const articleSummaries = articles.map(a => {
    const authors = a.author ? ` by ${a.author}` : '';
    const tags = a.tags ? ` [${a.tags}]` : '';
    const type = a.item_type ? ` (${a.item_type})` : '';
    const summary = a.insight_summary ? `\n  Summary: ${a.insight_summary.substring(0, 200)}` : '';
    return `- "${a.title}"${authors}${type}${tags}${summary}${rangeNoteLine(a)}`;
  }).join('\n');
  const notesRule = articles.some(a => a.note)
    ? '\n- Lines marked "My take" are my own notes; use them when naming themes and connections, and reflect my positions where relevant'
    : '';
  const profileBlock = promptProfile
    ? `\n- gaps and connections: judge them against my research profile below, so they point toward research I could do\n\nMY RESEARCH PROFILE:\n"""\n${promptProfile.slice(0, 1500)}\n"""`
    : '';

  const prompt = `I have ${articles.length} saved articles/papers ${rangeLabel}. Analyze them and respond in JSON:
{"themes": [{"name": "theme name", "description": "1 sentence", "items": ["title1", "title2"]}, ...], "gaps": ["gap1"], "connections": ["connection1"]}

Rules:
- themes: 2-5 topic clusters, each with a name, 1-sentence description, and list of item titles that belong
- gaps: 1-3 topics that seem underrepresented given the apparent research interests
- connections: 2-3 non-obvious connections between items across different themes${notesRule}${profileBlock}

Articles:
${articleSummaries}

Respond with ONLY valid JSON, no other text.`;

  const schema = jsonSchema({
    themes: { type: 'array', items: jsonSchema({ name: STR, description: STR, items: STRS }, ['name', 'description', 'items']) },
    gaps: STRS,
    connections: STRS
  }, ['themes', 'gaps', 'connections']);
  return generateJson(prompt, schema, callbacks);
}

// Analyze a chosen set of articles (a tag, or a hand-picked selection) as a
// whole. Works from summaries and notes, not full text, so it fits a local
// model; per-article text shrinks to fit the context window.
const SET_PREDICT = 1800;

function placeholderExcerpt(excerpt) {
  const kt = globalThis.KeeperText;
  return kt ? kt.isPlaceholderExcerpt(excerpt) : /content unavailable \(blocked by site\)/i.test(String(excerpt || ''));
}

async function generateSetAnalysis(articles, label, callbacks = {}) {
  const hasNotes = articles.some(a => a.note);
  const field = (s) => String(s || '').replace(/\s+/g, ' ').trim();
  const cut = (s, n) => (s.length > n ? s.substring(0, n) + '…' : s);

  // has_text comes from GET /api/articles/set (KeeperText.hasTextToAnalyse).
  const noText = articles.map((a, i) => (a.has_text === false ? `[${i + 1}]` : null)).filter(Boolean);
  const noTextNote = noText.length
    ? `\nNo full text was saved for ${noText.join(', ')} (the site blocked it, or only part was saved): you have only the title, and a summary if one is shown. Do not guess what those articles say.\n`
    : '';

  const head = `I picked ${articles.length} saved articles (${label}) to read together. They are numbered and listed oldest first, by publication date where known, else by the date I saved them. Respond in JSON with exactly this format:
{"overview": "3-4 sentences", "themes": [{"name": "theme", "description": "1 sentence", "items": [1, 3]}], "tensions": ["..."]${hasNotes ? ', "my_takes": "2-3 sentences"' : ''}, "puzzles": ["..."], "field_sites": ["..."], "questions": ["..."]}

Rules:
- overview: what this set adds up to — the bigger story, argument or development across the articles, not a list of summaries
- themes: 2-4 threads across the set; items are article numbers
- tensions: 1-3 places where articles contradict each other, or where claims and realities diverge
${hasNotes ? '- my_takes: lines marked "My take" are my own notes. How do my takes relate across the set — consistent, shifting over time, in tension with what the articles report? Address me as "you"\n' : ''}- puzzles: 1-3 things that only become visible when these articles are read together, and that existing explanations don't account for
- field_sites: 1-3 concrete sites, actors, communities, organizations or controversies that this set points to as worth studying; say who or where, and what one would observe or ask
- questions: 1-2 research questions this set raises
- Ground everything in the articles below; cite article numbers in brackets like [2] where useful. Any list may be empty rather than forced

Respond with ONLY valid JSON, no other text.${promptProfile ? `

${profileOrientation(promptProfile.slice(0, 2500))}` : ''}

${noTextNote}
Articles:
`;

  // Share what's left of the context between the articles.
  const budgetChars = textBudget(head.length, { minPredict: SET_PREDICT, max: 20000 }) * 4;
  const perArticle = Math.max(160, Math.floor(budgetChars / articles.length) - 80);
  const summaryMax = Math.max(100, Math.floor(perArticle * 0.6));
  const noteMax = Math.max(60, Math.floor(perArticle * 0.4));

  const lines = articles.map((a, i) => {
    const day = (ms) => new Date(ms).toISOString().slice(0, 10);
    const dates = [a.published_at ? `published ${day(a.published_at)}` : '', a.created_at ? `saved ${day(a.created_at)}` : ''];
    const meta = [a.site_name, ...dates].filter(Boolean).join(', ');
    const tags = a.tags ? ` [${a.tags}]` : '';
    // A blocked site's excerpt is a stand-in ("content unavailable"), not text.
    const excerpt = a.has_text === false || placeholderExcerpt(a.excerpt) ? '' : a.excerpt;
    const body = field(a.insight_summary || excerpt);
    const summary = body ? `\n  ${a.insight_summary ? 'Summary' : 'Excerpt'}: ${cut(body, summaryMax)}` : '';
    const note = a.note ? `\n  My take: ${cut(field(a.note), noteMax)}` : '';
    return `[${i + 1}] "${field(a.title)}"${meta ? ` (${meta})` : ''}${tags}${summary}${note}`;
  }).join('\n');

  const schema = jsonSchema({
    overview: STR,
    themes: { type: 'array', items: jsonSchema({ name: STR, description: STR, items: { type: 'array', items: { type: 'integer' } } }, ['name', 'description', 'items']) },
    tensions: STRS,
    ...(hasNotes ? { my_takes: STR } : {}),
    puzzles: STRS, field_sites: STRS, questions: STRS
  }, ['overview', 'themes', 'tensions', 'puzzles', 'field_sites', 'questions', ...(hasNotes ? ['my_takes'] : [])]);
  return generateJson(head + lines, schema, { ...callbacks, minPredict: SET_PREDICT });
}

// --- JSON output ---

const STR = { type: 'string' };
const STRS = { type: 'array', items: { type: 'string' } };
function jsonSchema(properties, required = Object.keys(properties)) {
  return { type: 'object', properties, required };
}

// Generate, constrained to `schema`, and parse. One retry on unparseable
// output; after that the caller gets { _parseError: true, raw } and shows a
// short failure message — raw model output is never shown as content.
async function generateJson(prompt, schema, callbacks = {}) {
  let result = parseJsonResponse(await generate(prompt, { ...callbacks, format: schema }));
  if (result._parseError && !(callbacks.signal && callbacks.signal.aborted)) {
    result = parseJsonResponse(await generate(prompt, { ...callbacks, format: schema }));
  }
  return result;
}

// Extract a JSON object from model output: strips code fences and any text
// around the object, and repairs typographic quotes if the first parse fails.
// (Quotes are only swapped on the retry: a valid answer can contain “quoted”
// words inside a string, which a blanket swap would turn into broken JSON.)
function parseJsonResponse(raw) {
  const text = String(raw ?? '').trim()
    .replace(/^```[a-z]*\s*/i, '')
    .replace(/\s*```\s*$/, '');
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start !== -1 && end > start) {
    const candidate = text.slice(start, end + 1);
    const attempts = [
      candidate,
      candidate.replace(/[\u201C\u201D\u201E\u201F\u2033\u2036]/g, '"').replace(/[\u2018\u2019\u201A\u201B\u2032\u2035]/g, "'")
    ];
    for (const attempt of attempts) {
      try {
        const value = JSON.parse(attempt);
        if (value && typeof value === 'object' && !Array.isArray(value)) return value;
      } catch { /* try the next repair */ }
    }
  }
  return { _parseError: true, raw: String(raw ?? '') };
}

window.Ollama = {
  getSettings,
  saveSettings,
  checkConnection,
  resolveModel,
  generate,
  generateInsights,
  generateAcademicInsights,
  generateRangeVibe,
  generateResearchThemes,
  setResearchProfile,
  generateSetAnalysis,
  generateResearchAngle,
  researchAnglePrompt,
  profileOrientation,
  parseJsonResponse,
  DEFAULTS: OLLAMA_DEFAULTS
};

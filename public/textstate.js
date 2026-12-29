// KeeperText: does an article have its text saved? One answer for the whole
// app — the reader notice, Summarize, Research angle, the Claude exports and
// the server (src/textstate.js re-exports this file, so the Worker and the
// browser can never disagree).
//
// "No text" means: no content, content with no words in it, or a stand-in
// saved when extraction failed — fetcher.js buildFallback() ("Content could
// not be fetched (site blocked access)") or a paywall / bot-check page that
// Readability kept as if it were the article.
//
// Plain script that sets a global (like tagtools.js); no DOM needed, so it
// runs in Workers and in Node tests too.

(function (root) {
  // Exactly what fetcher.js buildFallback() stores.
  const FETCH_FAILED = /^\s*Content could not be fetched \(site blocked access\)/i;
  // Stand-ins that only count when they are (nearly) all there is: a real
  // article may well mention "subscribe" or "access denied".
  const STUB_MAX_CHARS = 600;
  const STUB_PATTERNS = [
    /content (is )?unavailable/i,
    /could not be (fetched|loaded|retrieved)/i,
    /blocked by (the )?site/i,
    /subscribe (now )?to (continue|keep) reading/i,
    /(this|the) (article|content|story) is (only )?(available|reserved) (to|for) (subscribers|members)/i,
    /(enable|turn on) javascript/i,
    /verify (that )?you are (a )?human|are you a robot|access denied|checking your browser/i
  ];

  // Markup → words. Regex only (no DOMParser), so it works in the Worker.
  function plainText(html) {
    return String(html || '')
      .replace(/<(script|style|noscript)[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<[^>]*>/g, ' ')
      .replace(/&nbsp;|&#160;/gi, ' ')
      .replace(/&[a-z#0-9]+;/gi, 'x')
      .replace(/\s+/g, ' ')
      .trim();
  }

  // True when the article's own text (articles.content) was saved.
  function hasFullText(article) {
    const text = plainText(article && article.content);
    if (!text) return false;
    if (FETCH_FAILED.test(text)) return false;
    if (text.length <= STUB_MAX_CHARS && STUB_PATTERNS.some(re => re.test(text))) return false;
    return true;
  }

  // --- Partial extractions ---------------------------------------------------
  // Text was saved, but it looks like only part of the article: a teaser, a
  // lead paragraph above a paywall, or a page of headings and links that
  // Readability kept. The reader then offers "Paste the full text", and the
  // model features treat it like no text.
  //
  //  - fewer than PARTIAL_MIN_WORDS words in all, or
  //  - fewer than PARTIAL_MIN_PROSE_BLOCKS paragraphs of real prose (a block
  //    with at least PROSE_BLOCK_MIN_WORDS words outside headings and links)
  //    and under PARTIAL_PROSE_WORDS words of prose — so one long pasted
  //    paragraph still counts as full text, or
  //  - prose makes up under PARTIAL_PROSE_SHARE of the words (mostly
  //    headings and link lists).
  const PARTIAL_MIN_WORDS = 150;
  const PROSE_BLOCK_MIN_WORDS = 20;
  const PARTIAL_MIN_PROSE_BLOCKS = 3;
  const PARTIAL_PROSE_WORDS = 300;
  const PARTIAL_PROSE_SHARE = 0.4;

  function proseStats(html) {
    const source = String(html || '')
      .replace(/<(script|style|noscript)[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<(h[1-6])\b[\s\S]*?<\/\1>/gi, '\u0001')   // headings: not prose
      .replace(/<a\b[\s\S]*?<\/a>/gi, ' ')                  // link text: not prose
      .replace(/<\/(p|li|div|blockquote|section|article|pre|td|figcaption)>|<br\s*\/?>\s*<br\s*\/?>/gi, '\u0001');
    let blocks = 0;
    let words = 0;
    for (const part of source.split('\u0001')) {
      const n = countWords(plainText(part));
      if (n >= PROSE_BLOCK_MIN_WORDS) { blocks++; words += n; }
    }
    return { blocks, words };
  }

  // True when text was saved but seems to be only part of the article.
  function isPartialText(article) {
    if (!hasFullText(article)) return false;
    const total = countWords(plainText(article.content));
    if (total < PARTIAL_MIN_WORDS) return true;
    const prose = proseStats(article.content);
    if (prose.blocks < PARTIAL_MIN_PROSE_BLOCKS && prose.words < PARTIAL_PROSE_WORDS) return true;
    return prose.words < total * PARTIAL_PROSE_SHARE;
  }

  // 'full' | 'partial' | 'none' — what the reader and the exports say.
  function textState(article) {
    if (!hasFullText(article)) return 'none';
    return isPartialText(article) ? 'partial' : 'full';
  }

  // Something a model can read: the full text, or else a paper's abstract
  // (Zotero items often have only that). The excerpt never counts — for a
  // blocked site it is "content unavailable (blocked by site)". A partial
  // extraction counts as no text.
  function hasTextToAnalyse(article) {
    return textState(article) === 'full' || !!String((article && article.abstract) || '').trim();
  }

  // A stand-in excerpt (buildFallback's "… content unavailable (blocked by
  // site)") is not a summary of anything; callers drop it.
  function isPlaceholderExcerpt(excerpt) {
    const text = String(excerpt || '');
    return /content unavailable \(blocked by site\)/i.test(text);
  }

  // Pasted plain text → simple escaped paragraphs. Blank lines separate
  // paragraphs; if there are none, each line is one (text copied from a web
  // page often comes that way). Single line breaks inside a paragraph stay.
  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function pastedTextToHtml(text) {
    const clean = String(text || '').replace(/\r\n?/g, '\n').replace(/[ \t\u00a0]+\n/g, '\n').trim();
    if (!clean) return '';
    const blocks = /\n\s*\n/.test(clean) ? clean.split(/\n\s*\n+/) : clean.split('\n');
    return blocks
      .map(b => b.trim())
      .filter(Boolean)
      .map(b => `<p>${escapeHtml(b).replace(/\n/g, '<br>')}</p>`)
      .join('\n');
  }

  function countWords(text) {
    const t = String(text || '').trim();
    return t ? t.split(/\s+/).length : 0;
  }

  root.KeeperText = { hasFullText, hasTextToAnalyse, isPartialText, textState, isPlaceholderExcerpt, pastedTextToHtml, plainText, countWords, PARTIAL_MIN_WORDS };
})(typeof window !== 'undefined' ? window : globalThis);

// KeeperClaude: builds plain-text prompts to paste into Claude, and hands them
// over by share sheet (phones) or clipboard. No network calls at all — the
// reader carries the text to Claude themselves.
//
// Plain script that sets a global, so Node tests can load it (like tagtools.js).

(function (root) {
  // Generous: Claude reads long texts, but a share-sheet intent on Android
  // has a size limit, and nobody wants to paste a book.
  const ARTICLE_TEXT_MAX = 40000;
  // A set goes out as a file or a paste, not the share sheet, so it can be
  // much larger. Split across the articles (see shareBudget).
  const SET_TEXT_BUDGET = 250000;
  const SET_SUMMARY_MAX = 1200;
  const SET_TAKE_MAX = 3000;

  // Whether an article has text is decided in one place: textstate.js
  // (KeeperText.hasFullText), loaded before this file.
  const text = () => root.KeeperText;

  // Put first in a prompt for an article with no saved text, before the
  // instructions, so Claude cannot miss it.
  const NO_TEXT_NOTE = [
    'NOTE: The text of this article is not included — only its title,',
    'source and URL. Do not guess its contents. Either ask me to paste the',
    'text, or limit yourself to observations about the headline and the',
    'public story it belongs to, and say clearly that you are doing so.'
  ].join('\n');

  // Put first for an article whose saved text looks like only part of it
  // (KeeperText.isPartialText: a teaser, a lead above a paywall).
  const PARTIAL_TEXT_NOTE = [
    'NOTE: Only part of this article seems to have been saved — the text below',
    'is probably a teaser or the opening only. Do not treat it as the whole',
    'article; say where your reading depends on what is missing.'
  ].join('\n');

  // HTML → readable plain text, keeping paragraph breaks. DOMParser documents
  // are inert (no resource loads, no handlers), like htmlToText in ollama.js.
  function htmlToPlain(html) {
    const source = String(html || '');
    if (!/<[a-z!/]/i.test(source)) return source.trim();
    // Wrap fragments in a full document: some parsers (linkedom, in tests)
    // mis-nest a bare fragment. Browsers treat both the same.
    const wrapped = /<body[\s>]/i.test(source) ? source : `<!DOCTYPE html><html><body>${source}</body></html>`;
    const doc = new globalThis.DOMParser().parseFromString(wrapped, 'text/html');
    doc.querySelectorAll('script, style, noscript').forEach(el => el.remove());
    doc.querySelectorAll('p, div, li, h1, h2, h3, h4, h5, h6, blockquote, pre, tr, br').forEach(el => {
      el.append(doc.createTextNode('\n\n'));
    });
    return (doc.body ? doc.body.textContent : doc.textContent || '')
      .replace(/[ \t\u00a0]+/g, ' ')
      .replace(/ *\n */g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  // Cut at a paragraph or sentence boundary near `max`, never mid-word.
  function clip(text, max) {
    const total = text.length;
    if (total <= max) return { text, truncated: false, total };
    let cut = text.lastIndexOf('\n\n', max);
    if (cut < max * 0.8) cut = text.lastIndexOf('. ', max) + 1;
    if (cut < max * 0.8) cut = text.lastIndexOf(' ', max);
    if (cut <= 0) cut = max;
    return { text: text.slice(0, cut).trim(), truncated: true, total };
  }

  function isoDate(ms) {
    return ms ? new Date(ms).toISOString().slice(0, 10) : '';
  }

  function source(article) {
    return article.site_name || article.publication || '';
  }

  function realUrl(article) {
    return article.url && !String(article.url).startsWith('keeper://') ? article.url : '';
  }

  // The article's own text: full content, else the abstract (papers).
  // kind is '' when nothing real was saved; partial is true for text that
  // seems to be only part of the article.
  function savedText(article) {
    const state = text().textState(article);
    if (state === 'partial') return { text: htmlToPlain(article.content), kind: 'Partial text (only part of the article was saved)', partial: true };
    if (state === 'full') return { text: htmlToPlain(article.content), kind: 'Full text' };
    const abstract = String(article.abstract || '').trim();
    if (abstract) return { text: abstract, kind: 'Abstract (no full text saved)' };
    return { text: '', kind: '' };
  }

  // Split a character budget evenly, handing what short texts leave unused
  // to the longer ones (so no budget is wasted on padding).
  function shareBudget(lengths, budget) {
    const caps = new Array(lengths.length).fill(0);
    const order = lengths.map((len, i) => i).sort((a, b) => lengths[a] - lengths[b]);
    let left = budget;
    order.forEach((i, k) => {
      const share = Math.floor(left / (order.length - k));
      caps[i] = Math.min(lengths[i], share);
      left -= caps[i];
    });
    return caps;
  }

  // One article. `instructions` is the Research angle prompt in prose mode
  // (Ollama.researchAnglePrompt(profile, 'prose')), which already carries the
  // profile as orientation.
  // With no saved text, NO_TEXT_NOTE goes first and no "text" section
  // follows — not even the excerpt, which for a blocked site is a stand-in
  // ("content unavailable (blocked by site)"), not part of the article.
  function articlePrompt(article, instructions) {
    const { text: body, kind, partial } = savedText(article);
    const clipped = clip(body, ARTICLE_TEXT_MAX);
    const lines = [
      ...(body ? [] : [NO_TEXT_NOTE, '']),
      ...(partial ? [PARTIAL_TEXT_NOTE, ''] : []),
      instructions.trim(),
      '',
      '---',
      `Title: ${article.title || ''}`
    ];
    if (source(article)) lines.push(`Source: ${source(article)}`);
    if (article.author || article.authors) lines.push(`Author: ${article.author || article.authors}`);
    if (realUrl(article)) lines.push(`URL: ${realUrl(article)}`);
    if (article.published_at) lines.push(`Published: ${isoDate(article.published_at)}`);
    if (article.created_at) lines.push(`Saved: ${isoDate(article.created_at)}`);
    if (article.note) {
      lines.push('', "My take (the reader's own note, not part of the text):", article.note.trim());
    }
    if (!body) {
      lines.push('', 'Text: not included (no text was saved for this article).');
      return lines.join('\n');
    }
    lines.push('', `${kind}:`);
    if (clipped.truncated) {
      lines.push(`[The text is long: only the first ${clipped.text.length.toLocaleString('en')} of ${clipped.total.toLocaleString('en')} characters are included below.]`);
    }
    lines.push('', clipped.text);
    if (clipped.truncated) lines.push('', '[…text truncated here]');
    return lines.join('\n');
  }

  // A set of articles (a tag or a selection), as one corpus: for each, its
  // URL, summary (if any), my take and the full text. Texts share a budget of
  // SET_TEXT_BUDGET characters; long ones are clipped at a paragraph boundary
  // and the prompt names them. Articles need content/abstract/url, i.e.
  // GET /api/articles/set?full=1. `orientation` is the profile block from
  // Ollama (or '' with no profile).
  function setPrompt(articles, { label = '', orientation = '', budget = SET_TEXT_BUDGET } = {}) {
    const anyTake = articles.some(a => a.note);
    const texts = articles.map(savedText);
    const caps = shareBudget(texts.map(t => t.text.length), budget);
    const clipped = texts.map((t, i) => clip(t.text, caps[i]));
    const shortened = clipped.map((c, i) => (c.truncated ? `[${i + 1}]` : null)).filter(Boolean);
    const missing = texts.map((t, i) => (t.text ? null : `[${i + 1}] ${articles[i].title || ''}`.trim())).filter(Boolean);
    const partials = texts.map((t, i) => (t.partial ? `[${i + 1}]` : null)).filter(Boolean);

    const notes = [
      'Each text comes with its URL, the AI summary when there is one, the',
      "reader's own take when there is one, and then the text itself.",
      shortened.length
        ? `To fit, these texts were shortened (cut at a paragraph boundary; each is marked): ${shortened.join(', ')}.`
        : 'All texts are complete.',
      missing.length
        ? [
            `NO TEXT for ${missing.length === 1 ? 'this article' : `these ${missing.length} articles`} — only title, source and URL (and the`,
            'AI summary, if one is shown). Do not guess their contents; say so where',
            'you rely on a headline alone:',
            ...missing.map(m => '- ' + m)
          ].join('\n')
        : '',
      partials.length
        ? `PARTIAL TEXT: only part of ${partials.length === 1 ? 'this article was' : 'these articles were'} saved, so do not treat ${partials.length === 1 ? 'it' : 'them'} as complete: ${partials.join(', ')}.`
        : '',
      'Articles are in order of publication where the date is known, else of saving.'
    ].filter(Boolean).join('\n');

    const head = `You are a sharp, curious social scientist reading the set of texts below${label ? ` (${label})` : ''},
which a reader saved over time. Read them together, as a corpus.
Offer a few abductive observations: patterns across them, tensions between
them, and things that are surprising, odd, under-explained or telling about
the social world — anomalies rather than confirmations.
Treat the texts themselves as social artifacts, not just reports: who is
telling these stories, to whom, in what genres, and why now? Do not take their
claims at face value.${anyTake ? `
Where the reader added their own take, say where the texts support,
challenge or complicate it.` : ''}
Then pose a few open research questions, phrased as a sociologist would —
about actors, practices, meanings, institutions, power, or the circulation of
stories — not as engineering, policy or ethics fixes.
${orientation ? orientation.trim() + '\n' : ''}Refer to texts by their number, like [3]. Prefer the specific and unexpected.
Write readable prose, not JSON. Answer in the language of the texts.

${notes}`;

    const items = articles.map((a, i) => {
      const lines = [`## [${i + 1}] ${a.title || ''}`];
      const meta = [
        source(a),
        a.published_at ? `published ${isoDate(a.published_at)}` : 'published: unknown',
        isoDate(a.created_at) && `saved ${isoDate(a.created_at)}`
      ].filter(Boolean).join(' · ');
      if (meta) lines.push(meta);
      if (realUrl(a)) lines.push(`URL: ${realUrl(a)}`);
      const summary = String(a.insight_summary || '').trim();
      if (summary) {
        const c = clip(summary, SET_SUMMARY_MAX);
        lines.push('', 'Summary: ' + c.text + (c.truncated ? ' […]' : ''));
      }
      if (a.note) {
        const c = clip(a.note.trim(), SET_TAKE_MAX);
        lines.push('', 'My take: ' + c.text + (c.truncated ? ' […]' : ''));
      }
      const t = texts[i], c = clipped[i];
      if (!t.text) {
        lines.push('', `Text: not included — no text was saved${realUrl(a) ? ' (only the URL)' : ''}. Do not guess its contents.`);
      } else {
        lines.push('', `${t.kind}${c.truncated ? ` (shortened: first ${c.text.length.toLocaleString('en')} of ${c.total.toLocaleString('en')} characters)` : ''}:`, '', c.text);
        if (c.truncated) lines.push('', '[…text shortened here]');
      }
      return lines.join('\n');
    });
    return `${head}\n\n---\n\n${items.join('\n\n---\n\n')}\n`;
  }

  // Hand the prompt over: the share sheet on touch devices that have one
  // (Android → the Claude app), otherwise the clipboard. Resolves to
  // 'shared', 'copied', 'cancelled' or 'failed'.
  // share: false skips the share sheet (sets: too long for an Android intent).
  async function deliver(text, { share = true } = {}) {
    const nav = globalThis.navigator || {};
    const touch = globalThis.matchMedia && globalThis.matchMedia('(pointer: coarse)').matches;
    if (share && touch && typeof nav.share === 'function') {
      try {
        await nav.share({ text });
        return 'shared';
      } catch (error) {
        if (error && error.name === 'AbortError') return 'cancelled';
        // Too long for the share intent, or not allowed: fall back.
      }
    }
    try {
      await nav.clipboard.writeText(text);
      return 'copied';
    } catch {
      // Older or restricted browsers: a hidden textarea and execCommand.
      try {
        const doc = globalThis.document;
        const ta = doc.createElement('textarea');
        ta.value = text;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        doc.body.appendChild(ta);
        ta.select();
        const ok = doc.execCommand('copy');
        ta.remove();
        return ok ? 'copied' : 'failed';
      } catch {
        return 'failed';
      }
    }
  }

  // A file name from the set's label: letters in any script, digits, dashes.
  function fileName(label, now = Date.now()) {
    const slug = String(label || 'set')
      .replace(/[^\p{L}\p{N}]+/gu, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60) || 'set';
    return `keeper-${slug}-${isoDate(now)}.md`;
  }

  // Save the prompt as a Markdown file to attach in Claude. Created locally
  // from a Blob; nothing is uploaded.
  function download(text, label) {
    const doc = globalThis.document;
    const blob = new Blob([text], { type: 'text/markdown;charset=utf-8' });
    const href = URL.createObjectURL(blob);
    const a = doc.createElement('a');
    a.href = href;
    a.download = fileName(label);
    doc.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(href), 10000);
    return a.download;
  }

  root.KeeperClaude = { NO_TEXT_NOTE, PARTIAL_TEXT_NOTE, savedText, articlePrompt, setPrompt, deliver, download, fileName, htmlToPlain, clip, shareBudget, ARTICLE_TEXT_MAX, SET_TEXT_BUDGET };
})(typeof window !== 'undefined' ? window : globalThis);

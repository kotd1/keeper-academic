// KeeperClaude: builds plain-text prompts to paste into Claude, and hands them
// over by share sheet (phones) or clipboard. No network calls at all — the
// reader carries the text to Claude themselves.
//
// Plain script that sets a global, so Node tests can load it (like tagtools.js).

(function (root) {
  // Generous: Claude reads long texts, but a share-sheet intent on Android
  // has a size limit, and nobody wants to paste a book.
  const ARTICLE_TEXT_MAX = 40000;
  const SET_SUMMARY_MAX = 1200;
  const SET_TAKE_MAX = 1500;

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

  // One article. `instructions` is the Research angle prompt in prose mode
  // (Ollama.researchAnglePrompt(profile, 'prose')), which already carries the
  // profile as orientation.
  function articlePrompt(article, instructions) {
    let body = htmlToPlain(article.content);
    let kind = 'Full text';
    if (!body) {
      body = String(article.abstract || article.excerpt || '').trim();
      kind = article.abstract ? 'Abstract (no full text saved)' : 'Excerpt (no full text saved)';
    }
    const clipped = clip(body, ARTICLE_TEXT_MAX);
    const lines = [
      instructions.trim(),
      '',
      '---',
      `Title: ${article.title || ''}`
    ];
    if (source(article)) lines.push(`Source: ${source(article)}`);
    if (article.author || article.authors) lines.push(`Author: ${article.author || article.authors}`);
    if (article.url && !String(article.url).startsWith('keeper://')) lines.push(`URL: ${article.url}`);
    if (article.created_at) lines.push(`Saved: ${isoDate(article.created_at)}`);
    if (article.note) {
      lines.push('', "My take (the reader's own note, not part of the text):", article.note.trim());
    }
    lines.push('', `${kind}:`);
    if (clipped.truncated) {
      lines.push(`[The text is long: only the first ${clipped.text.length.toLocaleString('en')} of ${clipped.total.toLocaleString('en')} characters are included below.]`);
    }
    lines.push('', clipped.text || '(no text saved)');
    if (clipped.truncated) lines.push('', '[…text truncated here]');
    return lines.join('\n');
  }

  // A set of articles (a tag or a selection): summaries or excerpts and my
  // takes, never full texts. `orientation` is the profile block from
  // Ollama (or '' with no profile).
  function setPrompt(articles, { label = '', orientation = '' } = {}) {
    const anyTake = articles.some(a => a.note);
    const head = `You are a sharp, curious social scientist reading the set of texts below${label ? ` (${label})` : ''},
which a reader saved over time. Read them together, as a corpus.
Offer a few abductive observations: patterns across them, tensions between
them, and things that are surprising, odd, under-explained or telling about
the social world — anomalies rather than confirmations.
Treat the texts themselves as social artefacts, not just reports: who is
telling these stories, to whom, in what genres, and why now? Do not take their
claims at face value.${anyTake ? `
Where the reader added their own take, say where the texts support,
challenge or complicate it.` : ''}
Then pose a few open research questions, phrased as a sociologist would —
about actors, practices, meanings, institutions, power, or the circulation of
stories — not as engineering, policy or ethics fixes.
${orientation ? orientation.trim() + '\n' : ''}Refer to texts by their number, like [3]. Prefer the specific and unexpected.
Write readable prose, not JSON. Answer in the language of the texts.

Each text is given by its summary (or excerpt, when there is no summary), cut
to about ${SET_SUMMARY_MAX} characters; full texts are not included.`;

    const items = articles.map((a, i) => {
      const lines = [`[${i + 1}] ${a.title || ''}`];
      const meta = [source(a), isoDate(a.created_at)].filter(Boolean).join(' · ');
      if (meta) lines.push(meta);
      const summary = String(a.insight_summary || a.excerpt || '').trim();
      if (summary) {
        const c = clip(summary, SET_SUMMARY_MAX);
        lines.push((a.insight_summary ? 'Summary: ' : 'Excerpt: ') + c.text + (c.truncated ? ' […]' : ''));
      }
      if (a.note) {
        const c = clip(a.note.trim(), SET_TAKE_MAX);
        lines.push('My take: ' + c.text + (c.truncated ? ' […]' : ''));
      }
      return lines.join('\n');
    });
    return `${head}\n\n---\n\n${items.join('\n\n')}`;
  }

  // Hand the prompt over: the share sheet on touch devices that have one
  // (Android → the Claude app), otherwise the clipboard. Resolves to
  // 'shared', 'copied', 'cancelled' or 'failed'.
  async function deliver(text) {
    const nav = globalThis.navigator || {};
    const touch = globalThis.matchMedia && globalThis.matchMedia('(pointer: coarse)').matches;
    if (touch && typeof nav.share === 'function') {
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

  root.KeeperClaude = { articlePrompt, setPrompt, deliver, htmlToPlain, clip, ARTICLE_TEXT_MAX, SET_SUMMARY_MAX };
})(typeof window !== 'undefined' ? window : globalThis);

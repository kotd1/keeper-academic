// KeeperTitles: telling a real article title from a placeholder, for the
// whole app. The server (src/titles.js re-exports this file) uses it to pick
// a title when a site blocks the fetch; the browser uses it to show "Add
// title" on cards whose title is missing.
//
// Blocked sites (Haaretz, TheMarker…) end their URLs in IDs such as
// 0000019d-fe4d-df19-af9d-fff697c00000; title-casing that slug gave titles
// like "0000019d Fe4d Df19 Af9d Fff697c00000". Now:
//   - titleFromUrl() skips ID-like segments and section names, and falls
//     back to the site name, reporting the title as missing;
//   - cleanTitleHint() tidies the title the share sheet, bookmarklet or
//     extension sent ("Headline - הארץ" → "Headline");
//   - isMissingTitle() is the one test for "this article has no real title"
//     (a convention, not a column, so old rows are covered too).
//
// Plain script that sets a global (like textstate.js); no DOM needed.

(function (root) {
  'use strict';

  const TITLE_MAX = 300;
  // Path segments that name a section or a page type, never an article.
  const STOP_SEGMENTS = new Set([
    'article', 'articles', 'story', 'stories', 'news', 'amp', 'index',
    'premium', 'highlight', 'post', 'posts', 'item', 'items', 'p', 'a',
    'ty-article', 'ty-article-magazine', 'ty-article-opinion', 'ty-article-live',
    'opinion', 'magazine', 'home', 'default', 'content', 'view', 'read'
  ]);
  // Titles of bot-check / error pages that are not the article's title.
  const NON_TITLES = /^(untitled|just a moment\b|attention required\b|access denied\b|are you a robot\b|robot check\b|security check\b|403\b|404\b|forbidden\b|page not found\b|error\b)/i;

  function decode(segment) {
    try { return decodeURIComponent(segment); } catch { return segment; }
  }

  function tokensOf(text) {
    return String(text).split(/[-_.+~\s,:;!?'"()\[\]]+/).filter(Boolean);
  }

  // A token that is an identifier rather than a word: all digits, or hex
  // with at least one digit (0000019d, fe4d is not caught alone, but its
  // neighbours carry the segment over the threshold below).
  function isIdToken(token) {
    if (/^\d+$/.test(token)) return true;
    return /^[0-9a-f]+$/i.test(token) && /\d/.test(token) && token.length >= 4;
  }

  function isWord(token) {
    return /^\p{L}{3,}$/u.test(token);
  }

  // Is this path segment (or a title made from one) an ID rather than words?
  // Yes when it has no letters-only word of 3+ characters, or when most of
  // its characters sit in ID tokens (UUIDs, long hex, long numbers). Hex-only
  // words like "fe4d" or "af9d" around a UUID's digit tokens are counted as
  // ID too when the segment is mostly hex.
  function isIdLike(segment) {
    const text = stripUuids(decode(String(segment || '')).replace(/\.(html?|php|aspx?)$/i, ''));
    const tokens = tokensOf(text);
    if (!tokens.length) return true;
    if (!tokens.some(isWord)) return true;
    const total = tokens.reduce((n, t) => n + t.length, 0);
    const idChars = tokens.filter(isIdToken).reduce((n, t) => n + t.length, 0);
    if (idChars / total >= 0.6) return true;
    // Hex runs split some other way (a1b2-c3d4-eeff-…): every token hex,
    // at least one digit, and long enough not to be "added a bed 2".
    return tokens.every(t => /^[0-9a-f]+$/i.test(t)) && /\d/.test(text) && total >= 12;
  }

  // A UUID is an ID even when some of its groups happen to be letters only
  // (0000019d-aaaa-bbbb-…). Dashes or spaces between groups: an older
  // buildFallback() turned the dashes into spaces when it made the title.
  const UUID = /[0-9a-f]{8}[-\s][0-9a-f]{4}[-\s][0-9a-f]{4}[-\s][0-9a-f]{4}[-\s][0-9a-f]{12}/gi;
  function stripUuids(text) {
    return text.replace(UUID, ' 0 ');
  }

  function titleCase(words) {
    return words.map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
  }

  // Words of a segment that can stand as a title, or '' if it cannot.
  // `minWords`: the last segment may be a one-word slug; earlier ones need
  // two words, so section names ("politics", "technation") are skipped.
  function slugTitle(segment, minWords) {
    const text = stripUuids(decode(segment).replace(/\.(html?|php|aspx?)$/i, ''));
    if (STOP_SEGMENTS.has(text.toLowerCase().replace(/^\./, ''))) return '';
    if (isIdLike(text)) return '';
    const words = tokensOf(text).filter(t => !isIdToken(t));
    if (words.filter(isWord).length < minWords) return '';
    return titleCase(words);
  }

  function siteNameOf(url) {
    try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; }
  }

  // A title from the URL alone: the last word-like path segment, else the
  // site name with `missing: true`.
  function titleFromUrl(url) {
    let parts = [];
    try { parts = new URL(url).pathname.split('/').filter(Boolean); } catch { /* not a URL */ }
    for (let i = parts.length - 1; i >= 0; i--) {
      const title = slugTitle(parts[i], i === parts.length - 1 ? 1 : 2);
      if (title) return { title: title.slice(0, TITLE_MAX), missing: false };
    }
    return { title: siteNameOf(url) || 'Untitled', missing: true };
  }

  // The title a share sheet, bookmarklet or extension sent, tidied: URLs
  // removed, whitespace collapsed, one trailing site name dropped
  // ("Headline - הארץ", "Headline | TheMarker"). '' if nothing usable is left.
  function cleanTitleHint(hint) {
    if (typeof hint !== 'string') return '';
    let text = hint.replace(/https?:\/\/\S+/gi, ' ').replace(/\s+/g, ' ').trim();
    // A suffix is short (≤ 4 words, ≤ 30 chars) after " - ", " | ", " – ",
    // " — ", " · " or " :: ", and something longer must remain before it.
    const m = text.match(/^(.*\S)\s+(?:[-|–—·]|::)\s+([^-|–—·]{1,30})$/u);
    if (m && m[2].trim().split(/\s+/).length <= 4 && m[1].length >= 8) text = m[1].trim();
    text = text.replace(/^[\s\-|–—·:]+|[\s\-|–—·:]+$/gu, '');
    if (text.length < 3 || isMissingTitle({ title: text })) return '';
    return text.slice(0, TITLE_MAX);
  }

  // Does this article lack a real title? Empty, "Untitled", a bot-check page
  // title, just the site's name, or an ID made into words by an older
  // version of buildFallback().
  function isMissingTitle(article) {
    const title = String((article && article.title) || '').trim();
    if (!title) return true;
    if (NON_TITLES.test(title)) return true;
    const lower = title.toLowerCase().replace(/^www\./, '');
    const site = String((article && article.site_name) || '').toLowerCase().replace(/^www\./, '');
    const host = article && article.url ? siteNameOf(article.url).toLowerCase() : '';
    if ((site && lower === site) || (host && lower === host)) return true;
    return isIdLike(title);
  }

  root.KeeperTitles = { isIdLike, titleFromUrl, cleanTitleHint, isMissingTitle, TITLE_MAX };
})(typeof globalThis !== 'undefined' ? globalThis : window);

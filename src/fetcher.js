// Article content extraction for Cloudflare Workers
// Uses linkedom (lightweight DOM) instead of jsdom (Node.js only)

import { parseHTML } from 'linkedom';
import { Readability } from '@mozilla/readability';
import { isPublicHttpUrl, safeFetch } from './urlguard.js';
import { escapeHtml } from './html.js';
import { titleFromUrl } from './titles.js';
import { extractPublishedAt, readTextLimited } from './published.js';

const FETCH_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.5'
};

// Metadata only, for the publication-date backfill: the page's date in ms,
// or null (blocked, failed, or no date). Never throws. Reads at most ~1.5 MB.
export async function fetchPublishedAt(url, { timeoutMs = 8000 } = {}) {
  if (!isPublicHttpUrl(url)) return null;
  try {
    const signal = typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(timeoutMs) : undefined;
    const response = await safeFetch(url, { headers: FETCH_HEADERS, signal });
    if (!response.ok) return null;
    return extractPublishedAt(await readTextLimited(response));
  } catch {
    return null;
  }
}

export async function fetchArticle(url) {
  if (!isPublicHttpUrl(url)) {
    return buildFallback(url);
  }

  let response;
  try {
    // safeFetch, not fetch: it re-checks every redirect hop, so a public host
    // cannot bounce us into the private range.
    response = await safeFetch(url, { headers: FETCH_HEADERS });
  } catch (fetchErr) {
    // Network error - save with metadata only
    return buildFallback(url);
  }

  if (!response.ok) {
    // 403, 451, etc. - save with whatever metadata we can extract from the URL
    return buildFallback(url);
  }

  const html = await response.text();
  // Read before Readability, which rewrites the document.
  const publishedAt = extractPublishedAt(html);
  const { document } = parseHTML(html);

  // Set documentURI for Readability (it uses this to resolve relative URLs)
  Object.defineProperty(document, 'documentURI', { value: url });

  const reader = new Readability(document);
  const article = reader.parse();

  if (!article) {
    // Page loaded but Readability couldn't parse - extract what we can from <title> / meta
    const title = document.querySelector('title')?.textContent
      || document.querySelector('meta[property="og:title"]')?.getAttribute('content')
      || 'Untitled';
    const excerpt = document.querySelector('meta[property="og:description"]')?.getAttribute('content')
      || document.querySelector('meta[name="description"]')?.getAttribute('content')
      || '';
    const siteName = document.querySelector('meta[property="og:site_name"]')?.getAttribute('content')
      || new URL(url).hostname;
    return { url, title, content: '', excerpt, author: null, siteName, wordCount: 0, readingTime: 0, publishedAt };
  }

  const wordCount = article.textContent.trim().split(/\s+/).length;
  const readingTime = Math.ceil(wordCount / 200);

  return {
    url,
    title: article.title || 'Untitled',
    content: article.content,
    excerpt: article.excerpt || article.textContent.substring(0, 300) + '...',
    author: article.byline || null,
    siteName: article.siteName || new URL(url).hostname,
    wordCount,
    readingTime,
    publishedAt
  };
}

function buildFallback(url) {
  let parsed;
  try { parsed = new URL(url); } catch { parsed = null; }

  const hostname = parsed ? parsed.hostname : '';
  // A readable title from the URL path, skipping ID slugs (Haaretz-style
  // 0000019d-fe4d-…) and section names; else the site name. The save route
  // prefers the title the client sent (titleHint) whenever there is one.
  const { title } = titleFromUrl(url);

  // Only offer a clickable link for a public http(s) URL, and escape it. The
  // raw string reaches us straight from the client, so interpolating it into
  // markup unescaped stores an XSS payload in the DB.
  const link = isPublicHttpUrl(url)
    ? ` <a href="${escapeHtml(parsed.href)}" target="_blank" rel="noopener noreferrer">Open original article</a>`
    : '';

  return {
    url,
    title,
    content: `<p>Content could not be fetched (site blocked access).${link}</p>`,
    excerpt: `Saved from ${hostname || 'an unknown source'} - content unavailable (blocked by site)`,
    author: null,
    siteName: hostname,
    wordCount: 0,
    readingTime: 0
  };
}

// KeeperContentType: News, Social or Other, decided from an article's URL.
// The server (src/contenttype.js re-exports this file) sets
// articles.content_type with it on save and in the backfill; the browser
// uses the labels. A reader's override (content_type_manual = 1) is never
// re-classified.
//
// To extend: add a domain to SOCIAL_DOMAINS or OTHER_DOMAINS. A domain also
// matches its subdomains (m.facebook.com, en.reddit.com, x.substack.com).
// Everything that matches neither list is news.
//
// Plain script that sets a global (like titles.js); no DOM needed.

(function (root) {
  'use strict';

  const CONTENT_TYPES = ['news', 'social', 'other'];
  const LABELS = { news: 'News', social: 'Social', other: 'Other' };

  const SOCIAL_DOMAINS = [
    'facebook.com', 'fb.com', 'x.com', 'twitter.com', 'instagram.com',
    'threads.net', 'threads.com', 'linkedin.com', 'reddit.com', 'tiktok.com',
    'bsky.app', 't.me',
    // Mastodon: the big instances by name; any host starting with
    // mastodon. / mstdn. is caught by MASTODON_HOST below.
    'mastodon.social', 'mastodon.online', 'mas.to', 'fosstodon.org',
    'hachyderm.io', 'infosec.exchange', 'mstdn.social', 'sigmoid.social'
  ];
  const MASTODON_HOST = /(^|\.)(mastodon|mstdn)\./;

  const OTHER_DOMAINS = ['substack.com', 'medium.com', 'youtube.com', 'youtu.be'];

  function hostOf(url) {
    try {
      return new URL(String(url)).hostname.toLowerCase().replace(/\.$/, '');
    } catch {
      return '';
    }
  }

  function matches(host, domains) {
    return domains.some(d => host === d || host.endsWith('.' + d));
  }

  // 'news' | 'social' | 'other'. source 'vibe' or 'zotero', and any URL that
  // isn't http(s) (keeper://vibe/…, Zotero imports without a link), are other.
  function classify(url, source) {
    if (source === 'vibe' || source === 'zotero') return 'other';
    const text = String(url || '');
    if (!/^https?:\/\//i.test(text)) return 'other';
    const host = hostOf(text);
    if (!host) return 'other';
    if (matches(host, SOCIAL_DOMAINS) || MASTODON_HOST.test(host)) return 'social';
    if (matches(host, OTHER_DOMAINS)) return 'other';
    return 'news';
  }

  function isContentType(value) {
    return CONTENT_TYPES.includes(value);
  }

  root.KeeperContentType = {
    classify, isContentType, CONTENT_TYPES, LABELS, SOCIAL_DOMAINS, OTHER_DOMAINS
  };
})(typeof globalThis !== 'undefined' ? globalThis : window);

-- When the article was published (ms since epoch), as opposed to when it was
-- saved (created_at). published_source: 'extracted' (from the page's
-- metadata, src/published.js) or 'manual' (entered in the reader); a manual
-- date is never overwritten by extraction.
ALTER TABLE articles ADD COLUMN published_at INTEGER;
ALTER TABLE articles ADD COLUMN published_source TEXT;
-- The one-time metadata backfill (POST /api/articles/published-backfill)
-- marks each article it tried, found or not, so it never fetches it again.
-- New saves are marked at save time.
ALTER TABLE articles ADD COLUMN published_checked_at INTEGER;
CREATE INDEX IF NOT EXISTS idx_articles_published_at ON articles(published_at);

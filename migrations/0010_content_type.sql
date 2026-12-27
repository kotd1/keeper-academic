-- News, Social or Other, set from the URL's domain on save
-- (public/contenttype.js). NULL = not classified yet: the existing rows are
-- backfilled by the Worker (POST /api/articles/classify, called by the app on
-- start), so the domain list stays in one place instead of being copied here.
ALTER TABLE articles ADD COLUMN content_type TEXT;
-- 1 = the reader chose the type in the reader; never re-classified.
ALTER TABLE articles ADD COLUMN content_type_manual INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS idx_articles_content_type ON articles(content_type);

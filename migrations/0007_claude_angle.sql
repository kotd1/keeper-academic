-- Claude's angle: a research angle you got from Claude (via the "Research
-- angle in Claude" export) and pasted back.
--
-- Kept apart from `note` on purpose: it is not your take, so it is never sent
-- to the local model as "my take". It is searchable like the note.

ALTER TABLE articles ADD COLUMN claude_angle TEXT;
ALTER TABLE articles ADD COLUMN claude_angle_updated_at INTEGER;

-- FTS5 tables cannot gain a column, so recreate the index with claude_angle
-- added and rebuild it from `articles` (external content), as 0005 did.
DROP TABLE IF EXISTS articles_fts;

CREATE VIRTUAL TABLE IF NOT EXISTS articles_fts USING fts5(
  title, content, excerpt, author, site_name, note, claude_angle,
  content='articles',
  content_rowid='id'
);

INSERT INTO articles_fts(articles_fts) VALUES('rebuild');

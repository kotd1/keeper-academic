-- Where an article's text came from: 'extracted' (fetched from the site, a
-- Zotero full text or an uploaded PDF) or 'pasted' (the reader pasted it in,
-- usually because the site blocked the fetch). NULL means no text was saved.
ALTER TABLE articles ADD COLUMN text_source TEXT;

-- Existing articles with real content were all extracted. The fetch-failed
-- stand-in from fetcher.js buildFallback() is not text.
UPDATE articles SET text_source = 'extracted'
 WHERE content IS NOT NULL AND TRIM(content) != ''
   -- (a prefix compare: D1 refuses LIKE patterns this long)
   AND substr(content, 1, 54) != '<p>Content could not be fetched (site blocked access).';

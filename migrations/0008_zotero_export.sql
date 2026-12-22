-- Send to Zotero: the key of the child note Keeper wrote for an article.
--
-- `zotero_key` (0003) already holds the Zotero item; an exported article gets
-- it too, so a later export adds the item to the new collection instead of
-- creating a duplicate. This column lets that export replace Keeper's own
-- note rather than append a second one, without touching notes the user
-- wrote in Zotero.

ALTER TABLE articles ADD COLUMN zotero_note_key TEXT;

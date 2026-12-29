// D1 database operations for Keeper
// All operations are async (unlike the better-sqlite3 original)
// FTS sync is manual since D1 doesn't support triggers

import { hasFullText, hasTextToAnalyse, textState, isPlaceholderExcerpt, pastedTextToHtml, plainText, countWords } from './textstate.js';
import { classify as classifyContentType } from './contenttype.js';

// Columns returned by list/search. Deliberately excludes `content` (the full
// article body, often tens of KB) and `authors` (a JSON creators blob the UI
// never reads) — the list endpoints were shipping the entire library's body
// text on every page load and every filter click. The reader re-fetches the
// single article by id when it needs the body.
const LIST_COLUMNS = [
  'a.id', 'a.url', 'a.title', 'a.excerpt', 'a.author', 'a.site_name',
  'a.word_count', 'a.reading_time', 'a.favorite',
  'a.created_at', 'a.updated_at', 'a.source', 'a.zotero_key', 'a.doi',
  'a.item_type', 'a.publication', 'a.abstract', 'a.reading_status',
  'a.reading_status_updated_at', 'a.note', 'a.note_updated_at', 'a.text_source',
  'a.content_type', 'a.published_at', 'a.published_source'
].join(', ');

// List order: the sort control (saved / published, newest / oldest).
// Articles without a publication date go last when sorting by it.
export const SORTS = {
  saved_desc: 'a.created_at DESC',
  saved_asc: 'a.created_at ASC',
  published_desc: '(a.published_at IS NULL), a.published_at DESC, a.created_at DESC',
  published_asc: '(a.published_at IS NULL), a.published_at ASC, a.created_at ASC'
};

// Publication-date backfill: articles re-fetched (metadata only) per call.
// Few, since each is a subrequest (more with redirects) and a slow page.
export const PUBLISHED_BACKFILL_BATCH = 5;

// Backfill: rows classified per call to POST /api/articles/classify.
export const CLASSIFY_BATCH = 500;

// Text pasted into an article whose site blocked the fetch. Generous: a long
// feature runs to 100k characters; this only stops a runaway paste.
export const PASTED_TEXT_MAX_LENGTH = 500000;

// Notes are a few sentences of your own; cap them so a pasted article body
// can't end up stored (and sent to the model) as a "note".
export const NOTE_MAX_LENGTH = 10000;

// Normalize a note from the client: trimmed text, or null for "no note".
export function cleanNote(note, max = NOTE_MAX_LENGTH) {
  if (note === undefined || note === null) return null;
  const text = String(note).replace(/\r\n/g, '\n').trim();
  if (!text) return null;
  return text.slice(0, max);
}

// Claude's angle: text pasted back from Claude. Longer than a note, since it
// is a full answer. Never sent to the local model as the reader's take.
export const CLAUDE_ANGLE_MAX_LENGTH = 20000;

// An article is "done" — out of My list, in the Done view — when its reading
// status says so. This replaced a separate `archived` flag (migration 0004),
// which tracked the same thing independently and could disagree with it.
// `reading_status` can be NULL on rows written before migration 0003's
// default applied, so NULL counts as unread.
export const DONE_STATUSES = ['read', 'reviewed'];
// Every reading status an article can have.
export const READING_STATUSES = ['unread', 'reading', 'read', 'reviewed'];
const DONE_SQL = `COALESCE(a.reading_status, 'unread') IN (${DONE_STATUSES.map(s => `'${s}'`).join(', ')})`;
// Web articles the publication-date backfill has not looked at yet.
const PUBLISHED_PENDING_SQL = `a.published_checked_at IS NULL AND a.published_at IS NULL AND COALESCE(a.source, 'web') = 'web' AND a.url LIKE 'http%'`;

// --- FTS5 sync helpers ---
//
// `articles_fts` is an EXTERNAL-CONTENT table (content='articles'), which makes
// ordering critical: DELETE FROM articles_fts reads the current row out of
// `articles` to work out which terms to remove. So the delete has to happen
// while the OLD values are still in place. Deleting after an UPDATE removes the
// terms of the NEW text and orphans the old ones, and the index then keeps
// matching text that no longer exists — drifting further with every edit.
//
// Every mutation path therefore goes: removeFts -> write -> insertFts.

async function removeFts(db, id) {
  await db.prepare('DELETE FROM articles_fts WHERE rowid = ?').bind(id).run();
}

async function insertFts(db, id) {
  const row = await db.prepare(
    'SELECT title, content, excerpt, author, site_name, note, claude_angle FROM articles WHERE id = ?'
  ).bind(id).first();
  if (!row) return;
  await db.prepare(
    `INSERT INTO articles_fts(rowid, title, content, excerpt, author, site_name, note, claude_angle)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(id, row.title, row.content, row.excerpt, row.author, row.site_name, row.note ?? null, row.claude_angle ?? null).run();
}

// Turn free-text input into a valid FTS5 MATCH expression.
//
// Raw user input was passed straight to MATCH, so a stray double quote or a
// bare AND/OR/NEAR threw inside SQLite and surfaced as a 500. Quoting each term
// as a literal and ANDing them keeps multi-word searches behaving the way they
// did while making any input syntactically valid.
export function toFtsQuery(input) {
  const terms = String(input || '')
    .split(/\s+/)
    .filter(Boolean)
    .map(term => `"${term.replace(/"/g, '""')}"`);
  return terms.length ? terms.join(' AND ') : null;
}

export function createArticleDb(db) {
  return {
    async create(article) {
      const now = Date.now();
      const note = cleanNote(article.note);
      const result = await db.prepare(
        `INSERT INTO articles (url, title, content, excerpt, author, site_name, word_count, reading_time,
         source, zotero_key, doi, authors, item_type, publication, abstract, reading_status,
         reading_status_updated_at, note, note_updated_at, text_source, content_type,
         published_at, published_source, published_checked_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(
        article.url,
        article.title,
        // D1 (and node:sqlite before Node 26) rejects undefined, so every
        // optional field is bound as null when it is missing.
        article.content ?? null,
        article.excerpt ?? null,
        article.author ?? null,
        article.siteName ?? null,
        article.wordCount || 0,
        article.readingTime || 0,
        article.source || 'web',
        article.zoteroKey ?? null,
        article.doi ?? null,
        article.authors ?? null,
        article.itemType ?? null,
        article.publication ?? null,
        article.abstract ?? null,
        article.readingStatus || 'unread',
        // Saved straight to a status ("Already read"): it was set now.
        article.readingStatus ? now : null,
        note,
        note ? now : null,
        hasFullText(article) ? (article.textSource || 'extracted') : null,
        classifyContentType(article.url, article.source || 'web'),
        article.publishedAt ?? null,
        article.publishedAt ? (article.publishedSource || 'extracted') : null,
        // Looked for at save time (found or not): the backfill skips it.
        now,
        now,
        now
      ).run();

      const articleId = result.meta.last_row_id;

      // Manual FTS sync (replaces INSERT trigger)
      await insertFts(db, articleId);

      return articleId;
    },

    async findById(id) {
      return await db.prepare(
        `SELECT a.*, GROUP_CONCAT(t.name) as tags
         FROM articles a
         LEFT JOIN article_tags at ON a.id = at.article_id
         LEFT JOIN tags t ON at.tag_id = t.id
         WHERE a.id = ?
         GROUP BY a.id`
      ).bind(id).first();
    },

    async findByUrl(url) {
      return await db.prepare('SELECT * FROM articles WHERE url = ?').bind(url).first();
    },

    async findByZoteroKey(zoteroKey) {
      return await db.prepare('SELECT * FROM articles WHERE zotero_key = ?').bind(zoteroKey).first();
    },

    async list(filters = {}) {
      let query;
      const params = [];

      if (filters.tag) {
        query = `
          SELECT ${LIST_COLUMNS}, GROUP_CONCAT(t.name) as tags
          FROM articles a
          JOIN article_tags at ON a.id = at.article_id
          JOIN tags t ON at.tag_id = t.id
          JOIN tags filter_tag ON filter_tag.name = ?
          JOIN article_tags filter_at ON filter_at.article_id = a.id AND filter_at.tag_id = filter_tag.id
        `;
        params.push(filters.tag);
      } else {
        query = `
          SELECT ${LIST_COLUMNS}, GROUP_CONCAT(t.name) as tags
          FROM articles a
          LEFT JOIN article_tags at ON a.id = at.article_id
          LEFT JOIN tags t ON at.tag_id = t.id
        `;
      }

      const conditions = [];

      if (filters.done !== undefined) {
        conditions.push(filters.done ? DONE_SQL : `NOT ${DONE_SQL}`);
      }

      if (filters.favorite !== undefined) {
        conditions.push('a.favorite = ?');
        params.push(filters.favorite ? 1 : 0);
      }

      if (filters.source) {
        conditions.push('a.source = ?');
        params.push(filters.source);
      }

      // News / Social sidebar filter. Vibes are a source, not a type.
      if (filters.contentType) {
        conditions.push('a.content_type = ?');
        params.push(filters.contentType);
      }

      if (filters.readingStatus) {
        conditions.push('a.reading_status = ?');
        params.push(filters.readingStatus);
      }

      if (filters.hasNote) {
        conditions.push('a.note IS NOT NULL');
      }

      if (conditions.length > 0) {
        query += ' WHERE ' + conditions.join(' AND ');
      }

      // The sort control's order; without one, the Notes view lists what you
      // wrote about most recently first and the rest newest saved first.
      const order = SORTS[filters.sort]
        || (filters.hasNote ? 'a.note_updated_at DESC, a.created_at DESC' : SORTS.saved_desc);
      query += ` GROUP BY a.id ORDER BY ${order}`;

      if (filters.limit) {
        query += ' LIMIT ?';
        params.push(filters.limit);
      }

      const stmt = db.prepare(query);
      const result = await (params.length > 0 ? stmt.bind(...params) : stmt).all();
      return result.results;
    },

    async search(searchTerm) {
      const matchExpr = toFtsQuery(searchTerm);
      if (!matchExpr) return [];
      const result = await db.prepare(
        `SELECT ${LIST_COLUMNS}, GROUP_CONCAT(t.name) as tags, articles_fts.rank
         FROM articles_fts
         JOIN articles a ON articles_fts.rowid = a.id
         LEFT JOIN article_tags at ON a.id = at.article_id
         LEFT JOIN tags t ON at.tag_id = t.id
         WHERE articles_fts MATCH ?
         GROUP BY a.id
         ORDER BY articles_fts.rank`
      ).bind(matchExpr).all();
      return result.results;
    },

    async update(id, updates) {
      const fields = [];
      const params = [];

      if (updates.title !== undefined) {
        fields.push('title = ?');
        params.push(updates.title);
      }
      if (updates.favorite !== undefined) {
        fields.push('favorite = ?');
        params.push(updates.favorite ? 1 : 0);
      }
      // A date typed in the reader (ms, or null to clear): 'manual', so the
      // backfill and later saves never overwrite it.
      if (updates.publishedAt !== undefined) {
        fields.push('published_at = ?', 'published_source = ?');
        params.push(updates.publishedAt, updates.publishedAt === null ? null : 'manual');
      }
      // The reader's choice: stored as an override, never re-classified.
      if (updates.contentType !== undefined) {
        fields.push('content_type = ?', 'content_type_manual = 1');
        params.push(updates.contentType);
      }

      if (fields.length === 0) return;

      fields.push('updated_at = ?');
      params.push(Date.now());
      params.push(id);

      const touchesFts = updates.title !== undefined;

      // Drop the FTS row first, while `articles` still holds the old title.
      if (touchesFts) await removeFts(db, id);

      await db.prepare(
        `UPDATE articles SET ${fields.join(', ')} WHERE id = ?`
      ).bind(...params).run();

      if (touchesFts) await insertFts(db, id);
    },

    // Replace an article's body (academic full-text fetch, PDF upload).
    // Keeps the remove -> write -> insert ordering that FTS5 external-content
    // tables require; this used to be duplicated as raw SQL in two routes.
    // textSource: 'extracted' (fetched, Zotero, uploaded PDF) or 'pasted'.
    async updateContent(id, { content, wordCount, readingTime, textSource = 'extracted', excerpt }) {
      await removeFts(db, id);
      if (excerpt !== undefined) {
        await db.prepare(
          'UPDATE articles SET content = ?, word_count = ?, reading_time = ?, text_source = ?, excerpt = ?, updated_at = ? WHERE id = ?'
        ).bind(content, wordCount, readingTime, textSource, excerpt, Date.now(), id).run();
      } else {
        await db.prepare(
          'UPDATE articles SET content = ?, word_count = ?, reading_time = ?, text_source = ?, updated_at = ? WHERE id = ?'
        ).bind(content, wordCount, readingTime, textSource, Date.now(), id).run();
      }
      await insertFts(db, id);
    },

    // The reader pasted the article's text (the site blocked the fetch).
    // Plain text → escaped paragraphs; word count and reading time follow,
    // and a stand-in excerpt ("content unavailable (blocked by site)") is
    // replaced by the opening of the text. Same FTS ordering as updateContent.
    async savePastedText(id, text, currentExcerpt) {
      const content = pastedTextToHtml(text);
      const words = plainText(content);
      const wordCount = countWords(words);
      const readingTime = Math.max(1, Math.ceil(wordCount / 200));
      const excerpt = !currentExcerpt || isPlaceholderExcerpt(currentExcerpt)
        ? (words.length > 300 ? words.slice(0, 297).replace(/\s+\S*$/, '') + '…' : words)
        : undefined;
      await this.updateContent(id, { content, wordCount, readingTime, textSource: 'pasted', excerpt });
      return { wordCount, readingTime };
    },

    // Set or clear your take on an article. The note is indexed for search,
    // so this keeps the remove -> write -> insert FTS ordering.
    async updateNote(id, note) {
      const text = cleanNote(note);
      const now = Date.now();
      await removeFts(db, id);
      await db.prepare(
        'UPDATE articles SET note = ?, note_updated_at = ?, updated_at = ? WHERE id = ?'
      ).bind(text, text ? now : null, now, id).run();
      await insertFts(db, id);
      return text;
    },

    // Set or clear Claude's angle. Indexed for search, same FTS ordering.
    async updateClaudeAngle(id, value) {
      const text = cleanNote(value, CLAUDE_ANGLE_MAX_LENGTH);
      const now = Date.now();
      await removeFts(db, id);
      await db.prepare(
        'UPDATE articles SET claude_angle = ?, claude_angle_updated_at = ?, updated_at = ? WHERE id = ?'
      ).bind(text, text ? now : null, now, id).run();
      await insertFts(db, id);
      return text;
    },

    // Sidebar counts for the whole library. Computed here rather than from
    // whichever list the client last loaded, which only ever held one view.
    async counts() {
      const row = await db.prepare(
        `SELECT COUNT(*) AS total,
                COALESCE(SUM(CASE WHEN ${DONE_SQL} THEN 1 ELSE 0 END), 0) AS done,
                COALESCE(SUM(a.favorite), 0) AS favorites,
                COALESCE(SUM(CASE WHEN a.note IS NOT NULL THEN 1 ELSE 0 END), 0) AS notes,
                COALESCE(SUM(CASE WHEN a.content_type IS NULL AND a.content_type_manual = 0 THEN 1 ELSE 0 END), 0) AS unclassified,
                COALESCE(SUM(CASE WHEN ${PUBLISHED_PENDING_SQL} THEN 1 ELSE 0 END), 0) AS published_pending
         FROM articles a`
      ).first();
      const total = row?.total || 0;
      const done = row?.done || 0;
      return {
        myList: total - done, done, all: total,
        favorites: row?.favorites || 0, notes: row?.notes || 0,
        unclassified: row?.unclassified || 0,
        publishedPending: row?.published_pending || 0
      };
    },

    // Publication-date backfill: web articles never looked at for a date.
    async pendingPublishedChecks(limit = PUBLISHED_BACKFILL_BATCH) {
      const result = await db.prepare(
        `SELECT a.id, a.url FROM articles a WHERE ${PUBLISHED_PENDING_SQL} ORDER BY a.id DESC LIMIT ?`
      ).bind(limit).all();
      return result.results || [];
    },

    // Record a backfill attempt: the date if one was found (never over a
    // date already there, manual or not), and that it was tried.
    async markPublishedChecked(id, publishedAt) {
      const now = Date.now();
      if (publishedAt) {
        await db.prepare(
          `UPDATE articles SET published_at = ?, published_source = 'extracted', published_checked_at = ?
           WHERE id = ? AND published_at IS NULL`
        ).bind(publishedAt, now, id).run();
      }
      await db.prepare('UPDATE articles SET published_checked_at = ? WHERE id = ?').bind(now, id).run();
    },

    // Backfill: give up to `limit` unclassified articles a content_type with
    // the same rules as a new save. Overrides are never touched. Returns
    // { classified, remaining }.
    async classifyPending(limit = CLASSIFY_BATCH) {
      const rows = (await db.prepare(
        `SELECT id, url, source FROM articles
         WHERE content_type IS NULL AND content_type_manual = 0
         ORDER BY id LIMIT ?`
      ).bind(limit).all()).results || [];
      const byType = {};
      for (const row of rows) {
        const type = classifyContentType(row.url, row.source);
        (byType[type] ||= []).push(row.id);
      }
      for (const [type, ids] of Object.entries(byType)) {
        // Under D1's 100-parameter limit.
        for (let i = 0; i < ids.length; i += 90) {
          const chunk = ids.slice(i, i + 90);
          await db.prepare(
            `UPDATE articles SET content_type = ?
             WHERE content_type IS NULL AND content_type_manual = 0
               AND id IN (${chunk.map(() => '?').join(', ')})`
          ).bind(type, ...chunk).run();
        }
      }
      const left = await db.prepare(
        'SELECT COUNT(*) AS n FROM articles WHERE content_type IS NULL AND content_type_manual = 0'
      ).first();
      return { classified: rows.length, remaining: left?.n || 0 };
    },

    async updateReadingStatus(id, status) {
      const now = Date.now();
      await db.prepare(
        'UPDATE articles SET reading_status = ?, reading_status_updated_at = ?, updated_at = ? WHERE id = ?'
      ).bind(status, now, now, id).run();
    },

    // Set one status on many articles. Returns { id: previous status } for
    // the ids that exist, so the caller can undo. Chunked: D1 allows at most
    // 100 bound parameters per statement.
    async updateReadingStatusMany(ids, status) {
      const previous = {};
      const now = Date.now();
      for (let i = 0; i < ids.length; i += 90) {
        const chunk = ids.slice(i, i + 90);
        const marks = chunk.map(() => '?').join(', ');
        const rows = await db.prepare(
          `SELECT id, reading_status FROM articles WHERE id IN (${marks})`
        ).bind(...chunk).all();
        for (const row of rows.results) previous[row.id] = row.reading_status || 'unread';
        await db.prepare(
          `UPDATE articles SET reading_status = ?, reading_status_updated_at = ?, updated_at = ? WHERE id IN (${marks})`
        ).bind(status, now, now, ...chunk).run();
      }
      return previous;
    },

    async delete(id) {
      // Manual FTS sync (replaces DELETE trigger). Order already correct here:
      // the FTS row goes first, while the content row it reads still exists.
      await removeFts(db, id);
      await db.prepare('DELETE FROM articles WHERE id = ?').bind(id).run();
    }
  };
}

const INSIGHT_FIELDS = [
  'summary', 'key_points', 'suggested_tags', 'model_used',
  'methodology', 'limitations', 'take_response', 'research_angle'
];

export function createInsightsDb(db) {
  return {
    async get(articleId) {
      return await db.prepare(
        'SELECT * FROM article_insights WHERE article_id = ?'
      ).bind(articleId).first();
    },

    // Partial update: a field missing from `data` keeps its stored value, a
    // field sent as null (or '') is cleared. The summary and the research
    // angle are generated separately, so saving one must not wipe the other.
    // `updated_at` tracks the summary side only: it is what the reader
    // compares with the note's timestamp to flag stale insights.
    async upsert(articleId, data) {
      const now = Date.now();
      const existing = await this.get(articleId);
      if (existing) {
        const present = INSIGHT_FIELDS.filter(f => data[f] !== undefined);
        if (!present.length) return existing;
        const sets = present.map(f => `${f} = ?`);
        const values = present.map(f => data[f] || null);
        if (present.some(f => f !== 'research_angle')) {
          sets.push('updated_at = ?');
          values.push(now);
        }
        await db.prepare(
          `UPDATE article_insights SET ${sets.join(', ')} WHERE article_id = ?`
        ).bind(...values, articleId).run();
      } else {
        await db.prepare(
          `INSERT INTO article_insights (article_id, summary, key_points, suggested_tags, model_used,
           methodology, limitations, take_response, research_angle, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).bind(
          articleId, data.summary || null, data.key_points || null, data.suggested_tags || null,
          data.model_used || null, data.methodology || null, data.limitations || null,
          data.take_response || null, data.research_angle || null, now, now
        ).run();
      }
      return await this.get(articleId);
    },

    async getArticlesInRange(startTs, endTs) {
      const result = await db.prepare(
        `SELECT a.id, a.title, a.excerpt, a.site_name, a.reading_time, a.created_at,
                a.source, a.author, a.item_type, a.note,
                ai.summary as insight_summary,
                GROUP_CONCAT(t.name) as tags
         FROM articles a
         LEFT JOIN article_tags at ON a.id = at.article_id
         LEFT JOIN tags t ON at.tag_id = t.id
         LEFT JOIN article_insights ai ON a.id = ai.article_id
         WHERE a.created_at >= ? AND a.created_at <= ?
         GROUP BY a.id
         ORDER BY a.created_at DESC`
      ).bind(startTs, endTs).all();
      return result.results;
    }
  };
}

// Most articles one set analysis will take; the prompt has to fit a local
// model's context, and the client trims further.
export const SET_MAX_ARTICLES = 100;

// Same row shape as getArticlesInRange, for an explicit set of articles: by
// id list, or every article with a tag. Oldest first, so the model can see
// how your takes changed over time.
// full: also return content and abstract, for the "Analyze in Claude" export.
// The local model never gets these (it works from summaries).
export async function getArticleSet(db, { ids, tag, full = false } = {}) {
  const select = `SELECT a.id, a.title, a.url, a.excerpt, a.site_name, a.created_at, a.published_at,
           a.source, a.author, a.item_type, a.note, a.zotero_key, a.content, a.abstract,
           ai.summary as insight_summary,
           GROUP_CONCAT(t.name) as tags
    FROM articles a
    LEFT JOIN article_tags at ON a.id = at.article_id
    LEFT JOIN tags t ON at.tag_id = t.id
    LEFT JOIN article_insights ai ON a.id = ai.article_id`;
  // Oldest first by publication date where known, else by saving date.
  const tail = ` GROUP BY a.id ORDER BY COALESCE(a.published_at, a.created_at) ASC, a.created_at ASC LIMIT ${SET_MAX_ARTICLES}`;

  if (Array.isArray(ids) && ids.length) {
    const list = ids.slice(0, SET_MAX_ARTICLES);
    const result = await db.prepare(
      `${select} WHERE a.id IN (${list.map(() => '?').join(', ')})${tail}`
    ).bind(...list).all();
    return withTextFlag(result.results, full);
  }
  if (tag) {
    const result = await db.prepare(
      `${select} WHERE a.id IN (
         SELECT at2.article_id FROM article_tags at2 JOIN tags t2 ON t2.id = at2.tag_id WHERE t2.name = ?
       )${tail}`
    ).bind(tag).all();
    return withTextFlag(result.results, full);
  }
  return [];
}

// has_text: does the article have text a model can read (hasTextToAnalyse —
// the one shared test)? The content is read to answer that and then dropped
// unless full=1 (the Claude export), so the local analysis stays light.
function withTextFlag(rows, full) {
  return rows.map(row => {
    // text_state: 'full' | 'partial' | 'none', so the Analyze window can say
    // which articles have only part of their text.
    const out = { ...row, has_text: hasTextToAnalyse(row), text_state: textState(row) };
    if (!full) { delete out.content; delete out.abstract; }
    return out;
  });
}

// Rows for Send to Zotero: every text written about each article (see
// buildItemNote in zoteroexport.js — keep the two in step), insights columns
// prefixed ai_. Oldest first, like the set. Vibe entries are never exported.
export async function getExportArticles(db, ids) {
  const list = (ids || []).filter(n => Number.isInteger(n) && n > 0).slice(0, SET_MAX_ARTICLES);
  if (!list.length) return [];
  const result = await db.prepare(
    `SELECT a.id, a.title, a.url, a.excerpt, a.abstract, a.author, a.authors, a.site_name,
            a.publication, a.created_at, a.published_at, a.source, a.item_type, a.doi,
            a.note, a.note_updated_at, a.claude_angle, a.claude_angle_updated_at,
            a.zotero_key, a.zotero_note_key,
            ai.summary AS ai_summary, ai.key_points AS ai_key_points, ai.model_used AS ai_model_used,
            ai.methodology AS ai_methodology, ai.limitations AS ai_limitations,
            ai.take_response AS ai_take_response, ai.research_angle AS ai_research_angle,
            (SELECT GROUP_CONCAT(t.name) FROM article_tags at JOIN tags t ON t.id = at.tag_id
              WHERE at.article_id = a.id) AS tags
       FROM articles a
       LEFT JOIN article_insights ai ON ai.article_id = a.id
      WHERE a.id IN (${list.map(() => '?').join(', ')}) AND (a.source IS NULL OR a.source != 'vibe')
      ORDER BY a.created_at ASC`
  ).bind(...list).all();
  return result.results;
}

// The newest saved set analysis for a tag (a vibe entry titled "Analysis: …").
export async function getSavedSetAnalysis(db, tag) {
  if (!tag) return null;
  return await db.prepare(
    `SELECT a.id, a.title, a.content, a.created_at FROM articles a
       JOIN article_tags at ON at.article_id = a.id JOIN tags t ON t.id = at.tag_id
      WHERE t.name = ? AND a.source = 'vibe' AND a.title LIKE 'Analysis:%'
      ORDER BY a.created_at DESC LIMIT 1`
  ).bind(tag).first();
}

export function createTagDb(db) {
  return {
    // `tags.name` is UNIQUE but case-sensitive, so a plain INSERT OR IGNORE
    // happily creates "Research" next to "research". Reuse an existing
    // spelling when one matches case-insensitively; an exact match wins.
    async create(name) {
      const exact = await db.prepare('SELECT id FROM tags WHERE name = ?').bind(name).first();
      if (exact) return exact.id;
      const variant = await db.prepare(
        'SELECT id FROM tags WHERE name = ? COLLATE NOCASE ORDER BY id LIMIT 1'
      ).bind(name).first();
      if (variant) return variant.id;
      await db.prepare('INSERT OR IGNORE INTO tags (name) VALUES (?)').bind(name).run();
      const tag = await db.prepare('SELECT id FROM tags WHERE name = ?').bind(name).first();
      return tag.id;
    },

    // Fold tag `fromName` into `toName` across every article, then drop it.
    // If `toName` does not exist yet this is a plain rename. Returns null when
    // `fromName` does not exist. The three writes go in one batch, which D1
    // runs as a single transaction, so a failure cannot leave articles
    // half-moved.
    async merge(fromName, toName) {
      const from = await db.prepare('SELECT id, name FROM tags WHERE name = ?').bind(fromName).first();
      if (!from) return null;
      const target = await db.prepare('SELECT id, name FROM tags WHERE name = ?').bind(toName).first();
      if (!target) {
        await db.prepare('UPDATE tags SET name = ? WHERE id = ?').bind(toName, from.id).run();
        return { from: from.name, to: toName, renamed: true };
      }
      await db.batch([
        db.prepare(
          `INSERT OR IGNORE INTO article_tags (article_id, tag_id)
           SELECT article_id, ? FROM article_tags WHERE tag_id = ?`
        ).bind(target.id, from.id),
        db.prepare('DELETE FROM article_tags WHERE tag_id = ?').bind(from.id),
        db.prepare('DELETE FROM tags WHERE id = ?').bind(from.id)
      ]);
      return { from: from.name, to: target.name, renamed: false };
    },

    async list() {
      const result = await db.prepare(
        `SELECT t.*, COUNT(at.article_id) as count
         FROM tags t
         LEFT JOIN article_tags at ON t.id = at.tag_id
         GROUP BY t.id
         ORDER BY t.name COLLATE NOCASE`
      ).all();
      return result.results;
    },

    async addToArticle(articleId, tagName) {
      const tagId = await this.create(tagName);
      await db.prepare(
        'INSERT OR IGNORE INTO article_tags (article_id, tag_id) VALUES (?, ?)'
      ).bind(articleId, tagId).run();
    },

    async removeFromArticle(articleId, tagName) {
      await db.prepare(
        `DELETE FROM article_tags
         WHERE article_id = ? AND tag_id = (SELECT id FROM tags WHERE name = ?)`
      ).bind(articleId, tagName).run();
    },

    async getForArticle(articleId) {
      const result = await db.prepare(
        `SELECT t.* FROM tags t
         JOIN article_tags at ON t.id = at.tag_id
         WHERE at.article_id = ?
         ORDER BY t.name COLLATE NOCASE`
      ).bind(articleId).all();
      return result.results;
    }
  };
}

// Your research profile: free text describing what you study, handed to the
// model so insights can say what an article could mean for your research.
export const PROFILE_KEY = 'research_profile';
export const PROFILE_MAX_LENGTH = 4000;

export function createSettingsDb(db) {
  return {
    async get(key) {
      const row = await db.prepare('SELECT value FROM settings WHERE key = ?').bind(key).first();
      return row ? row.value : null;
    },

    async set(key, value) {
      await db.prepare(
        'INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)'
      ).bind(key, value).run();
    },

    async delete(key) {
      await db.prepare('DELETE FROM settings WHERE key = ?').bind(key).run();
    },

    async getMultiple(keys) {
      const result = {};
      for (const key of keys) {
        result[key] = await this.get(key);
      }
      return result;
    }
  };
}

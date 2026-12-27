# Keeper - CLAUDE.md

## What is this?
Pocket-replacement app for saving/reading web articles and academic papers. Runs on Cloudflare Workers + D1 (serverless SQLite). AI features via local Ollama. Zotero integration for academic reading management.

## Architecture

### Backend (Cloudflare Workers)
- **Runtime**: Cloudflare Workers with Hono router (`src/index.js`)
- **Database**: Cloudflare D1 (SQLite-compatible), database name `keeper-db`
- **Static assets**: Served from `public/` via Workers Sites (`assets = { directory = "public" }` in wrangler.toml)
- **Content extraction**: `linkedom` + `@mozilla/readability` (NOT jsdom - it doesn't work on Workers)
- **FTS**: Manual FTS5 sync required - D1 doesn't support triggers, so `database.js` manually inserts/deletes FTS rows

### Frontend (vanilla JS, no build step)
- `public/app.js` - Main UI logic, auth, article management
- `public/ollama.js` - Ollama client (browser-side, talks to localhost)
- `public/styles.css` - "Marginalia" design: tokens as CSS variables (light + `prefers-color-scheme: dark`), responsive breakpoints at 768px and 480px. The highlighter (`--hl`, light blue) is the one loud element — tags, the active view, the "Saved" toast; keep everything else quiet. Thin marks (rules beside takes and quotes, the filled favourite star) use the stronger `--hl-mark`, since the pale fill vanishes as a 2–3px line
- `public/tagtools.js` - `KeeperTags`: tag suggestion, typo detection (`closestTag`), near-duplicate clustering (`findNearDuplicates`) and the chip tag field (`attach`). Plain script that sets a global, so Node tests can import it
- `public/share.js` - `KeeperShare.extractUrl()`: first http(s) URL from share-sheet or clipboard text
- `public/textstate.js` - `KeeperText`: **the one test for "does this article have its text?"** — `hasFullText()` (content with words, not the `buildFallback()` stand-in or a short paywall / bot-check page) and `hasTextToAnalyse()` (full text, or a paper's abstract). Also `pastedTextToHtml()`. Plain script that sets a global; the Worker imports the same file through `src/textstate.js`, so browser and server can't disagree. Load it before `claudeprompt.js`
- `public/titles.js` - `KeeperTitles`: **the one test for "does this article have a real title?"** — `isMissingTitle()` (empty, "Untitled", a bot-check page title, just the site name, or an ID slug made into words by the old `buildFallback()`; a convention, not a column, so old rows are covered). Also `isIdLike()` (UUIDs, long hex, numbers, segments without a 3+-letter word), `titleFromUrl()` (last word-like path segment; earlier segments need two words so section names are skipped; else the site name with `missing: true`) and `cleanTitleHint()` (URLs removed, one short trailing site name dropped: " - הארץ", " | TheMarker"). Plain script that sets a global; the Worker imports it through `src/titles.js`
- `public/layers.js` - `KeeperLayers`: Android back / browser Back closes the topmost layer instead of leaving the app. One `pushState({ keeperLayer: depth })` entry per open layer (no URL or hash change); `popstate` closes layers from the top until the stack matches the entry's depth; a layer closed any other way (✕, Esc, a batch action) gives its entry back with one batched `history.go(-n)`; close-then-open reuses the entry; a layer whose close refuses (Send to Zotero's "Stop sending?") keeps it; `init()` after a reload returns to the root entry. Pure logic driven by `sync()`; `initBackNavigation()` in `app.js` registers the layers bottom to top — the **view** (`bottom: true`: open whenever `isHomeView()` is false, i.e. not My list or a tag / source filter is on; it always sits under the other layers, so Back closes the reader or a modal first; hopping between non-home views keeps its one entry; closing it = `goHome()`, which clears the filters, `setView('unread')` and restores My list's scroll), select mode, the phone drawer, the reader, every `.modal` — and calls `sync()` from a MutationObserver on their classes (the view from `loadArticles()`). `sync()` handles closes before opens, so "close the drawer, show Read" reuses the drawer's entry, so code that shows or hides a layer needs no history calls of its own. No "press back again to exit": a root sentinel entry pushed without a user gesture is skipped by Chrome's back button, so it would be flaky
- `public/claudeprompt.js` - `KeeperClaude`: builds the "Ask Claude" prompts (`articlePrompt`, `setPrompt`) and hands them over (`deliver`: share sheet on touch devices, else clipboard). Plain script that sets a global; makes no network calls
- `public/swipe.js` - `KeeperSwipe`: touch gestures on article cards (Pointer Events, touch pointers only — mouse and pen ignored). Pure decision helpers (`lockDirection`, `startsAtEdge`, `dragOffset`, `commitDirection`, `velocityOf`) plus `attach(list, { canSwipe, canLongPress, onSwipe, onLongPress })`, `reset()`, `collapse()`. Plain script that sets a global
- `public/mobile.html` - Save page: saves on arrival, tags afterwards, Undo. Its "Already read" chip (off every time) PATCHes the saved article's status at once; off again restores the status it had. The sidebar's add form, the phone save sheet and both extension popups have the same "Already read" checkbox, sent as `readingStatus: 'read'` → toast "Saved to Read" and the article lands in the Read view. **Never loses entered details** (`savedetails.js`): "Open library" applies them like Done before going (on failure it stays with Retry / Leave anyway); the back gesture, an app switch or closing the tab send them on `visibilitychange` hidden / `pagehide` with `keepalive` fetches carrying the Bearer header, plus a copy in localStorage (`keeper_pending_details`) dropped once they succeed; a save still in flight is queued by URL and applied when it returns. A small "✓ Saved" shows under the fields after an automatic save. Page-specific CSS/JS inline; reuses `styles.css`, `tagtools.js`, `share.js`, `savedetails.js`
- `public/savedetails.js` - `KeeperSaveDetails`: what the save page still has to send. `diff(fields, applied)` → `{ tags, noteText, status }`; `noteToWrite()` is **the no-duplicate rule** — the note is always written as full text (a link already saved keeps its note with ours below it, an edit replaces only what this page wrote, text already in the note is never added again, clearing the box deletes nothing), so every request is safe to repeat; `requests()` (status PATCH, note PUT, tag POSTs); the queue (`enqueue`/`dequeue`/`replayPending`). A queued in-flight save is replayed as POST (409 gives the id) + GET note + diff. `app.js` replays the queue on start (`replaySavePageDetails()`); records older than a week are dropped. Plain script that sets a global
- Fonts: Literata vendored in `public/vendor/fonts/` (OFL); UI text uses the system sans. Hebrew is always Heebo, vendored as `'Keeper Hebrew'` (Hebrew subset, OFL): its `unicode-range` keeps it off Latin text, so it sits second in `--serif` (Literata has no Hebrew) and *first* in `--sans` (system-ui carries its own Hebrew glyphs and would otherwise win). Hebrew titles render at 600 (`h1[dir="rtl"]`, `.article-card[dir="rtl"] .article-title`; the reader title gets `dir` from `textDir()`)
- No framework, no bundler. All files served as-is.
- **DOMPurify** and **pdf.js** are vendored in `public/vendor/` (unmodified npm dist builds), not CDN-loaded — so `script-src` is `'self' 'unsafe-inline'` with no third-party hosts. See `SECURITY.md` for how to refresh a version

### Auth
- Token-based: `KEEPER_TOKEN` Cloudflare secret
- Middleware in `src/index.js` checks `Authorization: Bearer <token>` header only (query param support removed for security)
- Frontend stores token in `localStorage` as `keeper_token`
- **Fails closed**: with no `KEEPER_TOKEN` set, `/api/*` returns `503`, not open access. Local dev opts in explicitly with `ALLOW_UNAUTHENTICATED = "true"` in `wrangler.toml`, or put a token in `.dev.vars`
- Failed attempts are throttled per-IP in isolate memory (10/min → `429`). A speed bump, not a guarantee — isolates are per-colo and ephemeral, so an attacker who reconnects gets a fresh budget; a Cloudflare Rate Limiting rule is the real control

### AI (Ollama - client-side only)
- All LLM calls go from browser directly to `localhost:11434` (Ollama)
- Server has zero AI dependencies - it only stores results in `article_insights` table
- Ollama settings stored in `localStorage` (`keeper_ollama_url`, `keeper_ollama_model`, `keeper_ollama_ctx`, `keeper_ollama_num_predict`, optional `keeper_ollama_angle_model`)
- **Model fallback**: `resolveModel()` in `ollama.js` checks the configured model against `/api/tags` before generating. A model deleted from Ollama leaves a live `localStorage` key holding a dead name, so it falls back to another tag of the same family, then the default, then anything installed — persisting the correction and notifying via `onModelFallback`.
- Background generation: insight jobs continue even when user navigates away from article; results save to server and toast notification shown
- **Two insight modes**: web articles get standard summary/key_points/tags; Zotero items get academic prompt (methodology, key_findings, limitations, relevance). Selection is automatic based on `article.source`
- **Batch insights**: Sequential queue processes multiple articles one-at-a-time with progress bar and cancel support. Uses AbortController to cleanly abort in-flight Ollama requests.
- **Notes ("Your take") in prompts**: `articles.note` is the reader's own take (one per article). `generateInsights`/`generateAcademicInsights` add it via `takePrompt()` in `ollama.js` and ask for a separate `take_response` field (stored in `article_insights.take_response`), so the summary stays an account of the article and never blends in the user's opinion. Range Vibe and research themes add a `My take:` line per article (300 chars). The reader shows a "regenerate" hint when `note_updated_at` is newer than the insights' `updated_at`
- **Research profile**: free text in `settings` under `research_profile` (`GET/PUT /api/profile`, max 4000 chars), edited from the sidebar's "Research profile" button. `app.js` loads it and calls `Ollama.setResearchProfile()`. It is background only (`profileOrientation()`: "for orientation only… do not force the reader's concepts"), never part of summaries. Research themes uses it (first 1500 chars) to judge gaps
- **Research angle (separate from Summarise)**: the reader's "Research angle" button → `generateResearchAngleForCurrent()` → `Ollama.generateResearchAngle()`. On demand only, never in batch runs. Prompt is `researchAnglePrompt(profile, 'json'|'prose')` (abductive observations, text as social artefact, sociological questions); schema `{ observations: [≤3], questions: [≤2] }`, empty lists allowed. Stored as JSON in `article_insights.research_angle` (migration 0006) via a partial insights PUT — the upsert keeps fields the body omits, and only non-angle fields bump `updated_at`. Optional own model (`keeper_ollama_angle_model`, AI settings); `generate({ model })` falls back to the main model if it isn't installed, without persisting anything. `textBudget()` shrinks the article text so profile + instructions + answer fit `num_ctx` — Ollama truncates the *start* of an over-long prompt, i.e. the instructions
- **Set analysis (tag or selection)**: "Analyse this tag" in the active-filter bar, or select mode — the toolbar's Select button on desktop (hidden on touch / narrow screens), Ctrl/Cmd+click on a card, or a long-press on touch screens; checkboxes on cards. Select mode ends with the bar's Clear ("Cancel" when nothing is selected), deselecting the last card, Esc, the Android back gesture (a history layer, see `layers.js`), or when a batch action finishes (Mark as read, Send to Zotero, Analyse once its window opens). The bar's **Mark as read** ("Mark unread" in the Read view) → `POST /api/articles/reading-status`, toast with Undo that restores each article's previous status. On phones the bar is two rows: "N selected · Clear", then the three actions. The selection survives view/tag changes → `analyseSet()` in `app.js` → `GET /api/articles/set` → `Ollama.generateSetAnalysis()`. Works from summaries + notes (never full text), oldest first, numbered so the model cites `[n]`; per-article text shrinks to fit `num_ctx`. Asks for `overview, themes(items = article numbers), tensions, my_takes (only if notes), puzzles, field_sites, questions`, with the research profile as orientation only. Raises `num_predict` to at least 1800 via `generate(…, { minPredict })`. Offers to summarise un-summarised articles first (`startBatchInsights(list)`). Saved results are `source: 'vibe'` entries carrying the tag; vibe entries are excluded from analyses
- **Ask Claude (export, no API)**: "Research angle in Claude" in the reader and "Analyse in Claude" in the Analyse window build one plain-text prompt — `researchAnglePrompt(profile, 'prose')`, then title/source/URL/saved date, the note labelled "My take", and the full text (cut at ~40,000 chars on a paragraph boundary, with a line saying so). For a set (`GET /api/articles/set?full=1`): numbered items with source, date, URL, summary, take and full text; texts share a ~250,000-char budget (`shareBudget()`: even split, unused share passed on), long ones are clipped at a paragraph boundary and named in the header, and an article with no saved text says "no text saved — only the URL". The fetch-failed placeholder from `buildFallback()` counts as no text. Nothing is sent to Anthropic: a single article uses `navigator.share({ text })` on touch devices, otherwise the clipboard ("Copied — paste into Claude"); a set is too long for the Android share sheet, so it offers "Copy for Claude" (clipboard only) and "Download as file" (a local .md Blob to attach in Claude). The answer can be pasted back as **Claude's angle** (`articles.claude_angle`, migration 0007, `PUT /api/articles/:id/claude-angle`, max 20,000 chars): searchable, shown in the reader, but never sent to the local model or included in Claude prompts as the reader's take
- **No saved text (blocked sites, paywalls)**: decided only by `KeeperText` (`textstate.js`). The reader shows "No text saved from this site" with **Paste the text** → `PUT /api/articles/:id/text` → `articleDb.savePastedText()`: escaped paragraphs, word count / reading time, `text_source = 'pasted'` (migration 0009; `'extracted'` for fetched / Zotero / PDF text, NULL for none), a stand-in excerpt replaced, FTS re-indexed via `updateContent()`. Summarise, Research angle and batch Summarise never call the model without text ("No text to analyse; paste the text first"; the batch counts them as skipped). "Research angle in Claude" asks first (Paste text / Send anyway / Cancel); sent anyway, `NO_TEXT_NOTE` goes *before* the instructions and no excerpt is included. Set analyses: `GET /api/articles/set` adds `has_text` per row; the Analyse window lists those articles (each opens the reader), and both the Claude and the local set prompt name them in the header
- **Range Vibe enrichment**: When articles have existing AI summaries in `article_insights`, Range Vibe includes those summaries (truncated to 200 chars) in the prompt for richer pattern analysis
- **Structured JSON output**: every JSON-returning prompt goes through `generateJson(prompt, schema)` in `ollama.js`, which passes the schema as Ollama's `format` (constrained decoding), parses with `parseJsonResponse()` (strips fences/surrounding text; swaps curly quotes only if the first parse fails) and retries once. Failure returns `{ _parseError: true, raw }` — callers show "Couldn't generate — try again" and save nothing. Raw model output is never rendered as content, and streaming JSON shows a word-count progress line (`generatingText()`), not the JSON itself
- **num_predict**: Configurable max output tokens in AI Settings modal. Stored in `localStorage`. Lower values = faster generation on constrained hardware. Defaults to `OLLAMA_DEFAULTS.numPredict` (1024) when unset; `0` means unlimited.
- **CORS requirement**: Ollama must be started with `OLLAMA_ORIGINS="*"` to accept requests from the Workers domain

### Zotero Integration
- **Server-side only**: `src/zotero.js` talks to Zotero Web API v3 from Workers. No browser-side Zotero calls.
- **Credentials**: Stored in D1 `settings` table (key-value), NOT in localStorage or env vars. API key + user ID.
- **No full-library sync**: By design. Three manual import modes: date range (by `dateAdded`), collection, search.
- **Preview-then-import flow**: Preview endpoints return lightweight item summaries; import endpoint re-fetches full items by key from Zotero API before saving. This avoids shape mismatches between preview and import data.
- **Early termination on date range**: `fetchItemsByDateRange` paginates items sorted by `dateAdded` desc and stops once past the start date, avoiding full-library downloads for large Zotero libraries.
- **Dedup**: Import checks both `zotero_key` and `url` to avoid duplicating items already in Keeper.
- **Full-text**: `fetchFullText(itemKey)` attempts to pull indexed PDF text from Zotero; falls back to abstract-only display if unavailable.
- **PDF attachments**: `fetchPdfFile(attachmentKey)` downloads PDF binary from Zotero Web API. Only works for cloud-synced PDFs — local-only files return 404.
- **Academic full-text retrieval** (`POST /api/articles/:id/fetch-fulltext`): Multi-strategy pipeline: Unpaywall OA locations → DOI direct resolution → Semantic Scholar → Zotero fulltext API → Zotero PDF attachment. Most publisher sites block server-side access (403, JS-rendered pages), so success rate for paywalled papers is low.
- **Client-side PDF upload** (`POST /api/articles/:id/upload-pdf`): Accepts pre-extracted text from browser-side pdf.js. This is the reliable path for academic full-text — user downloads PDF manually and uploads it. Server-side `unpdf` does NOT work in Workers (pdf.js needs browser APIs).
- **Send to Zotero (export)**: "Send to Zotero" in the selection bar, the tag filter bar and the Analyse window → `openZoteroExport()` in `app.js`. Always a NEW collection (name prefilled with the tag or "Keeper – YYYY-MM-DD", optional parent). The client drives `GET /api/zotero/export/preview` (counts, `checkWriteAccess()` via `/keys/current`: needs `write` and `notes`) → `POST …/collection` → `POST …/items` in chunks of 25 (`EXPORT_CHUNK`; ≤6 Zotero requests per chunk, under the Workers subrequest limit) → optional `POST …/set-note`. `src/zoteroexport.js` holds the logic: `mapArticleToItem()` (newspaperArticle or webpage, all Keeper tags unchanged, creators parsed from `author` or the stored Zotero creators), `buildItemNote()` (one child note: My take, Claude's angle, AI summary + key points, Response to my take, Research angle, Academic notes — empty parts skipped, all text escaped, `dir="rtl"` per Hebrew paragraph), `buildSetNote()`, and `runExportChunk()`. Duplicates: `articles.zotero_key` marks an item already in Zotero (imported or exported) → its collections get the new one, it is never re-created unless gone from Zotero; `articles.zotero_note_key` (migration 0008) → Keeper's own note is replaced, not appended, and notes written in Zotero are never touched. Keys are stored the moment Zotero returns them, so a failure later in a chunk loses nothing. A 403 on write → `{ code: 'zotero_write_forbidden', keysUrl }`. Cards show an "In Zotero" badge for web articles with a `zotero_key`
- **PDF text cleanup**: `cleanPdfText()` in `app.js` does conservative line-by-line filtering of page numbers, running headers, DOI lines, and publisher boilerplate. Does NOT cut content by section headers — only removes clear artifacts.

## Key Conventions

### First-time setup
See `SETUP.md`. In short: `npx wrangler login`, `npx wrangler d1 create keeper-db`,
`cp wrangler.toml.example wrangler.toml` and fill in its two placeholders, apply
migrations, set the `KEEPER_TOKEN` secret, deploy. The Worker URL is
`https://keeper.<your-subdomain>.workers.dev`.

### Deploying
Authenticate once with `npx wrangler login`; deploys then carry no token:
```bash
npx wrangler deploy
```

`wrangler.toml` is **gitignored** and holds your real values; the committed file
is `wrangler.toml.example`. A fresh clone has no `wrangler.toml` and wrangler
will not start without one — `cp wrangler.toml.example wrangler.toml` first.
Because the real file is never tracked, your `database_id` cannot be committed
by accident and survives every `git pull`.

After deploying, confirm the instance is both serving and still protected:

```bash
curl -s -o /dev/null -w "%{http_code}\n" https://keeper.<your-subdomain>.workers.dev/api/articles
```

**`401` is the healthy answer** — it proves the `KEEPER_TOKEN` secret is set and
auth is live. A **`503` means the secret is missing**; the API refuses everything
rather than serving your library openly, so fix it with
`npx wrangler secret put KEEPER_TOKEN` and redeploy. A `200` should be impossible
unless `ALLOW_UNAUTHENTICATED` was set on a deployed Worker, which it never
should be. The root path returns `200` either way, so checking the homepage alone
tells you nothing about auth.
Check the connection with `npx wrangler whoami`. The OAuth session lives in
`~/.config/.wrangler` and is **per-machine** — a fresh clone, a CI runner, or a
cloud/remote coding session does not inherit it and reports "not authenticated"
until logged in there separately.

Never commit a Cloudflare API token — that includes `.claude/settings.local.json`,
where Claude Code stores approved commands verbatim, so a token typed inline as
`CLOUDFLARE_API_TOKEN=<token> npx wrangler ...` ends up saved in that file. It is
gitignored; keep it that way, and supply a token as an environment variable set
outside the repository if you need one.

### Tests

```bash
npm test    # node --test test/*.test.mjs — no dependencies, no build
```

Covers the SSRF guard, FTS5 sync ordering, list/search projections, the
server-side HTML escapers, the auth middleware (fail-closed behaviour,
`Bearer` parsing, per-IP throttle — driven through the real Hono app), tag
storage and `POST /api/tags/merge`, and the pure logic in `tagtools.js` and
`share.js`. The DOM parts (tag field widget, frontend escapers) are not covered.
See `SECURITY.md`. Run `npm ci` first in a fresh clone — the auth and tag tests
import Hono.

### D1 Schema Changes
Add a numbered file to `migrations/` and apply with
`npx wrangler d1 migrations apply keeper-db --remote`. For one-off queries:
```bash
npx wrangler d1 execute keeper-db --command "SQL_HERE" --remote
```
Tables: `articles` (incl. `note`, `note_updated_at`, `claude_angle`, `claude_angle_updated_at`, `zotero_key`, `zotero_note_key`, `text_source`), `tags`, `article_tags`, `articles_fts` (FTS5: title, content, excerpt, author, site_name, note, claude_angle), `article_insights`, `settings`

### API Pattern
All API routes under `/api/*` require auth (`503` if `KEEPER_TOKEN` is unset). Routes follow REST conventions:
- `GET/POST /api/articles` - list/create (POST accepts `source: 'vibe'` for Range Vibe entries, an optional `note`, an optional `titleHint` (the headline the client saw; used only when extraction gives no real title, see Gotcha 3), and an optional `readingStatus` — one of `READING_STATUSES`, else 400; sets `reading_status_updated_at`. On a URL already saved it answers 409 `{ id, reading_status, previous_status }` and still applies a given `readingStatus` to the existing article; without one the existing status is left alone). GET filters: `done=true|false|all` (Unread vs Read; `all` or absent = every status), `favorite=true`, `tag`, `source`, `readingStatus`, `hasNote=true` (Notes view, newest note first)
- `GET /api/articles/counts` - sidebar and segment counts for the whole library: `{ myList, done, all, favorites, notes }`
- `PUT /api/articles/:id/note` - `{ note }` sets your take; `""` or `null` clears it. Max 10,000 chars (`NOTE_MAX_LENGTH`)
- `PUT /api/articles/:id/claude-angle` - `{ claude_angle }` sets the text pasted back from Claude; `""` or `null` clears it. Max 20,000 chars (`CLAUDE_ANGLE_MAX_LENGTH`)
- `GET/PUT /api/profile` - research profile `{ profile }` (settings table); `""` clears it
- `GET /api/articles/set?ids=1,2,3` or `?tag=name` - articles for set analysis (summary, note, tags, url, `has_text`), oldest first, max 100 (`SET_MAX_ARTICLES`). `&full=1` adds `content` and `abstract` (Claude export only; the local model works from summaries). Registered before `/api/articles/:id`
- `PUT /api/articles/:id/text` - `{ text }`: paste the article's text by hand (site blocked the fetch). Plain text → paragraphs, `text_source = 'pasted'`, re-indexed. Max 500,000 chars (`PASTED_TEXT_MAX_LENGTH`)
- `GET /api/articles/search?q=` - FTS5 full-text search
- `GET/PATCH/DELETE /api/articles/:id` - read/update/delete. PATCH takes `title` (whitespace collapsed; empty or over 300 chars → 400) and `favorite`
- `POST /api/articles/:id/tags` - add a tag; name goes in the JSON body (`{ tag }`), **not** the path
- `PATCH/DELETE /api/articles/:id/tags/:tag` - rename/remove a tag; name in the path
- `GET /api/tags` - list all tags
- `POST /api/tags/merge` - `{ from, to }`: fold one tag into another across all articles (a rename if `to` doesn't exist). One D1 batch
- `GET/PUT /api/articles/:id/insights` - AI insights
- `POST /api/articles/:id/fetch-fulltext` - multi-strategy academic full-text retrieval (Unpaywall, DOI, Semantic Scholar, Zotero)
- `POST /api/articles/:id/upload-pdf` - accept client-extracted PDF text
- `GET /api/articles/range?start=&end=` - date range query (for Range Vibe), LEFT JOINs `article_insights` for summaries
- `PATCH /api/articles/:id/reading-status` - update reading status (unread/reading/read/reviewed)
- `POST /api/articles/reading-status` - batch: `{ ids, status }` (≤500 ids, chunked under D1's 100-parameter limit) → `{ status, previous: { id: oldStatus } }` for Undo. Registered before the `:id` route
- `GET/POST/DELETE /api/zotero/settings` - Zotero credentials
- `POST /api/zotero/test` - test Zotero connection
- `GET /api/zotero/collections` - list Zotero collections
- `POST /api/zotero/preview/{daterange,collection,search}` - preview items before import
- `POST /api/zotero/import/{daterange,collection,search,selected}` - import items
- `GET /api/zotero/export/preview?ids=|tag=` - Send to Zotero: `{ ids, count, inZotero, canWrite, writeProblem, keysUrl, savedAnalysis }`
- `POST /api/zotero/export/collection` - `{ name, parent? }` → `{ key }` (always a new collection)
- `POST /api/zotero/export/items` - `{ collection, ids (≤25), itemType }` → per-article `{ item: created|added|failed, note: created|updated|none|failed, error }`
- `POST /api/zotero/export/set-note` - `{ collection, label, ids, tag?, analysisHtml? }` → standalone "Keeper analysis – <label> – <date>" note
- `POST /api/import/pocket` - import a Pocket **HTML** export (`{ html }` in body)
- `POST /api/import/pocket-csv` - import a Pocket **CSV** export (`{ csv }` in body)

### Security
See **`SECURITY.md`** for the full security review: all 21 findings, what each
fix changed, and the two things still open — a Cloudflare Rate Limiting rule
(account configuration, not repo content) and the inline-`onclick` refactor that
would let `script-src` drop `'unsafe-inline'`.
Shared SSRF logic lives in `src/urlguard.js` — one `isPublicHttpUrl()` and a
`safeFetch()` that re-validates every redirect hop. Don't reintroduce a local
copy of either check.

**Static assets never reach the Worker**, so the CSP middleware in `src/index.js`
covers `/api/*` only. `public/_headers` carries the same policy for `index.html`
and friends. The two files have no shared source — **change both or neither.**

- **CSP headers**: `Content-Security-Policy`, `X-Frame-Options`, `X-Content-Type-Options`, `Referrer-Policy` — from the middleware for `/api/*`, from `public/_headers` for static assets
- **CORS restricted**: Allowlist derived per-request from the Worker's own origin + `localhost:8787`, plus any `ALLOWED_ORIGINS` var (Hono `cors()` middleware). Extension schemes (`chrome-extension://`, `moz-extension://`) are accepted so extension popups can preflight. Not a security boundary — the API is bearer-token auth with no cookies, so it isn't CSRF-exposed
- **SSRF protection**: `isPublicHttpUrl()` + `safeFetch()` in `src/urlguard.js` block private/loopback/link-local/CGNAT v4 and v6, non-HTTP schemes, and re-check every redirect hop
- **XSS prevention**: DOMPurify sanitizes article HTML in reader; `escapeHtml()` for text, `escapeJsAttr()` for inline event handler string params. `escapeJsAttr` must escape for **both** JS-string and HTML-attribute context — JS escaping alone leaves a literal `"` that closes the attribute
- **Auth**: strict `Bearer ` prefix, constant-time token comparison, fail-closed when the secret is missing
- **Error sanitization**: `errorResponse()` logs real errors server-side but returns generic message to clients; `zoteroError()` maps config/validation failures to 400
- **Input validation**: `limit` param capped at 1000; article URLs validated before fetch (including in Pocket imports); Zotero keys must match `^[A-Z0-9]{8}$` and user IDs `^\d+$` before entering an API path; FTS queries quoted per-term; vibe URLs use `crypto.randomUUID()`
- **Unpaywall email**: Configured via `UNPAYWALL_EMAIL` env var in `wrangler.toml`, not hardcoded

### Mobile Responsive
- **Breakpoints**: 768px (tablet) and 480px (phone) in `public/styles.css`
- **Library** (one view, replaces My list and Read): the sidebar's and bottom bar's "Library" item (`data-view="library"`) opens the segment control `#librarySegments` — **Unread | Read | All**, with counts from `GET /api/articles/counts` (`myList`, `done`, `all`). The segments are the views `unread`, `done` and `all` (`LIBRARY_VIEWS`); `all` loads `done=all` (every status, newest first) and marks read cards `.is-read` (muted, ✓). The segment is remembered in sessionStorage (`keeper_library_segment`), so a new session opens on Unread. `setSegment()` keeps a tag / source filter; `setView()` clears it. Segment changes add no history entry: `isHomeView()` is any Library segment without filters, and Back from another view returns to the remembered segment
- **Bottom bar** (≤768px): Library / Favourites / Save / Notes / Tags & more (Save stays centred). Save opens the save sheet (`#saveSheet`, one-tap clipboard paste); "Tags & more" opens the sidebar as a drawer from the right. The sidebar's add form and view list are hidden on phones
- **Reader**: Full-screen overlay on mobile; its action bar moves to the bottom (CSS `order`) for thumb reach
- **Modals** become bottom sheets on phones. Only `.modal.sheet` and Tidy close on a scrim tap — Range Vibe and Zotero don't, so a stray tap can't discard work
- **Grid**: Single column on phones, 200px min on tablets
- **Touch targets**: 44px minimum on buttons, nav items, tags
- **Hebrew / RTL**: typing boxes (notes, profile, search, tags) have `dir="auto"` (direction from the first letter typed). Saved notes and cards get an explicit `dir` from `textDir()` in `app.js` — majority script, not first letter, so a Hebrew note opening with "AI" is still RTL; each note paragraph gets its own. Titles, article body paragraphs and AI output use CSS `unicode-bidi: plaintext; text-align: start` (per-paragraph, first strong letter). Highlighter bars and card checkboxes use logical properties (`border-inline-start`, `inset-inline-start`) so they flip with direction
- **Card gestures (touch only; every button stays)**: `initCardGestures()` in `app.js` over `swipe.js`. **Swipe right** = `readTarget()`: in Unread mark read, in Read mark unread, in All (and Favourites, Notes, search) toggle (`PATCH reading-status`; the card leaves Unread / Read; elsewhere it stays and its ✓ state changes at once; toast "Marked as read" / "Marked as unread" · Undo restores the previous status; the swipe background says Read or Unread). Not for vibe entries. The selection bar's batch action uses the same rule (`selectionTarget()`: in All, Mark unread only when every selected article is read; statuses come from `statusById`). **Swipe left** = delete with Undo, no confirm(): the card goes at once, `DELETE` is sent only when the 6 s toast expires (`pendingDeletes`; `renderArticles()` hides pending ids so a reload can't bring them back), at once with `keepalive` on `pagehide` / `visibilitychange` hidden, and immediately for an earlier pending delete when a new one starts. The reader's delete button keeps its confirm(). **Long-press** 500 ms = select mode with that card selected (`navigator.vibrate(10)`). Direction locks after 10 px (vertical = scroll); no swipe from within 24 px of a screen edge or in select mode; commit at 35% of the width or a flick; the click that ends a gesture is swallowed. Directions are physical, also in RTL cards. `(pointer: coarse)` cards get `touch-action: pan-y` and `user-select: none`; the reader is untouched. Reduced motion: fades instead of slides. `showToast(msg, { action: { label, run }, duration })` draws the Undo button
- **Safe areas**: `env(safe-area-inset-*)` for notched devices
- **PWA**: `manifest.json` with share target, a "Save a link" shortcut, and icons (`icon-192.png`, `icon-512.png`, `icon-maskable-512.png`, rendered from `icon.svg`/`icon-maskable.svg`). Without real PNG icons no browser installs the app, so the share target silently never appears

### Gotchas
1. **No jsdom on Workers** - Use `linkedom` for DOM parsing
2. **No triggers in D1** - FTS must be manually synced in `database.js` create/update/delete methods. **Order matters**: `articles_fts` is an external-content table (`content='articles'`), so `DELETE FROM articles_fts` reads the current row out of `articles` to work out which terms to drop. Always `removeFts` → write → `insertFts`; deleting *after* the write removes the new terms and orphans the old ones, and search then keeps matching text that no longer exists. Route body updates through `articleDb.updateContent()` rather than hand-rolling the SQL
3. **Fetch failures are normal** - Sites like NYT, Haaretz and TheMarker return 403; `fetcher.js` has a `buildFallback()` that saves URL/title/hostname anyway. Its title comes from `titleFromUrl()`, never a raw slug (Haaretz URLs end in `0000019d-fe4d-…`). Clients send the headline they saw as `titleHint` (share sheet `title`/`text` in `mobile.html`, `document.title` from the bookmarklet as `&title=` and from the extensions' `tab.title`); the save route uses it only when `isMissingTitle()` says the extracted title is no good, and fills a missing title when a saved link is shared again. A bookmarklet dragged before this change sends no title until it is dragged again. Titles are editable in the reader (click the title or ✎ → `PATCH /api/articles/:id { title }`, FTS re-indexed); cards with a missing title show the site name, muted, with "Add title". Cards never show the stand-in excerpt: web articles without text get a muted "No text saved" badge, read from `text_source` (in `LIST_COLUMNS`; the server sets it from `hasFullText()` whenever text is written)
4. **CORS for Ollama** - Must set `OLLAMA_ORIGINS="*"` or the Workers domain, otherwise browser blocks requests with 403. On macOS, the Ollama.app menu bar service reads env vars from the launchd session, not your shell — `export OLLAMA_ORIGINS` in a terminal has no effect on it. Set it with `launchctl setenv OLLAMA_ORIGINS "*"` and restart the app; for a fix that survives reboots, install a `RunAtLoad` LaunchAgent (e.g. `~/Library/LaunchAgents/com.<user>.ollama-origins.plist`) that runs that `launchctl setenv` command at login. If you see "address already in use" from `ollama serve`, that means the app is already running as this service — check `lsof -nP -iTCP:11434 -sTCP:LISTEN` rather than trying to start a second instance.
5. **Browser extensions** need the auth token configured in extension options (stored in `browser.storage.local`)
6. **wrangler version** - Project was built with wrangler 3.x; update to 4.x may require config changes
7. **Zotero API itemType filter** - Don't use `itemType: '-attachment || -note'` as a query param; Zotero rejects it with 400. Filter client-side with `filterImportable()` instead.
8. **Zotero preview vs import shape** - Preview endpoints return flattened summaries for display; import must re-fetch full items by key. Never pass preview-shaped items to `mapZoteroItem()`.
9. **Zotero date range = dateAdded** - The date range import filters by when items were added to Zotero, not by publication date. This is intentional for the "sync recent additions" use case.
10. **Settings table** - `settings` is a generic key-value store in D1. Currently stores `zotero_api_key` and `zotero_user_id`. Use `createSettingsDb(db)` from `database.js`.
11. **unpdf doesn't work in Workers** - pdf.js requires browser APIs (`_isSameOrigin` etc.). Use client-side pdf.js for PDF text extraction instead — vendored at `public/vendor/pdf.min.mjs`, not a CDN. The `unpdf` package has been removed from `package.json`.
12. **Publisher sites block server-side fetches** - Taylor & Francis, Elsevier, etc. return 403 or serve JS-rendered shells. `linkedom` + Readability extracts 0 words from these. Upload PDF is the reliable fallback.
13. **Zotero Web API can't serve local-only PDFs** - If a PDF exists only in the user's local Zotero data directory (not synced to Zotero cloud storage), the `/items/{key}/file` endpoint returns 404.
14. **Unpaywall requires a real email** - The API rejects `@example.com` addresses with 422. Set `UNPAYWALL_EMAIL` env var in wrangler.toml.
15. **Vibe entries use synthetic URLs** - Articles with `source: 'vibe'` use `keeper://vibe/{uuid}` as their URL since the `url` column is NOT NULL. These have no external link.
16. **Auth token header only** - Query parameter `?token=` support was removed for security. All clients must use `Authorization: Bearer` header.
17. **DOMPurify required** - Loaded from `public/vendor/purify.min.js` (vendored, not CDN). If it fails to load, `sanitizeHtml()` falls back to stripping all HTML tags, so the reader silently renders plain text — that flattening is the tell. pdf.js's main module and worker in the same directory must stay on matching versions.
18. **Source filter includes vibes** - Four source filter buttons: All / Web / Zotero / Vibes. Vibe entries hide reading status, "Open original" link, and AI insights section in the reader.
19. **CORS is derived, not hardcoded** - The allowlist is built per-request from the Worker's own origin plus `http://localhost:8787`. Set `ALLOWED_ORIGINS` (comma-separated) in `wrangler.toml` only for extra origins like a custom domain. Don't reintroduce a hardcoded deployment URL. Extension schemes are allowed in addition, since a `chrome-extension://` origin cannot be derived.
20. **Extensions ship with no server URL** - `DEFAULT_SERVER` is `''` in all extension scripts; the URL and token are entered in the extension's options page and stored in extension storage. Both Chrome and Firefox send `Authorization: Bearer`.
21. **The bookmarklet carries no token** - `public/bookmarklet.html` builds a snippet that opens `/mobile.html?url=…` on the Keeper origin, where the save page reads the token from localStorage itself. It survives token changes and needs re-dragging only if the Worker URL changes. It cannot POST to `/api/articles` directly: that is a cross-origin preflighted request from whatever site you are reading, which the CORS allowlist rejects by design.
22. **`think: false` is required** - Reasoning-capable models (gemma4, qwen3, deepseek-r1) emit a thinking trace that `ollama.js` does not render as output (the stream loop reads `chunk.response`). Without `think: false` the UI shows nothing while the model burns tokens and grows the KV cache — indistinguishable from a hang. `generate()` also passes `onThinking` so a model that ignores the flag surfaces as progress rather than silence, and `num_predict` defaults to 1024 rather than unlimited for the same reason.
23. **Tags are case-sensitive in D1, so the code compensates** - `tags.name` is `UNIQUE` without `NOCASE`. `tagDb.create()` reuses an existing case variant (exact match first), and the tag field always commits the stored spelling. Typo checks are client-side only (`tagtools.js`); the server never rejects an unusual tag
24. **Firefox for Android has no Web Share Target** - Keeper can't appear in Firefox's share menu as a web page. The routes are: install the PWA via Chrome (its WebAPK shows in the system share sheet, which Firefox uses), the clipboard paste on `/mobile.html`, or the Firefox extension (manifest declares `gecko_android`; needs AMO signing). See EXTENSIONS.md
25. **The save page must not close before the save lands** - closing the page mid-request can cancel the Worker. `applyTags()` in `mobile.html` always awaits the save promise first, and runs one at a time (`applyChain`). If the page closes anyway, the queued details (`savedetails.js`) make the save again on the next visit. A new detail field on the save page must go into `currentFields()`, `diff()` and `requests()`, or leaving the page will drop it
26. **There is no Archive: "Done" is a reading status** - Done is the Library's *Read* segment in the UI (segment control, `VIEW_NAMES`, empty states); everything internal still says done (`currentView === 'done'`, `data-segment="done"`, `done=true`, `DONE_STATUSES`, `DONE_SQL`) to keep merges with upstream easy — rename labels only. My list is the *Unread* segment (`unread`). Buttons where "Done" means finish/close (`#tidyCloseBtn`, `#zxCloseBtn`, `mobile.html` `#doneBtn`) stay "Done". My list shows `unread`/`reading` (and `NULL`); Done shows `read`/`reviewed` (`DONE_STATUSES` in `src/database.js`, mirrored in `public/app.js` — a test keeps the two equal). The tick button sets `read`; "Move back to My list" sets `unread`. The Pocket-era `archived` column is still in the table but nothing reads or writes it: migration 0004 turned every archived-but-unfinished article into `read`, so the flag and the status could no longer disagree. Existing installs must apply it after pulling (`npx wrangler d1 migrations apply keeper-db --remote`) or archived articles reappear in My list. Don't reintroduce a second "done" flag. Sidebar counts come from `GET /api/articles/counts`, not from the loaded list (which only ever holds one view, so counting it showed 0 for the others)
27. **Notes live in the FTS index** - migration 0005 recreated `articles_fts` with a `note` column and rebuilt it. Write notes only through `articleDb.updateNote()` (same remove → write → insert ordering as Gotcha 2). Existing installs must apply 0005 after pulling. A link saved again with a note appends it below the existing note rather than replacing it (`appendNote()` in `app.js`, `KeeperSaveDetails.noteToWrite()` for `mobile.html`). On phones, Notes is in the bottom bar (the slot Read left when it became a Library segment); the drawer has no view list
28. **Frontend scripts share one global scope** - `tagtools.js`, `share.js`, `ollama.js` and `app.js` are plain `<script>`s, so two top-level `let`/`const` with the same name is a SyntaxError that stops the whole later file from running (the app loads but nothing works). `node --check` per file can't catch it. Prefix module-private names (`ollama.js` uses `promptProfile`, not `researchProfile`)
29. **Claude's angle is in the FTS index too** - migration 0007 recreated `articles_fts` with `claude_angle` and rebuilt it, like 0005. Write it only through `articleDb.updateClaudeAngle()`. Existing installs must apply 0007 after pulling. Keep it out of `takePrompt()`, `getArticleSet()` and the Claude prompts — it is not the reader's take
30. **New article text fields must reach the Zotero note** - whenever a text field is added to `articles` (or `article_insights`), add it to `buildItemNote()` in `src/zoteroexport.js` and to the columns `getExportArticles()` in `database.js` loads, with a test in `test/zoteroexport.test.mjs`. Send to Zotero promises "everything written about the article in Keeper"; a field left out silently goes missing from the user's Zotero notes
31. **Never test for "no text" by hand** - use `KeeperText.hasFullText()` / `hasTextToAnalyse()` (or `src/textstate.js` on the server). `!article.content` misses the fetch-failed stand-in, which *is* content, and `word_count` is 0 for some real imports. A new place that sends text to a model must check first and say "paste the text first", never send a title alone as if it were the article. Existing installs must apply 0009 after pulling
32. **Card gestures and the card click handler** - `renderArticles()` attaches a click listener to every card; `swipe.js` swallows the click that ends a swipe or long-press with a *capture* listener on `#articlesList` (and `stopImmediatePropagation`). A new card-level action must keep working through that: test a tap right after a long-press. A swiped card is translated in place with a `.swipe-bg` sibling under it, so `#articlesList` must stay `position: relative`
33. **New layers must be visible to the back stack** - a new modal gets it for free if it is a `.modal` toggled with `hidden`. Anything else that covers the list (a new panel, a full-screen mode) must be added to the `layers` list in `initBackNavigation()` with `isOpen()`/`close()` and an element whose `class` changes when it opens, or Android's back gesture will leave the app from it. Never call `history.pushState`/`back` for a layer directly — the stack would drift

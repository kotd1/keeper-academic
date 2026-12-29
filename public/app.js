// The Library is one view with three segments — Unread | Read | All — which
// are the views 'unread', 'done' and 'all' internally (data-view and API
// names unchanged). The segment is remembered for the session; a new
// session opens on Unread.
const LIBRARY_VIEWS = ['unread', 'done', 'all'];
const SEGMENT_KEY = 'keeper_library_segment';
let librarySegment = (() => {
  try { const s = sessionStorage.getItem(SEGMENT_KEY); return LIBRARY_VIEWS.includes(s) ? s : 'unread'; } catch { return 'unread'; }
})();
let currentView = librarySegment;
let currentTag = null;
let currentSource = '';
// List order (the sort control). Remembered across sessions; searches keep
// their own choice, which can also be Relevance.
const SORT_KEY = 'keeper_sort';
const SEARCH_SORT_KEY = 'keeper_search_sort';
const LIST_SORTS = ['saved_desc', 'saved_asc', 'published_desc', 'published_asc'];
let currentSort = LIST_SORTS.includes(localStorage.getItem(SORT_KEY)) ? localStorage.getItem(SORT_KEY) : 'saved_desc';
let currentSearchSort = [...LIST_SORTS, 'relevance'].includes(localStorage.getItem(SEARCH_SORT_KEY)) ? localStorage.getItem(SEARCH_SORT_KEY) : 'relevance';
let searchResults = null; // the last search's results, in relevance order
let currentArticle = null;
let allArticles = [];
let allTags = [];
let zoteroPreviewItems = [];
let tagFields = {}; // chip tag fields from tagtools.js, keyed by where they live

const ICONS = {
  star: '<svg class="icon" aria-hidden="true"><use href="#i-star"/></svg>',
  done: '<svg class="icon" aria-hidden="true"><use href="#i-done"/></svg>',
  undo: '<svg class="icon" aria-hidden="true"><use href="#i-undo"/></svg>'
};

// "Done" is a reading status, not a separate flag: read and reviewed articles
// leave My list for the Done view. Mirrors DONE_STATUSES in src/database.js.
const DONE_STATUSES = ['read', 'reviewed'];
const isDone = (article) => DONE_STATUSES.includes(article.reading_status);
const doneLabel = (done) => done ? 'Mark as unread' : 'Mark as read';

// --- Auth helpers ---
function getToken() {
  return localStorage.getItem('keeper_token') || '';
}

function authFetch(url, options = {}) {
  const token = getToken();
  if (token) {
    options.headers = options.headers || {};
    options.headers['Authorization'] = `Bearer ${token}`;
  }
  return fetch(url, options).then(res => {
    if (res.status === 401) {
      localStorage.removeItem('keeper_token');
      showLoginScreen();
      throw new Error('Unauthorized');
    }
    return res;
  });
}

function showLoginScreen() {
  document.getElementById('loginScreen').classList.remove('hidden');
  document.querySelector('.app').style.display = 'none';
}

async function checkAuth() {
  const token = getToken();
  try {
    const res = await fetch('/api/tags', {
      headers: token ? { 'Authorization': `Bearer ${token}` } : {}
    });
    if (res.status === 401) {
      showLoginScreen();
      return false;
    }
    return true;
  } catch {
    return true; // network error, try anyway
  }
}

function initLogin() {
  const loginBtn = document.getElementById('loginBtn');
  const loginInput = document.getElementById('loginToken');
  const loginError = document.getElementById('loginError');

  async function attemptLogin() {
    const token = loginInput.value.trim();
    if (!token) return;

    try {
      const res = await fetch('/api/tags', {
        headers: { 'Authorization': `Bearer ${token}` }
      });
      if (res.status === 401) {
        loginError.style.display = 'block';
        return;
      }
      localStorage.setItem('keeper_token', token);
      // A link shared to mobile.html before logging in waits here; take the
      // user straight back to it.
      const pending = localStorage.getItem('keeper_pending_url');
      if (pending) {
        localStorage.removeItem('keeper_pending_url');
        window.location.href = '/mobile.html?url=' + encodeURIComponent(pending);
        return;
      }
      document.getElementById('loginScreen').classList.add('hidden');
      document.querySelector('.app').style.display = 'flex';
      loginError.style.display = 'none';
      initEventListeners();
      initBackNavigation();
      loadArticles();
      loadTags();
      replaySavePageDetails();
    } catch {
      loginError.style.display = 'block';
    }
  }

  // The button is the form's submit button, so Enter and tap both land here.
  loginBtn.closest('form').addEventListener('submit', attemptLogin);
}

// Initialize app
document.addEventListener('DOMContentLoaded', async () => {
  initLogin();
  const authed = await checkAuth();
  if (!authed) {
    document.getElementById('loginToken').focus();
    return;
  }

  initEventListeners();
  initBackNavigation();
  loadArticles();
  loadTags();
  replaySavePageDetails();
});

// Tags / note / "Already read" the save page (mobile.html) couldn't send
// before it closed (savedetails.js); send them now and refresh if any went.
async function replaySavePageDetails() {
  if (!window.KeeperSaveDetails || !KeeperSaveDetails.readQueue(localStorage).length) return;
  try {
    const sent = await KeeperSaveDetails.replayPending((path, options = {}) => authFetch(path, options), localStorage);
    if (sent) { refreshList(); loadTags(); }
  } catch { /* stays queued for next time */ }
}

// --- Back navigation (Android back gesture, browser Back) -------------------
// Each open layer is one history entry (public/layers.js); Back closes the
// topmost. Layers are found by their classes, so every place that shows or
// hides one is covered without changes. Bottom to top:
function initBackNavigation() {
  if (backStack) return; // once, whichever way the app started (login or token)
  const byId = (id) => document.getElementById(id);
  const sidebar = document.querySelector('.sidebar');
  // Modals that need more than hiding (abort a run, ask before stopping).
  const modalClose = {
    setModal: closeSetModal,
    zoteroExportModal: closeZoteroExport,
    noTextModal: () => closeNoTextModal(),
    saveSheet: closeSaveSheet
  };
  const layers = [
    // Away from My list (another view, a tag or a source filter): one entry
    // under every other layer; hopping between views keeps that one entry.
    { key: 'view', bottom: true, el: null, isOpen: () => !isHomeView(), close: goHome },
    { key: 'select', el: byId('articlesList'), isOpen: () => selectMode, close: () => setSelectMode(false) },
    { key: 'sidebar', el: sidebar, isOpen: () => sidebar.classList.contains('sidebar-open'), close: closeSidebar },
    { key: 'reader', el: byId('readerPanel'), isOpen: () => !byId('readerPanel').classList.contains('hidden'), close: closeReader },
    ...[...document.querySelectorAll('.modal')].map(el => ({
      key: el.id,
      el,
      isOpen: () => !el.classList.contains('hidden'),
      close: modalClose[el.id] || (() => el.classList.add('hidden'))
    }))
  ];
  backStack = KeeperLayers.create({ history, layers });
  const observer = new MutationObserver(() => backStack.sync());
  for (const { el } of layers) if (el) observer.observe(el, { attributes: true, attributeFilter: ['class'] });
  window.addEventListener('popstate', (e) => backStack.onPopState(e.state));
  backStack.init();
}

let backStack = null;

// The Library (any segment) with no tag or source filter is home: Back from
// anywhere else comes here, and Back from here leaves the app. Switching
// segments adds no history entry.
function isHomeView() {
  return LIBRARY_VIEWS.includes(currentView) && !currentTag && !currentSource;
}

// Back from another view: the Library in its segment, unfiltered, scrolled
// where it was.
let homeScroll = 0;
let restoreHomeScroll = false;
let wasHome = true;
function goHome() {
  restoreHomeScroll = true;
  currentSource = '';
  document.querySelectorAll('.source-filter-btn').forEach(b => b.classList.toggle('active', b.dataset.source === ''));
  setView(librarySegment); // also resets the tag and the nav / bottom bar
}

let listenersReady = false;

function initEventListeners() {
  if (listenersReady) return;
  listenersReady = true;

  // Tag fields with suggestions and typo checks (public/tagtools.js).
  // The sidebar form submits itself (see index.html); Enter on an empty tag
  // field saves as well.
  const getTags = () => allTags;
  tagFields.add = KeeperTags.attach(document.getElementById('addTagsInput'), {
    getTags, onSubmit: addArticle
  });
  tagFields.sheet = KeeperTags.attach(document.getElementById('sheetTags'), {
    getTags, quickContainer: document.getElementById('sheetQuickTags'),
    onSubmit: () => document.getElementById('saveSheetForm').requestSubmit()
  });
  tagFields.modal = KeeperTags.attach(document.getElementById('tagInput'), {
    getTags, quickContainer: document.getElementById('tagModalQuick'), onSubmit: addTags
  });

  // Navigation: the sidebar list on wide screens, the bottom bar on phones.
  document.querySelectorAll('.nav-item, .bottom-item[data-view]').forEach(item => {
    item.addEventListener('click', (e) => {
      e.preventDefault();
      setView(item.dataset.view === 'library' ? librarySegment : item.dataset.view);
    });
  });
  document.querySelectorAll('#librarySegments .segment').forEach(btn => {
    btn.addEventListener('click', () => setSegment(btn.dataset.segment));
  });
  renderViewChrome();
  document.getElementById('bottomMoreBtn').addEventListener('click', toggleSidebar);
  document.getElementById('bottomSaveBtn').addEventListener('click', openSaveSheet);

  // Save sheet
  document.getElementById('saveSheetForm').addEventListener('submit', (e) => {
    e.preventDefault();
    saveFromSheet();
  });
  document.getElementById('sheetCancelBtn').addEventListener('click', closeSaveSheet);
  document.getElementById('sheetPasteBtn').addEventListener('click', pasteIntoSheet);

  // Tags: filter and tidy
  document.getElementById('tagFilter').addEventListener('input', renderTagList);
  document.getElementById('tidyTagsBtn').addEventListener('click', openTidyTags);
  document.getElementById('tidyCloseBtn').addEventListener('click', () => {
    document.getElementById('tidyModal').classList.add('hidden');
  });

  document.getElementById('readerTitle').addEventListener('click', startTitleEdit);
  document.getElementById('readerTitleEdit').addEventListener('click', startTitleEdit);
  const titleInput = document.getElementById('readerTitleInput');
  titleInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); saveTitleEdit(); }
    else if (e.key === 'Escape') { e.preventDefault(); cancelTitleEdit(); }
  });
  titleInput.addEventListener('blur', () => saveTitleEdit());

  // Escape closes the topmost sheet, then the reader, then the drawer.
  // A tap on the dimmed area around a modal closes it too.
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || e.defaultPrevented) return;
    const open = [...document.querySelectorAll('.modal:not(.hidden)')].pop();
    if (open) { open.classList.add('hidden'); return; }
    if (!document.getElementById('readerPanel').classList.contains('hidden')) { closeReader(); return; }
    if (selectMode) { setSelectMode(false); return; }
    closeSidebar();
  });
  // Only for the short sheets: a stray tap must not throw away a Range Vibe
  // or a Zotero preview.
  document.querySelectorAll('.modal.sheet, #tidyModal').forEach(modal => {
    modal.addEventListener('click', (e) => {
      if (e.target === modal) modal.classList.add('hidden');
    });
  });

  // Sort
  document.getElementById('sortSelect').addEventListener('change', (e) => {
    if (isSearching()) {
      currentSearchSort = e.target.value;
      localStorage.setItem(SEARCH_SORT_KEY, currentSearchSort);
      if (searchResults) renderArticles(sortArticles(searchResults, currentSearchSort));
    } else {
      currentSort = e.target.value;
      localStorage.setItem(SORT_KEY, currentSort);
      loadArticles();
    }
  });
  renderSortControl();

  // Search
  let searchTimeout;
  document.getElementById('searchInput').addEventListener('input', (e) => {
    clearTimeout(searchTimeout);
    searchTimeout = setTimeout(() => {
      if (e.target.value.trim()) {
        searchArticles(e.target.value);
      } else {
        loadArticles();
      }
    }, 300);
  });

  // View toggle
  document.querySelectorAll('.view-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.view-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      const layout = btn.dataset.layout;
      const list = document.getElementById('articlesList');
      list.className = layout === 'grid' ? 'articles-list grid-view' : 'articles-list list-view';
    });
  });

  // Mobile sidebar toggle
  document.getElementById('hamburgerBtn').addEventListener('click', toggleSidebar);
  document.getElementById('sidebarBackdrop').addEventListener('click', closeSidebar);

  // Reader panel
  document.getElementById('closeReader').addEventListener('click', closeReader);

  // Import modal
  document.getElementById('importBtn').addEventListener('click', () => {
    document.getElementById('modal').classList.remove('hidden');
  });
  document.getElementById('cancelImport').addEventListener('click', () => {
    document.getElementById('modal').classList.add('hidden');
  });
  document.getElementById('confirmImport').addEventListener('click', importFromPocket);

  // Tag modal
  document.getElementById('cancelTag').addEventListener('click', () => {
    document.getElementById('tagModal').classList.add('hidden');
  });
  document.getElementById('confirmTag').addEventListener('click', addTags);

  // Ollama settings modal
  document.getElementById('ollamaSettingsBtn').addEventListener('click', openOllamaSettings);
  document.getElementById('ollamaCancelBtn').addEventListener('click', () => {
    document.getElementById('ollamaModal').classList.add('hidden');
  });
  document.getElementById('ollamaSaveBtn').addEventListener('click', saveOllamaSettings);
  document.getElementById('ollamaTestBtn').addEventListener('click', testOllamaConnection);

  // Insights
  document.getElementById('generateInsightsBtn').addEventListener('click', generateArticleInsights);

  // Your take (notes). Ctrl/Cmd+Enter saves from any note box.
  document.getElementById('noteSaveBtn').addEventListener('click', saveNote);
  document.getElementById('noteCancelBtn').addEventListener('click', cancelNoteEdit);
  document.getElementById('claudeSaveBtn').addEventListener('click', saveClaudeAngle);
  document.getElementById('claudeCancelBtn').addEventListener('click', renderClaudeAngle);
  document.getElementById('setClaudeBtn').addEventListener('click', () => sendSetToClaude('copy'));
  document.getElementById('setClaudeFileBtn').addEventListener('click', () => sendSetToClaude('file'));
  document.getElementById('setZoteroBtn').addEventListener('click', () => {
    if (claudeSet) openZoteroExport({ ids: claudeSet.ids, tag: claudeSet.tag, label: claudeSet.label });
  });
  document.getElementById('selectionZoteroBtn').addEventListener('click', () => {
    if (selectedIds.size) openZoteroExport({ ids: [...selectedIds], label: `${selectedIds.size} selected articles`, fromSelection: true });
  });
  document.getElementById('zxSendBtn').addEventListener('click', runZoteroExport);
  // No saved text: paste it in the reader; the Claude export asks first.
  document.getElementById('pasteTextBtn').addEventListener('click', () => showPasteText());
  document.getElementById('replaceTextBtn').addEventListener('click', () => showPasteText({ replace: true }));
  document.getElementById('readerDateEditBtn').addEventListener('click', editPublishedDate);
  document.getElementById('readerPublishedInput').addEventListener('change', savePublishedDate);
  document.getElementById('readerPublishedInput').addEventListener('blur', () => {
    setTimeout(() => { document.getElementById('readerPublishedInput').hidden = true; renderReaderDates(); }, 150);
  });
  document.getElementById('pasteTextCancelBtn').addEventListener('click', renderNoTextNotice);
  document.getElementById('pasteTextSaveBtn').addEventListener('click', savePastedText);
  document.getElementById('noTextCancelBtn').addEventListener('click', () => closeNoTextModal());
  document.getElementById('noTextAnywayBtn').addEventListener('click', () => closeNoTextModal('anyway'));
  document.getElementById('noTextPasteBtn').addEventListener('click', () => closeNoTextModal('paste'));
  document.getElementById('zxCloseBtn').addEventListener('click', closeZoteroExport);
  const onCtrlEnter = (el, fn) => el.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); fn(); }
  });
  onCtrlEnter(document.getElementById('noteInput'), saveNote);
  onCtrlEnter(document.getElementById('addNoteInput'), addArticle);
  onCtrlEnter(document.getElementById('sheetNote'), () => document.getElementById('saveSheetForm').requestSubmit());

  // Range Vibe
  document.getElementById('rangeVibeBtn').addEventListener('click', () => {
    document.getElementById('rangeVibeResult').style.display = 'none';
    document.getElementById('rangeVibeModal').classList.remove('hidden');
  });
  document.getElementById('rangeVibeCloseBtn').addEventListener('click', () => {
    document.getElementById('rangeVibeModal').classList.add('hidden');
  });
  document.querySelectorAll('.range-preset').forEach(btn => {
    btn.addEventListener('click', () => {
      const days = parseInt(btn.dataset.days);
      runRangeVibe(days);
    });
  });
  document.getElementById('rangeVibeCustomBtn').addEventListener('click', () => {
    const start = document.getElementById('rangeStart').value;
    const end = document.getElementById('rangeEnd').value;
    if (!start || !end) { showToast('Select both dates'); return; }
    runRangeVibe(null, new Date(start).getTime(), new Date(end + 'T23:59:59').getTime());
  });

  // Batch insights
  document.getElementById('batchInsightsBtn').addEventListener('click', startBatchInsights);

  // Source filters
  document.querySelectorAll('.source-filter-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.source-filter-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      currentSource = btn.dataset.source;
      closeSidebar();
      loadArticles();
    });
  });

  // Type override in the reader
  document.getElementById('readerTypeSelect').addEventListener('change', async (e) => {
    if (!currentArticle) return;
    const article = currentArticle;
    const previous = article.content_type;
    const type = e.target.value;
    try {
      const res = await authFetch(`/api/articles/${article.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content_type: type })
      });
      if (!res.ok) throw new Error('save failed');
      article.content_type = type;
      const row = allArticles.find(a => a.id === article.id);
      if (row) row.content_type = type;
      showToast(`Type: ${KeeperContentType.LABELS[type]}`);
      // Under News or Social, an article that changed type leaves the list.
      if (currentSource === 'news' || currentSource === 'social') loadArticles();
    } catch {
      e.target.value = previous || KeeperContentType.classify(article.url, article.source);
      showToast("Couldn't change the type — try again");
    }
  });

  // Reading status
  document.getElementById('readingStatusSelect').addEventListener('change', async (e) => {
    if (!currentArticle) return;
    try {
      await authFetch(`/api/articles/${currentArticle.id}/reading-status`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: e.target.value })
      });
      currentArticle.reading_status = e.target.value;
      renderDoneButton();
      showToast(`Status: ${e.target.value}`);
      loadArticles();
    } catch {
      showToast('Failed to update reading status');
    }
  });

  // Zotero
  document.getElementById('zoteroBtn').addEventListener('click', openZoteroModal);
  document.getElementById('zoteroCloseBtn').addEventListener('click', () => {
    document.getElementById('zoteroModal').classList.add('hidden');
  });
  document.getElementById('zoteroTestBtn').addEventListener('click', testZoteroConnection);
  document.getElementById('zoteroSaveBtn').addEventListener('click', saveZoteroSettings);
  document.getElementById('zoteroDisconnectBtn').addEventListener('click', disconnectZotero);

  // Zotero import tabs
  document.querySelectorAll('.zotero-tab').forEach(tab => {
    tab.addEventListener('click', () => {
      document.querySelectorAll('.zotero-tab').forEach(t => t.classList.remove('active'));
      tab.classList.add('active');
      document.querySelectorAll('.zotero-tab-content').forEach(c => c.style.display = 'none');
      document.getElementById('zoteroTab' + capitalize(tab.dataset.tab)).style.display = 'flex';
    });
  });

  document.getElementById('zoteroPreviewDateBtn').addEventListener('click', previewZoteroByDate);
  document.getElementById('zoteroPreviewCollBtn').addEventListener('click', previewZoteroByCollection);
  document.getElementById('zoteroPreviewSearchBtn').addEventListener('click', previewZoteroBySearch);
  document.getElementById('zoteroImportBtn').addEventListener('click', importSelectedZotero);
  document.getElementById('zoteroSelectAll').addEventListener('change', (e) => {
    document.querySelectorAll('.zotero-preview-item input[type="checkbox"]').forEach(cb => {
      cb.checked = e.target.checked;
    });
  });

  // Check Ollama status on load
  updateOllamaStatus();

  // Select articles and analyze them together (or a whole tag)
  document.getElementById('selectModeBtn').addEventListener('click', () => setSelectMode(!selectMode));
  initCardGestures();
  // Leaving select mode: Clear, deselecting the last card, Esc, the back
  // gesture, or finishing a batch action. There is no separate Done button.
  document.getElementById('selectionClearBtn').addEventListener('click', () => setSelectMode(false));
  document.getElementById('selectionReadBtn').addEventListener('click', markSelectionRead);
  document.getElementById('selectionAnalyseBtn').addEventListener('click', () => {
    const ids = [...selectedIds];
    analyseSet({ ids, label: `${ids.length} selected articles` });
    setSelectMode(false); // the Analyze window has the set now
  });
  document.getElementById('setCloseBtn').addEventListener('click', closeSetModal);
  document.getElementById('setSaveBtn').addEventListener('click', saveSetAnalysis);

  // Research profile
  document.getElementById('profileBtn').addEventListener('click', openProfile);
  document.getElementById('profileCancelBtn').addEventListener('click', () => {
    document.getElementById('profileModal').classList.add('hidden');
  });
  document.getElementById('profileSaveBtn').addEventListener('click', saveProfile);
  document.getElementById('profileInput').addEventListener('input', updateProfileCount);
  loadProfile();
}

async function addArticle() {
  const input = document.getElementById('urlInput');
  const url = KeeperShare.extractUrl(input.value) || input.value.trim();
  if (!url) { input.focus(); return; }

  const noteInput = document.getElementById('addNoteInput');
  const readBox = document.getElementById('addAlreadyRead');
  if (await saveArticle(url, tagFields.add.getValues(), noteInput.value, { read: readBox.checked })) {
    input.value = '';
    noteInput.value = '';
    readBox.checked = false;
    tagFields.add.clear();
  }
}

// POST a link with tags and (optionally) your take. Returns true when the
// link is in the library afterwards — including when it was already there, in
// which case the tags and note are added to the existing entry rather than
// dropped. read: "Already read" — saved straight to the Read view (an
// existing entry is marked read too, by the server).
async function saveArticle(url, tags, note = '', { read = false } = {}) {
  note = (note || '').trim();
  try {
    showToast('Saving…');
    const response = await authFetch('/api/articles', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url, tags, note: note || undefined, readingStatus: read ? 'read' : undefined })
    });

    if (response.status === 409) {
      const { id } = await response.json();
      const added = [];
      if (id && tags.length) {
        for (const tag of tags) {
          await authFetch(`/api/articles/${id}/tags`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ tag })
          });
        }
        added.push('tags');
      }
      if (id && note && await appendNote(id, note)) added.push('your take');
      // The server already marked it read when asked to ("Already read").
      const parts = [added.length ? `Added ${added.join(' and ')}` : '', read ? 'Marked it read' : ''].filter(Boolean);
      showToast(parts.length
        ? `Already in your library. ${parts.join(' · ')}.`
        : 'Already in your library', { saved: parts.length > 0 });
      loadArticles();
      loadTags();
      return true;
    }

    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      throw new Error(error.error || `server answered ${response.status}`);
    }

    showToast(read ? 'Saved to Read' : 'Saved to Unread', { saved: true });
    loadArticles();
    loadTags();
    return true;
  } catch (error) {
    showToast('Not saved: ' + error.message);
    return false;
  }
}

// --- Save sheet (phones; the bottom bar's Save button) ---

function openSaveSheet() {
  closeSidebar();
  document.getElementById('sheetUrl').value = '';
  document.getElementById('sheetNote').value = '';
  document.getElementById('sheetAlreadyRead').checked = false;
  tagFields.sheet.clear();
  document.getElementById('saveSheet').classList.remove('hidden');
  document.getElementById('sheetUrl').focus();
}

function closeSaveSheet() {
  document.getElementById('saveSheet').classList.add('hidden');
}

// One tap instead of long-press → Paste. Firefox for Android shows its own
// small "Paste" confirmation the first time; that is the browser, not us.
async function pasteIntoSheet() {
  const field = document.getElementById('sheetUrl');
  try {
    const text = await navigator.clipboard.readText();
    const url = KeeperShare.extractUrl(text);
    if (url) {
      field.value = url;
      tagFields.sheet.focus();
    } else {
      showToast('The clipboard has no link in it');
      field.focus();
    }
  } catch {
    showToast('This browser did not allow reading the clipboard. Long-press the field to paste.');
    field.focus();
  }
}

async function saveFromSheet() {
  const field = document.getElementById('sheetUrl');
  const url = KeeperShare.extractUrl(field.value);
  if (!url) {
    showToast('That does not look like a link');
    field.focus();
    return;
  }
  const btn = document.getElementById('sheetSaveBtn');
  btn.disabled = true;
  btn.textContent = 'Saving…';
  try {
    const read = document.getElementById('sheetAlreadyRead').checked;
    if (await saveArticle(url, tagFields.sheet.getValues(), document.getElementById('sheetNote').value, { read })) closeSaveSheet();
  } finally {
    btn.disabled = false;
    btn.textContent = 'Save';
  }
}

// --- Views ---

function setView(view) {
  currentView = view;
  currentTag = null;
  if (LIBRARY_VIEWS.includes(view)) rememberSegment(view);
  renderViewChrome();
  closeSidebar();
  closeReader();
  loadArticles();
  renderTagList();
}

// A Library segment: a tag or source filter stays on.
function setSegment(segment) {
  if (!LIBRARY_VIEWS.includes(segment) || segment === currentView) return;
  currentView = segment;
  rememberSegment(segment);
  renderViewChrome();
  loadArticles();
}

function rememberSegment(segment) {
  librarySegment = segment;
  try { sessionStorage.setItem(SEGMENT_KEY, segment); } catch { /* private mode */ }
}

// Nav / bottom bar highlight and the segment control for the current view.
function renderViewChrome() {
  const inLibrary = LIBRARY_VIEWS.includes(currentView);
  const navView = inLibrary ? 'library' : currentView;
  document.querySelectorAll('.nav-item, .bottom-item[data-view]').forEach(i => {
    i.classList.toggle('active', i.dataset.view === navView);
  });
  const segs = document.getElementById('librarySegments');
  segs.hidden = !inLibrary;
  segs.querySelectorAll('.segment').forEach(b => {
    const on = b.dataset.segment === currentView;
    b.classList.toggle('active', on);
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
  });
}

const VIEW_NAMES = { unread: 'Unread', done: 'Read', all: 'All', favorites: 'Favorites', notes: 'Notes' };

function renderActiveFilter() {
  const bar = document.getElementById('activeFilter');
  if (!currentTag) {
    bar.hidden = true;
    bar.textContent = '';
    return;
  }
  bar.innerHTML = `<span>Tagged</span><span class="tag"><span>${escapeHtml(currentTag)}</span></span>
    <button class="link-btn" type="button" onclick="filterByTag('${escapeJsAttr(currentTag)}')">Show all</button>
    <button class="btn btn-secondary btn-small analyse-tag-btn" type="button" onclick="analyseSet({ tag: '${escapeJsAttr(currentTag)}', label: 'tag “' + '${escapeJsAttr(currentTag)}' + '”' })">Analyze this tag</button>
    <button class="btn btn-secondary btn-small" type="button" onclick="openZoteroExport({ tag: '${escapeJsAttr(currentTag)}', label: 'tag “' + '${escapeJsAttr(currentTag)}' + '”' })">Send to Zotero</button>`;
  bar.hidden = false;
}

async function loadArticles() {
  const list = document.getElementById('articlesList');
  // Leaving home: remember the scroll, so Back can return to it. Then let
  // the back stack see the new view (initBackNavigation).
  const home = isHomeView();
  const leavingHome = wasHome && !home;
  if (leavingHome) homeScroll = list.scrollTop;
  if (!home) restoreHomeScroll = false;
  wasHome = home;
  if (backStack) backStack.sync();
  list.innerHTML = '<div class="loading">Loading...</div>';

  try {
    let url = '/api/articles?';

    if (currentView === 'unread') {
      url += 'done=false';
    } else if (currentView === 'favorites') {
      url += 'favorite=true';
    } else if (currentView === 'done') {
      url += 'done=true';
    } else if (currentView === 'all') {
      url += 'done=all';
    } else if (currentView === 'notes') {
      url += 'hasNote=true';
    }

    if (currentTag) {
      url += `&tag=${encodeURIComponent(currentTag)}`;
    }

    // The sidebar's All | News | Social | Vibes: Vibes is a source (saved
    // analyses), News and Social are content types. Other shows under All only.
    if (currentSource === 'vibe') {
      url += '&source=vibe';
    } else if (currentSource) {
      url += `&contentType=${encodeURIComponent(currentSource)}`;
    }

    url += `&sort=${currentSort}`;
    searchResults = null;
    renderSortControl();

    // Counts first-or-alongside, so an empty My list can tell "nothing saved"
    // apart from "everything is done".
    const [response] = await Promise.all([authFetch(url), updateCounts()]);
    allArticles = await response.json();

    renderArticles(allArticles);
    renderActiveFilter();
    if (home && restoreHomeScroll) {
      restoreHomeScroll = false;
      list.scrollTop = homeScroll;
    } else if (leavingHome) {
      list.scrollTop = 0; // another view starts at its top
    }
  } catch (error) {
    list.innerHTML = '<div class="error">Failed to load articles</div>';
  }
}

function isSearching() {
  return !!document.getElementById('searchInput').value.trim();
}

// The sort control: list sorts, plus Relevance while searching.
function renderSortControl() {
  const select = document.getElementById('sortSelect');
  if (!select) return;
  const searching = isSearching();
  let rel = select.querySelector('option[value="relevance"]');
  if (searching && !rel) {
    rel = new Option('Relevance', 'relevance');
    select.prepend(rel);
  } else if (!searching && rel) {
    rel.remove();
  }
  select.value = searching ? currentSearchSort : currentSort;
}

// Search results are sorted here (the server returns them by relevance);
// lists are sorted by the server with the same rules: no publication date
// goes last.
function sortArticles(articles, sort) {
  if (!sort || sort === 'relevance') return articles;
  const [field, dir] = sort.split('_');
  const key = field === 'published' ? 'published_at' : 'created_at';
  const sign = dir === 'asc' ? 1 : -1;
  return [...articles].sort((a, b) => {
    const av = a[key], bv = b[key];
    if (av == null && bv == null) return sign * ((a.created_at || 0) - (b.created_at || 0));
    if (av == null) return 1;
    if (bv == null) return -1;
    return sign * (av - bv) || sign * ((a.created_at || 0) - (b.created_at || 0));
  });
}

// --- Dates ---------------------------------------------------------------
// "12 Dec 2026". Month names spelled out here, not Intl (which writes "Sept"
// in some locales). Local time.
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function formatDay(ms, { year = true } = {}) {
  const d = new Date(ms);
  return `${d.getDate()} ${MONTHS[d.getMonth()]}${year ? ` ${d.getFullYear()}` : ''}`;
}

// The card's one date: published if known, else "Saved 12 Dec" (with the
// year when it isn't this year).
function cardDateLabel(article) {
  if (article.published_at) return { text: formatDay(article.published_at), title: 'Published' };
  if (!article.created_at) return null;
  const thisYear = new Date(article.created_at).getFullYear() === new Date().getFullYear();
  return { text: `Saved ${formatDay(article.created_at, { year: !thisYear })}`, title: `Saved ${formatDay(article.created_at)} · publication date unknown` };
}

// <input type="date"> value for a stored date (local day).
function dateInputValue(ms) {
  if (!ms) return '';
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// Reader: "Published 12 Dec 2026 · Saved 14 Dec 2026", and a link to add or
// change the publication date (stored as 'manual').
function renderReaderDates() {
  const a = currentArticle;
  const el = document.getElementById('readerDates');
  const btn = document.getElementById('readerDateEditBtn');
  if (!a) return;
  const parts = [];
  if (a.published_at) parts.push(`Published ${formatDay(a.published_at)}`);
  if (a.created_at) parts.push(`Saved ${formatDay(a.created_at)}`);
  el.textContent = parts.join(' · ');
  el.title = a.published_at && a.published_source === 'manual' ? 'Publication date entered by you' : '';
  const editing = !document.getElementById('readerPublishedInput').hidden;
  btn.hidden = a.source === 'vibe' || editing;
  btn.textContent = a.published_at ? 'Edit date' : 'Add publication date';
}

function editPublishedDate() {
  if (!currentArticle) return;
  const input = document.getElementById('readerPublishedInput');
  input.value = dateInputValue(currentArticle.published_at);
  input.max = dateInputValue(Date.now());
  input.hidden = false;
  document.getElementById('readerDateEditBtn').hidden = true;
  input.focus();
  if (typeof input.showPicker === 'function') { try { input.showPicker(); } catch { /* needs a gesture */ } }
}

async function savePublishedDate(e) {
  const article = currentArticle;
  if (!article) return;
  const value = e.target.value;
  if (value === dateInputValue(article.published_at)) return;
  try {
    const res = await authFetch(`/api/articles/${article.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ published_at: value || null })
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || `server answered ${res.status}`);
    article.published_at = body.published_at;
    article.published_source = body.published_source;
    for (const r of [allArticles.find(x => x.id === article.id), searchResults && searchResults.find(x => x.id === article.id)]) {
      if (r) { r.published_at = body.published_at; r.published_source = body.published_source; }
    }
    showToast(value ? `Published ${formatDay(body.published_at)}` : 'Publication date removed', { saved: true });
    e.target.hidden = true;
    if (currentArticle === article) renderReaderDates();
    if (isSearching()) { if (searchResults) renderArticles(sortArticles(searchResults, currentSearchSort)); }
    else loadArticles();
  } catch (error) {
    showToast("Couldn't save the date: " + error.message);
  }
}

async function searchArticles(query) {
  const list = document.getElementById('articlesList');
  list.innerHTML = '<div class="loading">Searching...</div>';

  try {
    const response = await authFetch(`/api/articles/search?q=${encodeURIComponent(query)}`);
    searchResults = await response.json();
    renderSortControl();
    renderArticles(sortArticles(searchResults, currentSearchSort));
  } catch (error) {
    list.innerHTML = '<div class="error">Search failed</div>';
  }
}

// The articles the list is showing right now (a view, a tag or a search),
// minus any whose swipe-delete is still waiting out its Undo window.
let shownArticles = [];
// Reading status of every article seen in a list, so the selection bar can
// tell what "Mark as read" should do for articles picked in another view.
const statusById = new Map();

// What swiping right / the batch action does: in Unread mark read, in Read
// mark unread, elsewhere (All, Favorites, Notes, search) toggle.
function readTarget(articles) {
  if (currentView === 'unread') return 'read';
  if (currentView === 'done') return 'unread';
  const known = articles.filter(Boolean);
  return known.length && known.every(isDone) ? 'unread' : 'read';
}

function renderArticles(articles) {
  const list = document.getElementById('articlesList');
  articles = articles.filter(a => !pendingDeletes.has(a.id));
  shownArticles = articles;

  if (articles.length === 0) {
    list.innerHTML = emptyStateHtml();
    return;
  }

  for (const a of articles) statusById.set(a.id, a.reading_status || 'unread');
  list.innerHTML = articles.map(article => {
    const sourceBadge = article.source === 'zotero'
      ? '<span class="source-badge source-zotero">Zotero</span>'
      : article.source === 'vibe'
      ? '<span class="source-badge source-vibe">Vibe</span>'
      : article.zotero_key
      ? '<span class="source-badge source-inzotero" title="Sent to Zotero">In Zotero</span>'
      : '';
    const statusBadge = article.reading_status && article.reading_status !== 'unread'
      ? `<span class="reading-status-badge status-${escapeHtml(article.reading_status)}">${escapeHtml(article.reading_status)}</span>`
      : '';
    const fav = article.favorite ? 'Remove from favorites' : 'Add to favorites';
    // Blocked sites: no real title (show the site name and "Add title"), and
    // no text (a "No text saved" badge instead of the stand-in excerpt).
    const titleMissing = article.source !== 'vibe' && KeeperTitles.isMissingTitle(article);
    const shownTitle = titleMissing ? (siteLabel(article) || article.title || 'Untitled') : article.title;
    const noText = cardHasNoText(article);
    const excerpt = KeeperText.isPlaceholderExcerpt(article.excerpt) ? (article.abstract || '') : (article.excerpt || article.abstract || '');
    const done = isDone(article);
    const doneTitle = doneLabel(done);
    return `
    <div class="article-card${selectedIds.has(article.id) ? ' selected' : ''}${done && currentView === 'all' ? ' is-read' : ''}" data-id="${article.id}" dir="${textDir(`${titleMissing ? '' : article.title} ${excerpt}`)}">
      <input type="checkbox" class="card-select" tabindex="-1" aria-label="Select “${escapeHtml(shownTitle)}”" ${selectedIds.has(article.id) ? 'checked' : ''} />
      <div class="article-header">
        <h3 class="article-title${titleMissing ? ' title-missing' : ''}"${titleMissing ? '' : ` dir="${textDir(article.title)}"`}>${escapeHtml(shownTitle)}${titleMissing ? `<button type="button" class="add-title-btn" onclick="editTitleFromCard(${article.id})">Add title</button>` : ''}</h3>
        <div class="article-actions">
          <button onclick="toggleFavorite(${article.id}, ${article.favorite})" class="${article.favorite ? 'active' : ''}" aria-label="${fav}" title="${fav}" aria-pressed="${article.favorite ? 'true' : 'false'}">${ICONS.star}</button>
          <button onclick="toggleDone(${article.id}, ${done})" aria-label="${doneTitle}" title="${doneTitle}">${done ? ICONS.undo : ICONS.done}</button>
        </div>
      </div>
      <div class="article-meta">
        ${sourceBadge}
        ${article.site_name || article.publication ? `<span>${escapeHtml(article.site_name || article.publication)}</span>` : ''}
        ${(() => { const d = cardDateLabel(article); return d ? `<span class="card-date" dir="ltr" title="${escapeHtml(d.title)}">${escapeHtml(d.text)}</span>` : ''; })()}
        ${article.reading_time ? `<span>${article.reading_time} min</span>` : ''}
        ${noText ? '<span class="no-text-badge" title="The site blocked the download; open the article to paste its text">No text saved</span>' : ''}
        ${statusBadge}
      </div>
      ${excerpt ? `<div class="article-excerpt">${escapeHtml(truncate(excerpt, 200))}</div>` : ''}
      ${article.note ? `<div class="article-note" dir="${textDir(article.note)}"><span class="article-note-label">Your take</span> ${escapeHtml(truncate(article.note, 240))}</div>` : ''}
      ${article.tags ? `
        <div class="article-tags">
          ${article.tags.split(',').map(tag => `<span class="tag"><span onclick="filterByTag('${escapeJsAttr(tag)}')">${escapeHtml(tag)}</span><button class="tag-edit" onclick="event.stopPropagation();renameTag(${article.id},'${escapeJsAttr(tag)}')" title="Rename">✎</button><button class="tag-remove" onclick="event.stopPropagation();removeTag(${article.id},'${escapeJsAttr(tag)}')" title="Remove">×</button></span>`).join('')}
          <button class="add-tag-btn" onclick="openTagModal(${article.id})">+ Tag</button>
        </div>
      ` : `<div class="article-tags"><button class="add-tag-btn" onclick="openTagModal(${article.id})">+ Tag</button></div>`}
    </div>
  `;}).join('');

  // The selection bar's labels depend on the view ("Mark unread" in Read).
  if (selectMode) renderSelection();

  // Add click listeners to cards. In select mode a click picks the card.
  document.querySelectorAll('.article-card').forEach(card => {
    card.addEventListener('click', (e) => {
      // Desktop: Ctrl/Cmd+click starts select mode with this card selected
      // (on touch screens a long-press does this; see swipe.js).
      if (!selectMode && (e.ctrlKey || e.metaKey) && !e.target.closest('button') && !e.target.closest('.tag')) {
        e.preventDefault();
        setSelectMode(true);
        selectedIds.add(parseInt(card.dataset.id, 10));
        renderSelection();
        return;
      }
      if (selectMode) {
        if (e.target.closest('button') && !e.target.closest('.card-select')) return;
        toggleSelected(parseInt(card.dataset.id), card);
        return;
      }
      if (!e.target.closest('button') && !e.target.closest('.tag') && !e.target.closest('.card-select')) {
        openReader(parseInt(card.dataset.id));
      }
    });
  });
}

// The site's name for a card or the reader, without "www.".
function siteLabel(article) {
  const name = article.site_name || article.publication || '';
  if (name) return name.replace(/^www\./, '');
  try { return new URL(article.url).hostname.replace(/^www\./, ''); } catch { return ''; }
}

// "No text saved" on a card. The list carries no content (LIST_COLUMNS), so
// it reads text_source, which the server sets from KeeperText.hasFullText()
// whenever text is written; with content at hand, ask hasFullText() itself.
// Web articles only: a Zotero paper without full text still has its abstract.
function cardHasNoText(article) {
  if (article.source && article.source !== 'web') return false;
  if ('content' in article) return !KeeperText.hasFullText(article);
  return !article.text_source;
}

// An empty list is a prompt to act, and says which filter is emptying it.
function emptyStateHtml() {
  const search = document.getElementById('searchInput').value.trim();
  let title = 'Nothing saved yet';
  let text = 'Save a link and it will appear here, ready to read.';
  let action = '<button class="btn btn-primary" onclick="openSaveSheet()">Save a link</button>';
  if (search) {
    title = 'No matches';
    text = `Nothing in your library mentions “${escapeHtml(search)}”.`;
    action = '';
  } else if (currentTag) {
    title = 'Nothing here';
    text = `No ${currentView === 'done' ? 'read ' : currentView === 'unread' ? 'unread ' : ''}articles are tagged “${escapeHtml(currentTag)}”${currentSource ? ` under ${typeFilterLabel()}` : ''}.`;
    action = `<button class="btn btn-secondary" onclick="filterByTag('${escapeJsAttr(currentTag)}')">Show all articles</button>`;
  } else if (currentView === 'notes') {
    title = 'No notes yet';
    text = 'Write your take when you save a link, or open any article and add one under “Your take”. Annotated articles collect here.';
  } else if (currentView === 'favorites') {
    title = 'No favorites yet';
    text = 'Tap the star on an article to keep it here.';
    action = '';
  } else if (currentView === 'unread' && !currentSource && libraryCounts && libraryCounts.done > 0) {
    title = 'All caught up';
    text = `Nothing unread. ${libraryCounts.done === 1 ? 'One article is' : `${libraryCounts.done} articles are`} under Read.`;
    action = `<button class="btn btn-secondary" onclick="setSegment('all')">Show all</button>`;
  } else if (currentView === 'done' && !currentSource) {
    title = 'Nothing read yet';
    text = 'Mark an article as read (the ✓, or swipe right on a phone) — or set it to Reviewed — and it shows here.';
    action = '';
  } else if (currentView === 'all' && !currentSource) {
    title = 'Nothing saved yet';
    text = 'Save a link and it will appear here, ready to read.';
  } else if (currentSource) {
    title = `Nothing under ${typeFilterLabel()}`;
    text = currentSource === 'vibe'
      ? 'Saved analyses (Analyze this tag, Range Vibe) collect here.'
      : 'Choose All to see everything. Open an article and change its Type if it landed in the wrong place.';
    action = '';
  }
  return `<div class="empty-state"><h2>${title}</h2><p>${text}</p>${action}</div>`;
}

async function openReader(id) {
  try {
    const response = await authFetch(`/api/articles/${id}`);
    currentArticle = await response.json();

    showReaderTitle();
    document.getElementById('readerAuthor').textContent = currentArticle.author || '';
    document.getElementById('readerSite').textContent = currentArticle.site_name || currentArticle.publication || '';
    document.getElementById('readerTime').textContent = currentArticle.reading_time ? `${currentArticle.reading_time} min read` : '';
    renderReaderBody();
    // Only ever hand the browser an http(s) URL — Pocket/Zotero imports can
    // carry javascript: and data: URLs, which would execute on click.
    document.getElementById('originalLink').href = safeExternalHref(currentArticle.url);

    // Source badge
    const badge = document.getElementById('readerSourceBadge');
    if (currentArticle.source === 'zotero') {
      badge.textContent = 'Zotero';
      badge.className = 'source-badge source-zotero';
      badge.style.display = '';
    } else if (currentArticle.source === 'vibe') {
      badge.textContent = 'Vibe';
      badge.className = 'source-badge source-vibe';
      badge.style.display = '';
    } else {
      badge.style.display = 'none';
    }

    // Type: News / Social / Other, set from the domain; changing it here is
    // stored as an override (never re-classified). Vibes have no type.
    const typeSelect = document.getElementById('readerTypeSelect');
    typeSelect.value = KeeperContentType.isContentType(currentArticle.content_type)
      ? currentArticle.content_type
      : KeeperContentType.classify(currentArticle.url, currentArticle.source);
    document.getElementById('readerTypeWrap').style.display = currentArticle.source === 'vibe' ? 'none' : '';
    document.getElementById('readerPublishedInput').hidden = true;
    renderReaderDates();
    document.getElementById('replaceTextBtn').hidden = currentArticle.source === 'vibe';

    // Hide article-specific features for vibe entries
    const isVibe = currentArticle.source === 'vibe';
    document.getElementById('readingStatusSelect').style.display = isVibe ? 'none' : '';
    document.getElementById('originalLink').style.display = isVibe ? 'none' : '';
    document.getElementById('insightsSection').style.display = isVibe ? 'none' : '';
    document.getElementById('claudeSection').style.display = isVibe ? 'none' : '';

    // Academic metadata
    const acadMeta = document.getElementById('readerAcademicMeta');
    if (currentArticle.source === 'zotero' && (currentArticle.doi || currentArticle.publication || currentArticle.item_type)) {
      document.getElementById('readerDoi').textContent = currentArticle.doi || '';
      document.getElementById('readerDoi').dataset.label = currentArticle.doi ? 'DOI: ' : '';
      document.getElementById('readerPublication').textContent = currentArticle.publication || '';
      document.getElementById('readerPublication').dataset.label = currentArticle.publication ? 'Publication: ' : '';
      document.getElementById('readerItemType').textContent = currentArticle.item_type || '';
      document.getElementById('readerItemType').dataset.label = currentArticle.item_type ? 'Type: ' : '';
      acadMeta.style.display = '';
    } else {
      acadMeta.style.display = 'none';
    }

    // Fetch full text button for academic papers without content
    const fetchFullTextEl = document.getElementById('fetchFullTextRow');
    const hasMinimalContent = !currentArticle.content || currentArticle.word_count < 100;
    if (currentArticle.source === 'zotero' && hasMinimalContent && (currentArticle.doi || currentArticle.zotero_key)) {
      fetchFullTextEl.style.display = '';
      fetchFullTextEl.innerHTML = `
        <label class="btn btn-primary btn-small upload-pdf-btn">Upload PDF<input type="file" accept=".pdf" onchange="uploadPdf(this)" style="display:none;" /></label>
        <button class="btn btn-secondary btn-small" onclick="fetchFullText()">Auto-fetch</button>`;
    } else {
      fetchFullTextEl.style.display = 'none';
    }

    // Reading status
    document.getElementById('readingStatusSelect').value = currentArticle.reading_status || 'unread';

    // Update action buttons
    const favBtn = document.getElementById('favoriteBtn');
    favBtn.classList.toggle('active', currentArticle.favorite === 1);
    favBtn.setAttribute('aria-pressed', currentArticle.favorite === 1 ? 'true' : 'false');
    favBtn.setAttribute('aria-label', currentArticle.favorite ? 'Remove from favorites' : 'Add to favorites');
    renderDoneButton();
    favBtn.title = favBtn.getAttribute('aria-label');

    // Render tags
    const tagsContainer = document.getElementById('readerTags');
    if (currentArticle.tags) {
      tagsContainer.innerHTML = currentArticle.tags.split(',').map(tag =>
        `<span class="tag"><span>${escapeHtml(tag)}</span><button class="tag-edit" onclick="renameTag(${currentArticle.id},'${escapeJsAttr(tag)}')" title="Rename">✎</button><button class="tag-remove" onclick="removeTag(${currentArticle.id},'${escapeJsAttr(tag)}')" title="Remove">×</button></span>`
      ).join('') + '<button class="add-tag-btn" onclick="openTagModal(' + currentArticle.id + ')">+ Tag</button>';
    } else {
      tagsContainer.innerHTML = '<button class="add-tag-btn" onclick="openTagModal(' + currentArticle.id + ')">+ Tag</button>';
    }

    document.getElementById('readerPanel').classList.remove('hidden');

    renderNote();
    renderClaudeAngle();
    renderNoTextNotice();

    // Load AI insights
    loadInsights(currentArticle.id);
    updateOllamaStatus();

    // Setup action listeners
    document.getElementById('favoriteBtn').onclick = () => toggleFavorite(currentArticle.id, currentArticle.favorite);
    document.getElementById('doneBtn').onclick = () => toggleDone(currentArticle.id, isDone(currentArticle));
    document.getElementById('deleteBtn').onclick = () => deleteArticle(currentArticle.id);
  } catch (error) {
    showToast('Failed to load article');
  }
}

// --- Your take (notes) ---
//
// One note per article, written by you. Shown in the reader and on cards,
// searchable, and passed to the model with the article when generating
// insights, so the AI can respond to what you think.

function formatNoteDate(ts) {
  if (!ts) return '';
  return new Date(ts).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}

// Right-to-left when most letters are Hebrew/Arabic-script, so a Hebrew note
// that opens with an English term ("AI", a name) still reads right to left.
// (dir="auto" would go by the first letter only.)
const RTL_LETTERS = /[\u0590-\u05FF\u0600-\u06FF\u0700-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/g;
const LTR_LETTERS = /[A-Za-z\u00C0-\u024F\u0370-\u03FF\u0400-\u04FF]/g;
function textDir(text) {
  const s = String(text || '');
  const rtl = (s.match(RTL_LETTERS) || []).length;
  const ltr = (s.match(LTR_LETTERS) || []).length;
  return rtl > ltr ? 'rtl' : 'ltr';
}

// Plain text with paragraph breaks; no HTML from the note ever reaches the DOM.
function noteHtml(text) {
  return text.split(/\n{2,}/).map(p => `<p dir="${textDir(p)}">${escapeHtml(p).replace(/\n/g, '<br>')}</p>`).join('');
}

function renderNote() {
  const view = document.getElementById('noteView');
  const edit = document.getElementById('noteEdit');
  const date = document.getElementById('noteDate');
  const note = currentArticle && currentArticle.note;
  edit.hidden = true;
  view.hidden = false;
  document.getElementById('noteSection').dir = note ? textDir(note) : 'ltr';
  if (note) {
    date.textContent = formatNoteDate(currentArticle.note_updated_at);
    view.innerHTML = `<div class="note-text">${noteHtml(note)}</div>
      <div class="note-actions"><button type="button" class="btn btn-secondary btn-small" onclick="editNote()">Edit</button>
      <button type="button" class="link-btn" onclick="deleteNote()">Remove</button></div>`;
  } else {
    date.textContent = '';
    view.innerHTML = '<button type="button" class="btn btn-secondary btn-small" onclick="editNote()">Add your take</button>';
  }
}

function editNote() {
  const input = document.getElementById('noteInput');
  input.value = (currentArticle && currentArticle.note) || '';
  document.getElementById('noteSection').dir = 'ltr'; // the box itself follows what you type
  document.getElementById('noteView').hidden = true;
  document.getElementById('noteEdit').hidden = false;
  input.focus();
  input.setSelectionRange(input.value.length, input.value.length);
}

function cancelNoteEdit() {
  renderNote();
}

async function putNote(articleId, note) {
  const res = await authFetch(`/api/articles/${articleId}/note`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ note })
  });
  if (!res.ok) {
    const error = await res.json().catch(() => ({}));
    throw new Error(error.error || `server answered ${res.status}`);
  }
  return res.json();
}

async function saveNote() {
  if (!currentArticle) return;
  const articleId = currentArticle.id;
  const note = document.getElementById('noteInput').value.trim();
  if (note === (currentArticle.note || '')) { renderNote(); return; }
  const btn = document.getElementById('noteSaveBtn');
  btn.disabled = true;
  try {
    const updated = await putNote(articleId, note || null);
    if (currentArticle && currentArticle.id === articleId) {
      currentArticle.note = updated.note;
      currentArticle.note_updated_at = updated.note_updated_at;
      renderNote();
      markInsightsStale();
    }
    showToast(note ? 'Your take is saved' : 'Your take was removed', { saved: !!note });
    loadArticles();
  } catch (error) {
    showToast('Not saved: ' + error.message);
  } finally {
    btn.disabled = false;
  }
}

async function deleteNote() {
  if (!currentArticle || !currentArticle.note) return;
  if (!confirm('Remove your take on this article?')) return;
  document.getElementById('noteInput').value = '';
  await saveNote();
}

// --- Ask Claude (export) and Claude's angle ---
//
// No API: the prompt goes to the share sheet or clipboard and the reader
// pastes it into Claude, then can paste the answer back as "Claude's angle".
// Claude's angle is not the note and is never sent to the local model.

async function handToClaude(text) {
  const outcome = await KeeperClaude.deliver(text);
  if (outcome === 'copied') showToast('Copied — paste into Claude', { saved: true });
  else if (outcome === 'failed') showToast("Couldn't copy the prompt — your browser blocked the clipboard");
  return outcome;
}

async function sendArticleToClaude({ confirmed = false } = {}) {
  if (!currentArticle) return;
  if (!confirmed && !KeeperText.hasTextToAnalyse(currentArticle)) {
    // Paste first, or send title and link only? (closeNoTextModal decides)
    const partial = KeeperText.textState(currentArticle) === 'partial';
    document.getElementById('noTextModalTitle').textContent = partial ? 'Only part of the text saved' : 'No saved text';
    document.getElementById('noTextModalText').textContent = partial
      ? 'Only part of this article seems to have been saved. Paste the full text first, or send what was saved?'
      : 'This article has no saved text. Paste it first, or send title and link only?';
    document.getElementById('noTextModal').classList.remove('hidden');
    document.getElementById('noTextPasteBtn').focus();
    return;
  }
  const instructions = Ollama.researchAnglePrompt(researchProfile, 'prose');
  await handToClaude(KeeperClaude.articlePrompt(currentArticle, instructions));
}

function renderClaudeAngle() {
  const view = document.getElementById('claudeView');
  const angle = currentArticle && currentArticle.claude_angle;
  document.getElementById('claudeEdit').hidden = true;
  view.hidden = false;
  document.getElementById('claudeDate').textContent = angle ? formatNoteDate(currentArticle.claude_angle_updated_at) : '';
  const send = '<button type="button" class="btn btn-secondary btn-small" onclick="sendArticleToClaude()">Research angle in Claude</button>';
  if (angle) {
    view.innerHTML = `<div class="note-text claude-text">${noteHtml(angle)}</div>
      <div class="note-actions">${send}<button type="button" class="btn btn-secondary btn-small" onclick="editClaudeAngle()">Edit</button>
      <button type="button" class="link-btn" onclick="deleteClaudeAngle()">Remove</button></div>`;
  } else {
    view.innerHTML = `<div class="note-actions">${send}<button type="button" class="btn btn-secondary btn-small" onclick="editClaudeAngle()">Paste Claude's angle</button></div>`;
  }
}

function editClaudeAngle() {
  const input = document.getElementById('claudeInput');
  input.value = (currentArticle && currentArticle.claude_angle) || '';
  document.getElementById('claudeView').hidden = true;
  document.getElementById('claudeEdit').hidden = false;
  input.focus();
}

async function saveClaudeAngle() {
  if (!currentArticle) return;
  const articleId = currentArticle.id;
  const value = document.getElementById('claudeInput').value.trim();
  if (value === (currentArticle.claude_angle || '')) { renderClaudeAngle(); return; }
  const btn = document.getElementById('claudeSaveBtn');
  btn.disabled = true;
  try {
    const res = await authFetch(`/api/articles/${articleId}/claude-angle`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ claude_angle: value || null })
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || `server answered ${res.status}`);
    if (currentArticle && currentArticle.id === articleId) {
      currentArticle.claude_angle = body.claude_angle;
      currentArticle.claude_angle_updated_at = body.claude_angle_updated_at;
      renderClaudeAngle();
    }
    showToast(value ? "Claude's angle is saved" : "Claude's angle was removed", { saved: !!value });
  } catch (error) {
    showToast('Not saved: ' + error.message);
  } finally {
    btn.disabled = false;
  }
}

async function deleteClaudeAngle() {
  if (!currentArticle || !currentArticle.claude_angle) return;
  if (!confirm("Remove Claude's angle on this article?")) return;
  document.getElementById('claudeInput').value = '';
  await saveClaudeAngle();
}

// --- No saved text (blocked sites, paywalls) ---
//
// KeeperText.hasTextToAnalyse() (textstate.js) is the one test. With no text
// the reader says so and offers a paste box; Summarize and the research angle
// don't call the model; the Claude export asks first; set analyses list the
// articles concerned.

function renderReaderBody() {
  const a = currentArticle;
  let html;
  if (KeeperText.hasFullText(a)) html = a.content;
  else if (a.abstract) html = `<div class="abstract-display"><h3>Abstract</h3><p>${escapeHtml(a.abstract)}</p></div>`;
  else if (a.source === 'vibe') html = a.content || '';
  else html = ''; // the notice above says it; a fetch-failed stand-in is not text
  document.getElementById('readerBody').innerHTML = sanitizeHtml(html);
  document.getElementById('readerTime').textContent = a.reading_time ? `${a.reading_time} min read` : '';
}

// No text, or (KeeperText.isPartialText) only part of it: a teaser, a lead
// above a paywall. Both offer the paste box; "Replace text" opens it anyway.
function renderNoTextNotice() {
  const notice = document.getElementById('noTextNotice');
  const a = currentArticle;
  const show = !!a && a.source !== 'vibe' && !KeeperText.hasTextToAnalyse(a);
  const partial = show && KeeperText.textState(a) === 'partial';
  notice.hidden = !show;
  notice.classList.toggle('is-partial', partial);
  document.getElementById('noTextHeading').textContent = partial
    ? 'Only part of this article seems to have been saved'
    : 'No text saved from this site';
  document.getElementById('noTextMessage').textContent = partial
    ? 'Summarize and the research angle need the whole text. Open the original, copy the article and paste it here; it replaces what was saved.'
    : 'The site blocked Keeper, so only the title and link are saved. Summarize and the research angle need the text: open the original, copy the article and paste it here.';
  document.getElementById('pasteTextBtn').textContent = partial ? 'Paste the full text' : 'Paste the text';
  document.getElementById('noTextView').hidden = false;
  document.getElementById('noTextEdit').hidden = true;
}

function showPasteText({ replace = false } = {}) {
  const notice = document.getElementById('noTextNotice');
  const hasText = !!currentArticle && KeeperText.hasFullText(currentArticle);
  notice.hidden = false;
  document.getElementById('noTextView').hidden = true;
  document.getElementById('noTextEdit').hidden = false;
  document.getElementById('pasteTextLabel').textContent = (replace || hasText)
    ? 'The full text — it replaces what was saved'
    : "The article's text";
  document.getElementById('pastePublishedInput').value = dateInputValue(currentArticle && currentArticle.published_at);
  document.getElementById('pastePublishedInput').max = dateInputValue(Date.now());
  const input = document.getElementById('pasteTextInput');
  notice.scrollIntoView({ block: 'start', behavior: 'smooth' });
  input.focus({ preventScroll: true });
}

async function savePastedText() {
  if (!currentArticle) return;
  const articleId = currentArticle.id;
  const text = document.getElementById('pasteTextInput').value.trim();
  if (!text) { showToast('Paste the text first'); return; }
  const btn = document.getElementById('pasteTextSaveBtn');
  const date = document.getElementById('pastePublishedInput').value;
  const payload = { text };
  // The date field starts at the stored date; send it only if it changed.
  if (date !== dateInputValue(currentArticle.published_at)) payload.published_at = date || null;
  btn.disabled = true;
  try {
    const res = await authFetch(`/api/articles/${articleId}/text`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || `server answered ${res.status}`);
    document.getElementById('pasteTextInput').value = '';
    if (currentArticle && currentArticle.id === articleId) {
      currentArticle = { ...currentArticle, ...body };
      renderReaderBody();
      renderNoTextNotice();
      renderReaderDates();
      const insights = document.getElementById('insightsContent');
      if (insights && insights.querySelector('.no-text-inline')) insights.innerHTML = emptyInsightsHtml();
    }
    showToast(`Text saved — ${body.word_count.toLocaleString()} words`, { saved: true });
    loadArticles();
  } catch (error) {
    showToast('Not saved: ' + error.message);
  } finally {
    btn.disabled = false;
  }
}

function noTextToAnalyseHtml() {
  return `<p class="no-text-inline set-error">No text to analyze; paste the text first.</p>
    <div class="insights-actions"><button type="button" class="btn btn-primary btn-small" onclick="showPasteText()">Paste the text</button></div>`;
}

// choice: 'paste', 'anyway' or undefined (cancel).
function closeNoTextModal(choice) {
  document.getElementById('noTextModal').classList.add('hidden');
  if (choice === 'paste') showPasteText();
  else if (choice === 'anyway') sendArticleToClaude({ confirmed: true });
}

// Analyze window: name the articles with no text, numbered as in the prompt,
// each a link to open it and paste the text.
function renderSetNoText(articles) {
  const box = document.getElementById('setNoText');
  const rows = articles.map((a, i) => ({ a, n: i + 1 })).filter(({ a }) => a.has_text === false);
  if (!rows.length) { box.hidden = true; box.innerHTML = ''; return; }
  const item = ({ a, n }) => `<li>[${n}] <button type="button" class="link-btn" onclick="openFromSet(${a.id})" dir="${textDir(a.title || '')}">${escapeHtml(a.title || 'Untitled')}</button>${a.text_state === 'partial' ? ' <span class="set-partial">(only part saved)</span>' : ''}</li>`;
  const partial = rows.filter(({ a }) => a.text_state === 'partial').length;
  const lead = partial === rows.length
    ? `<strong>Only part of the text saved for ${rows.length === 1 ? 'one article' : `${rows.length} articles`}</strong> — the AI and Claude will treat ${rows.length === 1 ? 'it' : 'them'} as having no text.`
    : `<strong>No full text for ${rows.length === 1 ? 'one article' : `${rows.length} articles`}</strong> — the AI and Claude will see only ${rows.length === 1 ? 'its' : 'their'} title and link${partial ? ' (or the part that was saved)' : ''}.`;
  box.innerHTML = `<p>${lead} Open ${rows.length === 1 ? 'it' : 'each'} to paste the text first:</p><ul>${rows.map(item).join('')}</ul>`;
  box.hidden = false;
}

function openFromSet(id) {
  closeSetModal();
  openReader(id);
}

// The set currently shown in the Analyze window, for the Claude export:
// { ids, tag, label, prompt }. The prompt is built once, from the full texts
// (GET /api/articles/set?full=1), then reused by Copy and Download.
let claudeSet = null;

async function buildSetPromptForClaude() {
  if (claudeSet.prompt) return claudeSet.prompt;
  const query = claudeSet.ids ? `ids=${claudeSet.ids.join(',')}` : `tag=${encodeURIComponent(claudeSet.tag)}`;
  const res = await authFetch(`/api/articles/set?${query}&full=1`);
  if (!res.ok) throw new Error(`server answered ${res.status}`);
  const articles = (await res.json()).filter(a => a.source !== 'vibe');
  const orientation = Ollama.profileOrientation(researchProfile);
  claudeSet.prompt = KeeperClaude.setPrompt(articles, { label: claudeSet.label, orientation });
  return claudeSet.prompt;
}

// how: 'copy' (clipboard only — a whole set is too long for the Android
// share sheet) or 'file' (a .md file to attach in Claude).
async function sendSetToClaude(how) {
  if (!claudeSet) return;
  const buttons = document.querySelectorAll('#setClaudeActions button');
  buttons.forEach(b => { b.disabled = true; });
  try {
    const prompt = await buildSetPromptForClaude();
    if (how === 'file') {
      const name = KeeperClaude.download(prompt, claudeSet.label);
      showToast(`Saved ${name} — attach it in Claude`, { saved: true });
    } else {
      const outcome = await KeeperClaude.deliver(prompt, { share: false });
      if (outcome === 'copied') showToast('Copied — paste into Claude', { saved: true });
      else showToast("Couldn't copy — try Download as file");
    }
  } catch (error) {
    showToast("Couldn't load the texts: " + error.message);
  } finally {
    buttons.forEach(b => { b.disabled = false; });
  }
}

// A link saved again with a note: keep what was already written and add the
// new text below it, unless it is the same text.
async function appendNote(articleId, note) {
  try {
    const res = await authFetch(`/api/articles/${articleId}`);
    const existing = res.ok ? (await res.json()).note : null;
    if (existing && existing.includes(note)) return false;
    await putNote(articleId, existing ? `${existing}\n\n${note}` : note);
    return true;
  } catch {
    return false;
  }
}

// --- Mobile sidebar ---

const isMobileQuery = window.matchMedia('(max-width: 768px)');

function toggleSidebar() {
  const sidebar = document.querySelector('.sidebar');
  const backdrop = document.getElementById('sidebarBackdrop');
  const open = sidebar.classList.toggle('sidebar-open');
  backdrop.classList.toggle('visible', open);
}

function closeSidebar() {
  document.querySelector('.sidebar').classList.remove('sidebar-open');
  document.getElementById('sidebarBackdrop').classList.remove('visible');
}

function closeReader() {
  document.getElementById('readerPanel').classList.add('hidden');
  currentArticle = null;
}

// --- Editable title ---------------------------------------------------------
// Click the reader's title (or its pencil) to edit; Enter or leaving the box
// saves (PATCH /api/articles/:id, which re-indexes FTS), Esc cancels. A
// missing title (KeeperTitles.isMissingTitle: blocked site, ID slug) shows the
// site name, muted, until one is added.
function showReaderTitle() {
  const a = currentArticle;
  const h1 = document.getElementById('readerTitle');
  const missing = a.source !== 'vibe' && KeeperTitles.isMissingTitle(a);
  h1.textContent = missing ? `${siteLabel(a) || 'Untitled'} — add a title` : a.title;
  h1.classList.toggle('title-missing', missing);
  if (missing) h1.removeAttribute('dir'); else h1.dir = textDir(a.title);
  document.getElementById('readerTitleInput').hidden = true;
  h1.parentElement.hidden = false;
}

function startTitleEdit() {
  if (!currentArticle) return;
  const input = document.getElementById('readerTitleInput');
  const missing = KeeperTitles.isMissingTitle(currentArticle);
  input.value = missing ? '' : currentArticle.title || '';
  input.placeholder = 'Title';
  document.getElementById('readerTitle').parentElement.hidden = true;
  input.hidden = false;
  input.focus();
  input.select();
}

let titleSaving = false;
async function saveTitleEdit() {
  const input = document.getElementById('readerTitleInput');
  if (input.hidden || titleSaving || !currentArticle) return;
  const title = input.value.replace(/\s+/g, ' ').trim();
  const article = currentArticle;
  if (!title || title === article.title) { showReaderTitle(); return; }
  titleSaving = true;
  try {
    const res = await authFetch(`/api/articles/${article.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title })
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || `The server answered ${res.status}.`);
    article.title = body.title || title;
    if (currentArticle === article) showReaderTitle();
    refreshList();
  } catch (err) {
    showToast(`Couldn't save the title: ${err.message}`);
    if (currentArticle === article) showReaderTitle();
  } finally {
    titleSaving = false;
  }
}

function cancelTitleEdit() {
  if (currentArticle) showReaderTitle();
}

// "Add title" on a card: open the reader with the title box ready.
async function editTitleFromCard(id) {
  await openReader(id);
  if (currentArticle && currentArticle.id === id) startTitleEdit();
}

async function toggleFavorite(id, currentState) {
  try {
    await authFetch(`/api/articles/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ favorite: !currentState })
    });
    loadArticles();
    if (currentArticle && currentArticle.id === id) {
      openReader(id);
    }
  } catch (error) {
    showToast('Failed to update favorite');
  }
}

function renderDoneButton() {
  const btn = document.getElementById('doneBtn');
  const done = isDone(currentArticle);
  btn.innerHTML = done ? ICONS.undo : ICONS.done;
  btn.setAttribute('aria-label', doneLabel(done));
  btn.title = doneLabel(done);
}

// Marking done sets the status to Read; moving back sets it to Unread. Either
// way the article changes view, so the list reloads (and the counts with it).
async function toggleDone(id, currentlyDone) {
  const status = currentlyDone ? 'unread' : 'read';
  try {
    const res = await authFetch(`/api/articles/${id}/reading-status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status })
    });
    if (!res.ok) throw new Error(String(res.status));
    showToast(currentlyDone ? 'Marked as unread' : 'Marked as read');
    loadArticles();
    if (currentArticle && currentArticle.id === id) {
      if (currentlyDone) {
        currentArticle.reading_status = status;
        document.getElementById('readingStatusSelect').value = status;
        renderDoneButton();
      } else {
        closeReader();
      }
    }
  } catch (error) {
    showToast('Failed to update reading status');
  }
}

async function removeTag(articleId, tagName) {
  try {
    await authFetch(`/api/articles/${articleId}/tags/${encodeURIComponent(tagName)}`, {
      method: 'DELETE'
    });
    showToast(`Tag "${tagName}" removed`);
    loadArticles();
    loadTags();
    if (currentArticle && currentArticle.id === articleId) {
      openReader(articleId);
    }
  } catch (error) {
    showToast('Failed to remove tag');
  }
}

async function renameTag(articleId, oldName) {
  let newName = prompt(`Rename the tag “${oldName}” on this article to:`, oldName);
  newName = KeeperTags.normalizeTag(newName || '');
  if (!newName || newName === oldName) return;

  // Same typo check as the tag field: reuse an existing spelling, and ask
  // before creating a tag that is one slip away from an existing one.
  const others = allTags.filter(t => t.name !== oldName);
  const existing = KeeperTags.findExisting(newName, others);
  if (existing) {
    newName = existing.name;
  } else {
    const near = KeeperTags.closestTag(newName, others);
    if (near && confirm(`“${newName}” would be a new tag. Use the existing tag “${near.name}” instead?`)) {
      newName = near.name;
    }
  }

  try {
    await authFetch(`/api/articles/${articleId}/tags/${encodeURIComponent(oldName)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ newName: newName.trim() })
    });
    showToast(`Tag renamed to "${newName.trim()}"`);
    loadArticles();
    loadTags();
    if (currentArticle && currentArticle.id === articleId) {
      openReader(articleId);
    }
  } catch (error) {
    showToast('Failed to rename tag');
  }
}

async function deleteArticle(id) {
  if (!confirm('Are you sure you want to delete this article?')) return;

  try {
    await authFetch(`/api/articles/${id}`, { method: 'DELETE' });
    showToast('Article deleted');
    closeReader();
    loadArticles();
    loadTags();
  } catch (error) {
    showToast('Failed to delete article');
  }
}

async function loadTags() {
  try {
    const response = await authFetch('/api/tags');
    allTags = await response.json();
    renderTagList();
    Object.values(tagFields).forEach(f => f.refresh());
    updateTidyButton();
  } catch (error) {
    console.error('Failed to load tags');
  }
}

function renderTagList() {
  const list = document.getElementById('tagsList');
  const q = document.getElementById('tagFilter').value;
  const used = allTags.filter(tag => tag.count > 0);
  // The filter uses the same matching as the tag field, so a misspelled
  // search still finds the tag.
  const shown = q.trim()
    ? KeeperTags.suggestTags(q, used, { limit: used.length })
    : used;
  if (!shown.length) {
    list.innerHTML = `<div class="tags-empty">${used.length ? 'No tag matches that.' : 'Tags you add appear here.'}</div>`;
    return;
  }
  list.innerHTML = shown.map(tag => `
      <div class="tag-item ${currentTag === tag.name ? 'active' : ''}" role="button" tabindex="0" onclick="filterByTag('${escapeJsAttr(tag.name)}')" onkeydown="if(event.key==='Enter')this.click()">
        <span>${escapeHtml(tag.name)}</span>
        <span>${tag.count}</span>
      </div>
    `).join('');
}

function filterByTag(tagName) {
  if (currentTag === tagName) {
    currentTag = null;
  } else {
    currentTag = tagName;
  }

  closeSidebar();
  loadArticles();
  renderTagList();
}

function openTagModal(articleId) {
  window.currentTagArticleId = articleId;
  tagFields.modal.clear();
  document.getElementById('tagModal').classList.remove('hidden');
  tagFields.modal.focus();
}

async function addTags() {
  const tags = tagFields.modal.getValues();

  if (tags.length === 0) {
    tagFields.modal.focus();
    return;
  }

  try {
    for (const tag of tags) {
      await authFetch(`/api/articles/${window.currentTagArticleId}/tags`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tag })
      });
    }

    document.getElementById('tagModal').classList.add('hidden');
    showToast('Tags added');
    loadArticles();
    loadTags();

    if (currentArticle && currentArticle.id === window.currentTagArticleId) {
      openReader(window.currentTagArticleId);
    }
  } catch (error) {
    showToast('Failed to add tags');
  }
}

async function importFromPocket() {
  const textarea = document.getElementById('importText');
  const content = textarea.value.trim();
  const importType = document.querySelector('input[name="importType"]:checked').value;

  if (!content) return;

  try {
    showToast('Importing... This may take a while');
    document.getElementById('modal').classList.add('hidden');

    const endpoint = importType === 'csv' ? '/api/import/pocket-csv' : '/api/import/pocket';
    const body = importType === 'csv' ? { csv: content } : { html: content };

    const response = await authFetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });

    const result = await response.json();
    const skipped = result.skipped || 0;
    showToast(`Imported ${result.imported} articles. ${skipped} skipped (already existed). ${result.failed} failed.`);

    textarea.value = '';
    loadArticles();
    loadTags();
  } catch (error) {
    showToast('Import failed: ' + error.message);
  }
}

// Counts come from the server: the list loaded on screen only ever holds one
// view, so counting it gave 0 for every view but the current one.
let libraryCounts = null;

async function updateCounts() {
  try {
    const res = await authFetch('/api/articles/counts');
    if (!res.ok) return;
    const counts = await res.json();
    libraryCounts = counts;
    document.getElementById('unreadCount').textContent = counts.myList;
    document.getElementById('favCount').textContent = counts.favorites;
    document.getElementById('segUnreadCount').textContent = counts.myList;
    document.getElementById('segDoneCount').textContent = counts.done;
    document.getElementById('segAllCount').textContent = counts.all ?? (counts.myList + counts.done);
    document.getElementById('notesCount').textContent = counts.notes ?? 0;
    if (counts.unclassified > 0) classifyBackfill();
    if (counts.publishedPending > 0) publishedBackfill();
  } catch {
    // Counts are decoration; a failure here should not break the list.
  }
}

// Articles saved before content types existed get News / Social / Other from
// the server (same domain rules as a new save), a batch at a time. Runs once
// per page load; a News or Social filter on screen is reloaded afterwards.
let classifyBackfillStarted = false;
async function classifyBackfill() {
  if (classifyBackfillStarted) return;
  classifyBackfillStarted = true;
  try {
    for (let i = 0; i < 50; i++) {
      const res = await authFetch('/api/articles/classify', { method: 'POST' });
      if (!res.ok) return;
      const { classified, remaining } = await res.json();
      if (!remaining || !classified) break;
    }
    if (currentSource === 'news' || currentSource === 'social') loadArticles();
  } catch {
    // Try again on the next page load.
  }
}

// Publication dates for articles saved before dates were extracted: the
// server re-fetches page metadata a few at a time (blocked sites are skipped
// quietly). Once per page load, in the background.
let publishedBackfillStarted = false;
async function publishedBackfill() {
  if (publishedBackfillStarted) return;
  publishedBackfillStarted = true;
  let found = 0;
  try {
    for (let i = 0; i < 400; i++) {
      const res = await authFetch('/api/articles/published-backfill', { method: 'POST' });
      if (!res.ok) break;
      const body = await res.json();
      found += body.found || 0;
      if (!body.remaining || !body.checked) break;
    }
  } catch {
    // Try again on the next page load.
  }
  if (found && currentSort.startsWith('published') && !isSearching()) loadArticles();
}

function typeFilterLabel() {
  const btn = document.querySelector(`.source-filter-btn[data-source="${currentSource}"]`);
  return btn ? btn.textContent.trim() : 'this filter';
}

let toastTimer = null;
// action: { label, run } adds a button ("Marked as read · Undo"); the toast
// then stays for `duration` ms (default 6 s) so there is time to tap it.
function showToast(message, { saved = false, action = null, duration } = {}) {
  const toast = document.getElementById('toast');
  toast.textContent = message;
  if (action) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'toast-action';
    btn.textContent = action.label;
    btn.addEventListener('click', () => {
      clearTimeout(toastTimer);
      toast.classList.add('hidden');
      action.run();
    });
    toast.append(' · ', btn);
  }
  // Re-trigger the highlighter sweep on every save, not just the first.
  toast.classList.remove('toast-saved');
  void toast.offsetWidth;
  toast.classList.toggle('toast-saved', saved);
  toast.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toast.classList.add('hidden');
  }, duration || (action ? 6000 : saved ? 2200 : 3500));
}

// --- Tidy tags: merge near-duplicate spellings across the library ---

const TIDY_DISMISSED_KEY = 'keeper_tidy_dismissed';

function tidyDismissed() {
  try { return new Set(JSON.parse(localStorage.getItem(TIDY_DISMISSED_KEY) || '[]')); }
  catch { return new Set(); }
}

function tidyPairKey(a, b) {
  return [a, b].sort().join('\u0000');
}

function tidyCandidates() {
  const dismissed = tidyDismissed();
  return KeeperTags.findNearDuplicates(allTags)
    .filter(p => !dismissed.has(tidyPairKey(p.from, p.to)));
}

function updateTidyButton() {
  const btn = document.getElementById('tidyTagsBtn');
  const n = tidyCandidates().length;
  btn.hidden = n === 0;
  btn.textContent = `Tidy (${n})`;
  btn.setAttribute('aria-label', `Tidy tags: ${n} possible duplicate${n === 1 ? '' : 's'}`);
}

function openTidyTags() {
  closeSidebar();
  renderTidyList();
  document.getElementById('tidyModal').classList.remove('hidden');
}

const TIDY_REASONS = {
  case: 'Same word, different capitals',
  separator: 'Same words, different spacing or hyphens',
  spelling: 'One letter apart'
};

function renderTidyList() {
  const list = document.getElementById('tidyList');
  const pairs = tidyCandidates();
  if (!pairs.length) {
    list.innerHTML = '<div class="tidy-empty">No likely duplicates left.</div>';
    return;
  }
  list.innerHTML = pairs.map((p, i) => `
    <div class="tidy-row" data-index="${i}">
      <div class="tidy-pair">
        <span class="tidy-from">${escapeHtml(p.from)}</span> <span class="tidy-count">${p.fromCount}</span>
        <span aria-hidden="true">→</span><span class="visually-hidden">into</span>
        <span class="tag"><span>${escapeHtml(p.to)}</span></span> <span class="tidy-count">${p.toCount}</span>
        <span class="tidy-why">${TIDY_REASONS[p.reason]}</span>
      </div>
      <div class="tidy-actions">
        <button class="btn btn-primary btn-small" onclick="tidyMerge(${i})">Merge</button>
        <button class="btn btn-secondary btn-small" onclick="tidySwap(${i})" title="Keep “${escapeHtml(p.from)}” instead">Swap</button>
        <button class="btn btn-secondary btn-small" onclick="tidyDismiss(${i})">Not the same</button>
      </div>
    </div>`).join('');
  window._tidyPairs = pairs;
}

async function tidyMerge(i) {
  const p = window._tidyPairs && window._tidyPairs[i];
  if (!p) return;
  const n = p.fromCount;
  if (!confirm(`Merge “${p.from}” into “${p.to}”?\n\n${n} article${n === 1 ? '' : 's'} will be retagged and “${p.from}” will be deleted. This cannot be undone.`)) return;
  try {
    const res = await authFetch('/api/tags/merge', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: p.from, to: p.to })
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || `server answered ${res.status}`);
    }
    if (currentTag === p.from) currentTag = p.to;
    showToast(`Merged “${p.from}” into “${p.to}”`, { saved: true });
    await loadTags();
    renderTidyList();
    loadArticles();
  } catch (error) {
    showToast('Merge failed: ' + error.message);
  }
}

function tidySwap(i) {
  const p = window._tidyPairs && window._tidyPairs[i];
  if (!p) return;
  window._tidyPairs[i] = { ...p, from: p.to, fromCount: p.toCount, to: p.from, toCount: p.fromCount };
  const row = document.querySelector(`.tidy-row[data-index="${i}"] .tidy-pair`);
  const q = window._tidyPairs[i];
  row.innerHTML = `<span class="tidy-from">${escapeHtml(q.from)}</span> <span class="tidy-count">${q.fromCount}</span>
    <span aria-hidden="true">→</span><span class="visually-hidden">into</span>
    <span class="tag"><span>${escapeHtml(q.to)}</span></span> <span class="tidy-count">${q.toCount}</span>
    <span class="tidy-why">${TIDY_REASONS[q.reason]}</span>`;
}

function tidyDismiss(i) {
  const p = window._tidyPairs && window._tidyPairs[i];
  if (!p) return;
  const dismissed = tidyDismissed();
  dismissed.add(tidyPairKey(p.from, p.to));
  localStorage.setItem(TIDY_DISMISSED_KEY, JSON.stringify([...dismissed]));
  renderTidyList();
  updateTidyButton();
}

function escapeHtml(text) {
  const div = document.createElement('div');
  div.textContent = text;
  return div.innerHTML;
}

// Only http(s) URLs are safe to put in an href the user can click.
// Anything else (javascript:, data:, keeper://) becomes an inert link.
function safeExternalHref(url) {
  try {
    const parsed = new URL(url);
    return ['http:', 'https:'].includes(parsed.protocol) ? parsed.href : '#';
  } catch {
    return '#';
  }
}

// Truncate BEFORE escaping — cutting escaped text can slice an entity in half
// and leave "&am" in the output.
function truncate(text, max) {
  const s = String(text);
  return s.length > max ? s.substring(0, max) + '...' : s;
}

// Escape a value for use inside a single-quoted JS string literal that itself
// sits inside a double-quoted HTML attribute (our inline onclick handlers).
//
// Two layers, in order, because the browser applies them in reverse: the HTML
// parser decodes entities in the attribute value first, and only then does the
// JS parser see the result. Escaping for JS alone is NOT enough -- a backslashed
// \" still contains a literal quote, which closes the attribute before JS is
// ever involved and lets the rest of the value become new attributes.
function escapeJsAttr(str) {
  const js = String(str)
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'")
    .replace(/"/g, '\\"')
    .replace(/</g, '\\x3c')
    .replace(/>/g, '\\x3e')
    // Raw line terminators end a JS string literal.
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');

  // Now make it survive the HTML attribute. '&' first, so the entities we
  // introduce below are not themselves re-escaped.
  return js.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
}

// Sanitize HTML content to prevent stored XSS
function sanitizeHtml(html) {
  if (typeof DOMPurify !== 'undefined') {
    return DOMPurify.sanitize(html, {
      ALLOWED_TAGS: ['p', 'br', 'b', 'i', 'em', 'strong', 'a', 'ul', 'ol', 'li', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'pre', 'code', 'img', 'figure', 'figcaption', 'div', 'span', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'sup', 'sub', 'hr'],
      ALLOWED_ATTR: ['href', 'src', 'alt', 'title', 'class', 'target', 'rel', 'width', 'height'],
      ALLOW_DATA_ATTR: false
    });
  }
  // Fallback: strip all tags if DOMPurify not loaded
  const div = document.createElement('div');
  div.textContent = html;
  return div.innerHTML;
}

// --- Ollama Settings ---

async function updateOllamaStatus() {
  const dot = document.getElementById('ollamaStatus');
  if (!dot) return;
  const { connected } = await Ollama.checkConnection();
  dot.className = 'ollama-status ' + (connected ? 'connected' : 'disconnected');
  dot.title = connected ? 'Ollama connected' : 'Ollama not connected';
}

function openOllamaSettings() {
  const s = Ollama.getSettings();
  document.getElementById('ollamaUrl').value = s.url;
  document.getElementById('ollamaCtx').value = s.numCtx;
  const storedPredict = localStorage.getItem('keeper_ollama_num_predict');
  document.getElementById('ollamaNumPredict').value = storedPredict === null
    ? Ollama.DEFAULTS.numPredict
    : parseInt(storedPredict) || 0;
  document.getElementById('ollamaConnectionStatus').textContent = '';
  document.getElementById('ollamaConnectionStatus').className = 'ollama-connection-msg';
  document.getElementById('ollamaModal').classList.remove('hidden');
  testOllamaConnection();
}

async function testOllamaConnection() {
  const urlInput = document.getElementById('ollamaUrl');
  const status = document.getElementById('ollamaConnectionStatus');
  const select = document.getElementById('ollamaModel');
  const tempUrl = urlInput.value.trim();

  status.textContent = 'Connecting...';
  status.className = 'ollama-connection-msg';

  try {
    const res = await fetch(`${tempUrl}/api/tags`);
    if (!res.ok) throw new Error('Bad response');
    const data = await res.json();
    const models = (data.models || []).map(m => m.name);
    const currentModel = Ollama.getSettings().model;

    select.innerHTML = models.map(m =>
      `<option value="${escapeHtml(m)}" ${m === currentModel ? 'selected' : ''}>${escapeHtml(m)}</option>`
    ).join('');
    const angleModel = Ollama.getSettings().angleModel;
    document.getElementById('ollamaAngleModel').innerHTML = '<option value="">Same as main model</option>' + models.map(m =>
      `<option value="${escapeHtml(m)}" ${m === angleModel ? 'selected' : ''}>${escapeHtml(m)}</option>`
    ).join('');

    status.textContent = `Connected. ${models.length} model(s) available.`;
    status.className = 'ollama-connection-msg success';
  } catch {
    select.innerHTML = '<option value="">-- not connected --</option>';
    const keep = Ollama.getSettings().angleModel;
    document.getElementById('ollamaAngleModel').innerHTML = '<option value="">Same as main model</option>' +
      (keep ? `<option value="${escapeHtml(keep)}" selected>${escapeHtml(keep)}</option>` : '');
    status.textContent = 'Cannot connect. Is Ollama running? (ollama serve)';
    status.className = 'ollama-connection-msg error';
  }
}

function saveOllamaSettings() {
  Ollama.saveSettings({
    url: document.getElementById('ollamaUrl').value.trim(),
    model: document.getElementById('ollamaModel').value,
    numCtx: parseInt(document.getElementById('ollamaCtx').value) || 8192,
    angleModel: document.getElementById('ollamaAngleModel').value
  });
  const numPredict = parseInt(document.getElementById('ollamaNumPredict').value) || 0;
  localStorage.setItem('keeper_ollama_num_predict', numPredict.toString());
  document.getElementById('ollamaModal').classList.add('hidden');
  updateOllamaStatus();
  showToast('AI settings saved');
}

// --- Article Insights ---

// While a JSON answer streams in, show progress, never the half-written JSON.
function generatingText(full) {
  const words = String(full || '').split(/\s+/).filter(Boolean).length;
  return words ? `Writing… (${words} words so far)` : 'Thinking…';
}

const GENERATE_FAILED_HTML = (retryCall) =>
  `<p class="set-error">Couldn't generate — try again.</p><button class="btn btn-primary btn-small" onclick="${retryCall}">Try again</button>`;

// Track background generation jobs: articleId -> { active, articleId }
window._insightJobs = {};

async function generateArticleInsights() {
  if (!currentArticle) return;
  if (!KeeperText.hasTextToAnalyse(currentArticle)) {
    document.getElementById('insightsContent').innerHTML = noTextToAnalyseHtml();
    return;
  }

  const articleId = currentArticle.id;
  const article = { ...currentArticle }; // snapshot so navigation doesn't lose it
  const tagNames = allTags.map(t => t.name);

  const container = document.getElementById('insightsContent');
  const { connected } = await Ollama.checkConnection();
  if (!connected) {
    showToast('Ollama not running. Start it with: ollama serve');
    return;
  }

  // Mark job active
  window._insightJobs[articleId] = { active: true };

  container.innerHTML = '<div class="insights-stream" id="insightsStream">Generating insights...</div><div class="insights-actions"><button class="btn btn-secondary btn-small" onclick="cancelInsights()">Cancel</button></div>';

  // Run generation - this continues even if the user navigates away
  _runInsightJob(articleId, article, tagNames);
}

async function _runInsightJob(articleId, article, tagNames) {
  const job = window._insightJobs[articleId];

  try {
    const isAcademic = article.source === 'zotero';
    const generateFn = isAcademic ? Ollama.generateAcademicInsights : Ollama.generateInsights;
    const insights = await generateFn(article, tagNames, {
      onToken(token, full) {
        if (!job.active) return;
        // Only update UI if we're still viewing this article
        const streamEl = document.getElementById('insightsStream');
        if (streamEl && currentArticle && currentArticle.id === articleId) {
          streamEl.textContent = generatingText(full);
        }
      },
      onModelFallback(previous, replacement) {
        showToast(`${previous} is no longer installed — using ${replacement}`);
      }
    });

    if (!job.active) return; // cancelled

    if (insights._parseError) {
      // Already retried once in generateJson(). Save nothing; offer a retry.
      if (currentArticle && currentArticle.id === articleId) {
        document.getElementById('insightsContent').innerHTML = GENERATE_FAILED_HTML('generateArticleInsights()');
      } else {
        showToast(`Couldn't generate insights for "${article.title.substring(0, 40)}…" — try again`);
      }
      return;
    }

    const model = Ollama.getSettings().model;
    const insightData = {
      summary: insights.summary || '',
      key_points: JSON.stringify(insights.key_points || insights.key_findings || []),
      suggested_tags: JSON.stringify(insights.suggested_tags || []),
      methodology: insights.methodology || null,
      limitations: insights.limitations ? JSON.stringify(insights.limitations) : null,
      take_response: article.note ? takeResponseText(insights) : null,
      model_used: model,
      updated_at: Date.now()
    };

    // Save to server (always, even if user navigated away)
    await authFetch(`/api/articles/${articleId}/insights`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(insightData)
    });

    // Update UI only if user is still on this article
    if (currentArticle && currentArticle.id === articleId) {
      // The research angle is generated separately; keep the one on screen.
      const prev = window._lastInsights && window._lastInsights.articleId === articleId ? window._lastInsights.data : {};
      renderInsights({ ...insightData, research_angle: prev.research_angle || null });
    } else {
      showToast(`Insights ready for "${article.title.substring(0, 40)}..."`);
    }

  } catch (error) {
    if (job.active && currentArticle && currentArticle.id === articleId) {
      const container = document.getElementById('insightsContent');
      container.innerHTML = `<p style="color: var(--accent);">Failed: ${error.message}</p><button class="btn btn-primary btn-small" onclick="generateArticleInsights()">Retry</button>`;
    } else if (job.active) {
      showToast(`Insights failed for "${article.title.substring(0, 40)}..."`);
    }
  } finally {
    delete window._insightJobs[articleId];
  }
}

function cancelInsights() {
  if (currentArticle && window._insightJobs[currentArticle.id]) {
    window._insightJobs[currentArticle.id].active = false;
    delete window._insightJobs[currentArticle.id];
  }
  document.getElementById('insightsContent').innerHTML = emptyInsightsHtml();
}

// --- Batch Insight Generation ---

window._batchQueue = null;

// Summarize every article in `list` that has no insights yet — the visible
// list by default (the "Summarize list" button passes a click event).
async function startBatchInsights(list) {
  const source = Array.isArray(list) ? list : allArticles;
  const { connected } = await Ollama.checkConnection();
  if (!connected) {
    showToast('Ollama not running. Start it with: ollama serve');
    return;
  }

  // Find articles without insights
  showToast('Checking which articles need insights...');
  const articlesWithoutInsights = [];

  for (const article of source) {
    try {
      const res = await authFetch(`/api/articles/${article.id}/insights`);
      const data = await res.json();
      if (!data || !data.summary) {
        articlesWithoutInsights.push(article);
      }
    } catch {
      articlesWithoutInsights.push(article);
    }
  }

  if (articlesWithoutInsights.length === 0) {
    showToast('All visible articles already have insights');
    return;
  }

  const abortController = new AbortController();
  window._batchQueue = {
    articles: articlesWithoutInsights,
    current: 0,
    total: articlesWithoutInsights.length,
    active: true,
    abortController
  };

  const progressEl = document.getElementById('batchProgress');
  progressEl.classList.remove('hidden');
  updateBatchProgress();

  const tagNames = allTags.map(t => t.name);

  for (let i = 0; i < articlesWithoutInsights.length; i++) {
    if (!window._batchQueue || !window._batchQueue.active) break;

    window._batchQueue.current = i;
    updateBatchProgress();

    const article = articlesWithoutInsights[i];
    try {
      // Fetch full article content for summarization
      const res = await authFetch(`/api/articles/${article.id}`);
      const fullArticle = await res.json();
      // Nothing to read: never call the model on a title alone.
      if (!KeeperText.hasTextToAnalyse(fullArticle)) {
        window._batchQueue.noText = (window._batchQueue.noText || 0) + 1;
        continue;
      }

      const isAcademic = fullArticle.source === 'zotero';
      const generateFn = isAcademic ? Ollama.generateAcademicInsights : Ollama.generateInsights;
      const insights = await generateFn(fullArticle, tagNames, {
        signal: abortController.signal,
        onModelFallback(previous, replacement) {
          showToast(`${previous} is no longer installed — using ${replacement}`);
        }
      });

      if (!window._batchQueue || !window._batchQueue.active) break;

      if (insights._parseError) {
        window._batchQueue.failed = (window._batchQueue.failed || 0) + 1;
        continue; // never save unparseable output
      }

      const model = Ollama.getSettings().model;
      await authFetch(`/api/articles/${article.id}/insights`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          summary: insights.summary || '',
          key_points: JSON.stringify(insights.key_points || insights.key_findings || []),
          suggested_tags: JSON.stringify(insights.suggested_tags || []),
          methodology: insights.methodology || null,
          limitations: insights.limitations ? JSON.stringify(insights.limitations) : null,
          take_response: fullArticle.note ? takeResponseText(insights) : null,
          model_used: model
        })
      });
    } catch (error) {
      if (error.name === 'AbortError') break;
      // Log but continue with next article
      console.warn(`Batch insight failed for "${article.title}":`, error.message);
    }
  }

  if (window._batchQueue) {
    const q = window._batchQueue;
    const attempted = q.active ? q.total : q.current;
    const failed = q.failed || 0;
    const noText = q.noText || 0;
    showToast(`Batch complete: ${attempted - failed - noText}/${q.total} articles summarized${failed ? ` · ${failed} couldn't be generated — try them again` : ''}${noText ? ` · ${noText} skipped: no text saved — paste the text first` : ''}`);
  }
  window._batchQueue = null;
  document.getElementById('batchProgress').classList.add('hidden');
}

function cancelBatchInsights() {
  if (window._batchQueue) {
    window._batchQueue.active = false;
    window._batchQueue.abortController.abort();
    showToast('Batch generation canceled');
  }
}

function updateBatchProgress() {
  if (!window._batchQueue) return;
  const { current, total } = window._batchQueue;
  document.getElementById('batchProgressText').textContent = `Generating insights: ${current + 1}/${total}`;
  document.getElementById('batchProgressFill').style.width = `${((current + 1) / total) * 100}%`;
}

// Models occasionally return the field as a list or under a slightly
// different key; accept those rather than dropping the answer.
function takeResponseText(insights) {
  const value = insights.take_response ?? insights.on_your_take ?? insights.your_take ?? null;
  if (!value) return null;
  return Array.isArray(value) ? value.join(' ') : String(value);
}

// Insights generated before your take was last written don't reflect it.
function insightsAreStale(data) {
  if (!currentArticle || !currentArticle.note_updated_at || !data || !data.updated_at) return false;
  return data.updated_at < currentArticle.note_updated_at;
}

// --- Research profile and research angle ---
//
// The profile is free text in the settings table, used as background only.
// The Research angle is its own on-demand generation (never part of
// summaries or batch runs), stored in article_insights.research_angle.

let researchProfile = '';
const RESEARCH_ANGLE_PARTS = [
  ['observations', 'Observations'],
  ['questions', 'Research questions']
];

async function loadProfile() {
  try {
    const res = await authFetch('/api/profile');
    if (!res.ok) return;
    researchProfile = (await res.json()).profile || '';
  } catch { /* the profile is optional */ }
  Ollama.setResearchProfile(researchProfile);
}

function updateProfileCount() {
  const n = document.getElementById('profileInput').value.trim().length;
  const words = document.getElementById('profileInput').value.trim().split(/\s+/).filter(Boolean).length;
  const el = document.getElementById('profileCount');
  el.textContent = n ? `${words} words · ${n} / 4000 characters` : 'Empty: the research angle works without background';
  el.classList.toggle('over', n > 4000); el.style.color = n > 4000 ? 'var(--danger)' : '';
}

function openProfile() {
  closeSidebar();
  document.getElementById('profileInput').value = researchProfile;
  updateProfileCount();
  document.getElementById('profileModal').classList.remove('hidden');
  document.getElementById('profileInput').focus();
}

async function saveProfile() {
  const btn = document.getElementById('profileSaveBtn');
  btn.disabled = true;
  try {
    const res = await authFetch('/api/profile', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ profile: document.getElementById('profileInput').value })
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || `server answered ${res.status}`);
    researchProfile = body.profile || '';
    Ollama.setResearchProfile(researchProfile);
    document.getElementById('profileModal').classList.add('hidden');
    showToast(researchProfile ? 'Research profile saved' : 'Research profile cleared', { saved: !!researchProfile });
  } catch (error) {
    showToast('Not saved: ' + error.message);
  } finally {
    btn.disabled = false;
  }
}

// Normalize a generated angle ({ observations, questions }) into stored JSON.
// Empty lists are allowed, so an angle with nothing in it is still saved
// (as {}), which shows the reader the model found nothing rather than nothing
// having been tried.
function researchAngleJson(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const out = {};
  for (const [key] of RESEARCH_ANGLE_PARTS) {
    const value = raw[key];
    const list = (Array.isArray(value) ? value : value ? [value] : [])
      .map(v => typeof v === 'string' ? v : (v && typeof v === 'object') ? Object.values(v).join(' — ') : String(v))
      .map(s => s.trim())
      .filter(Boolean);
    if (list.length) out[key] = list;
  }
  return JSON.stringify(out);
}

function researchAngleHtml(stored) {
  if (!stored) return '';
  let angle;
  try { angle = JSON.parse(stored); } catch { return ''; }
  const parts = RESEARCH_ANGLE_PARTS
    .filter(([key]) => Array.isArray(angle[key]) && angle[key].length)
    .map(([key, label]) => `<div class="angle-part"><div class="angle-label">${label}</div><ul>${angle[key].map(item => `<li>${escapeHtml(item)}</li>`).join('')}</ul></div>`)
    .join('');
  return `<div class="insight-angle"><div class="insight-label">Research angle</div>${parts || '<p class="angle-empty">Nothing stood out this time.</p>'}</div>`;
}

function angleButtonsHtml(hasAngle) {
  return `<button class="btn btn-secondary btn-small" onclick="generateResearchAngleForCurrent()">${hasAngle ? 'New research angle' : 'Research angle'}</button>`;
}

function emptyInsightsHtml() {
  return `<div class="insights-actions"><button class="btn btn-primary btn-small" onclick="generateArticleInsights()">Summarize</button>${angleButtonsHtml(false)}</div><div id="angleArea"></div>`;
}

// Generate the research angle for the open article, on demand only.
async function generateResearchAngleForCurrent() {
  if (!currentArticle) return;
  if (!KeeperText.hasTextToAnalyse(currentArticle)) {
    const target = document.getElementById('angleArea') || document.getElementById('insightsContent');
    target.innerHTML = noTextToAnalyseHtml();
    return;
  }
  const articleId = currentArticle.id;
  const article = { ...currentArticle };
  const { connected } = await Ollama.checkConnection();
  if (!connected) { showToast('Ollama not running. Start it with: ollama serve'); return; }

  let area = document.getElementById('angleArea');
  if (area) area.innerHTML = '<div class="insights-stream" id="angleStream">Thinking…</div>';
  try {
    const angle = await Ollama.generateResearchAngle(article, {
      onToken(token, full) {
        const el = document.getElementById('angleStream');
        if (el && currentArticle && currentArticle.id === articleId) el.textContent = generatingText(full);
      },
      onModelFallback(previous, replacement) {
        showToast(`${previous} is not installed — using ${replacement}`);
      }
    });
    const onThis = currentArticle && currentArticle.id === articleId;
    area = document.getElementById('angleArea');
    if (angle._parseError) {
      if (onThis && area) area.innerHTML = GENERATE_FAILED_HTML('generateResearchAngleForCurrent()');
      else showToast("Couldn't generate the research angle — try again");
      return;
    }
    const research_angle = researchAngleJson(angle);
    const res = await authFetch(`/api/articles/${articleId}/insights`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ research_angle })
    });
    if (!res.ok) throw new Error(`server answered ${res.status}`);
    if (onThis) {
      const prev = window._lastInsights && window._lastInsights.articleId === articleId ? window._lastInsights.data : {};
      renderInsights({ ...prev, research_angle });
    } else {
      showToast(`Research angle ready for "${article.title.substring(0, 40)}…"`);
    }
  } catch (error) {
    area = document.getElementById('angleArea');
    if (area && currentArticle && currentArticle.id === articleId) {
      area.innerHTML = `<p class="set-error">Failed: ${escapeHtml(error.message)}</p>`;
    }
  }
}

function markInsightsStale() {
  if (window._lastInsights && window._lastInsights.articleId === currentArticle.id) {
    renderInsights(window._lastInsights.data);
  }
}

function renderInsights(data) {
  const container = document.getElementById('insightsContent');
  window._lastInsights = currentArticle ? { articleId: currentArticle.id, data } : null;
  let html = '';

  if (insightsAreStale(data)) {
    html += `<div class="insight-stale">Your take has changed since this summary was made. <button class="link-btn" onclick="generateArticleInsights()">Re-summarize</button> to include it.</div>`;
  }

  if (data.summary) {
    html += `<div class="insight-summary"><div class="insight-label">Summary</div><p>${escapeHtml(data.summary)}</p></div>`;
  }

  if (data.take_response) {
    html += `<div class="insight-take"><div class="insight-label">On your take</div><p>${escapeHtml(data.take_response)}</p></div>`;
  }

  try {
    const points = JSON.parse(data.key_points || '[]');
    if (points.length) {
      html += `<div class="insight-keypoints"><div class="insight-label">Key Points</div><ul>${points.map(p => `<li>${escapeHtml(p)}</li>`).join('')}</ul></div>`;
    }
  } catch { /* ignore parse errors */ }

  try {
    const tags = JSON.parse(data.suggested_tags || '[]');
    if (tags.length) {
      const existingTags = currentArticle.tags ? currentArticle.tags.split(',') : [];
      const newTags = tags.filter(t => !existingTags.includes(t));
      if (newTags.length) {
        html += `<div class="insight-tags"><div class="insight-label">Suggested Tags</div>${newTags.map(t =>
          `<span class="suggested-tag" onclick="applySuggestedTag(${currentArticle.id},'${escapeJsAttr(t)}')">${escapeHtml(t)}</span>`
        ).join('')}</div>`;
      }
    }
  } catch { /* ignore parse errors */ }

  if (data.methodology) {
    html += `<div class="insight-methodology"><div class="insight-label">Methodology</div><p>${escapeHtml(data.methodology)}</p></div>`;
  }

  try {
    const limitations = JSON.parse(data.limitations || '[]');
    if (limitations.length && !(limitations.length === 1 && limitations[0] === 'Not discussed')) {
      html += `<div class="insight-limitations"><div class="insight-label">Limitations</div><ul>${limitations.map(l => `<li>${escapeHtml(l)}</li>`).join('')}</ul></div>`;
    }
  } catch { /* ignore */ }

  if (data.model_used) {
    html += `<div style="font-size:11px;color:var(--text-secondary);margin-top:8px;">Generated by ${escapeHtml(data.model_used)}</div>`;
  }

  // An angle can exist without a summary (it is generated separately).
  const summaryBtn = data.summary
    ? '<button class="btn btn-secondary btn-small" onclick="generateArticleInsights()">Re-summarize</button>'
    : '<button class="btn btn-primary btn-small" onclick="generateArticleInsights()">Summarize</button>';
  container.innerHTML = (data.summary ? html : '') +
    `<div class="insights-actions">${summaryBtn}${angleButtonsHtml(!!data.research_angle)}</div><div id="angleArea"></div>`;
  document.getElementById('angleArea').innerHTML = researchAngleHtml(data.research_angle);
}

async function applySuggestedTag(articleId, tagName) {
  try {
    await authFetch(`/api/articles/${articleId}/tags`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tag: tagName })
    });
    showToast(`Tag "${tagName}" applied`);
    loadArticles();
    loadTags();
    if (currentArticle && currentArticle.id === articleId) {
      openReader(articleId);
    }
  } catch {
    showToast('Failed to apply tag');
  }
}

async function loadInsights(articleId) {
  const container = document.getElementById('insightsContent');

  // If a job is running in background for this article, show streaming UI
  if (window._insightJobs[articleId]) {
    container.innerHTML = '<div class="insights-stream" id="insightsStream">Generating insights (in progress)...</div><div class="insights-actions"><button class="btn btn-secondary btn-small" onclick="cancelInsights()">Cancel</button></div>';
    return;
  }

  try {
    const res = await authFetch(`/api/articles/${articleId}/insights`);
    const data = await res.json();
    if (data && (data.summary || data.research_angle)) {
      renderInsights(data);
    } else {
      window._lastInsights = { articleId, data: {} };
      container.innerHTML = emptyInsightsHtml();
    }
  } catch {
    container.innerHTML = emptyInsightsHtml();
  }
}

// --- Touch gestures on cards (swipe.js) ---
//
// Phones only (touch pointers); every button stays. Swipe right = mark read,
// swipe left = delete with Undo (DELETE goes out only when the Undo window
// closes, or at once if the page is hidden or closed), long-press = select
// mode with that card selected. No swipes in select mode.

const SWIPE_UNDO_MS = 6000;
const pendingDeletes = new Map(); // id -> { article, index, timer }

function initCardGestures() {
  KeeperSwipe.attach(document.getElementById('articlesList'), {
    canSwipe(card) {
      if (selectMode) return null;
      const article = shownById(card);
      if (!article) return null;
      // Right = read, or unread for an article already read (readTarget);
      // never for saved analyses.
      const target = readTarget([article]);
      return { right: article.source !== 'vibe', left: true, rightLabel: target === 'read' ? 'Read' : 'Unread' };
    },
    canLongPress: () => !selectMode,
    onSwipe(direction, card) {
      const article = shownById(card);
      if (!article) { KeeperSwipe.reset(card, { animate: false }); return; }
      if (direction === 'right') markReadBySwipe(article, card);
      else deleteBySwipe(article, card);
    },
    onLongPress(card) {
      const id = parseInt(card.dataset.id, 10);
      if (navigator.vibrate) { try { navigator.vibrate(10); } catch { /* not allowed */ } }
      setSelectMode(true);
      selectedIds.add(id);
      renderSelection();
    }
  });
  // A pending delete must not be lost when the page goes away.
  window.addEventListener('pagehide', () => flushPendingDeletes());
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushPendingDeletes();
  });
}

function shownById(card) {
  const id = parseInt(card.dataset.id, 10);
  return shownArticles.find(a => a.id === id) || null;
}

// Re-show the current list: the search results if there is a search.
function refreshList() {
  const q = document.getElementById('searchInput').value.trim();
  if (q) searchArticles(q);
  else loadArticles();
}

async function setStatus(id, status) {
  const res = await authFetch(`/api/articles/${id}/reading-status`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ status })
  });
  if (!res.ok) throw new Error(`server answered ${res.status}`);
}

async function removeShownCard(article, card) {
  shownArticles = shownArticles.filter(a => a.id !== article.id);
  await KeeperSwipe.collapse(card);
  if (!shownArticles.length) renderArticles([]);
}

async function markReadBySwipe(article, card) {
  const previous = article.reading_status || 'unread';
  const target = readTarget([article]);
  // Unread → read leaves Unread; read → unread leaves Read. Elsewhere (All,
  // Favorites, Notes, search) the card stays and shows its new state at once.
  const leaves = (currentView === 'unread' && target === 'read') || (currentView === 'done' && target === 'unread');
  if (leaves) {
    removeShownCard(article, card);
  } else {
    KeeperSwipe.reset(card);
    article.reading_status = target;
    renderArticles(shownArticles);
  }
  try {
    await setStatus(article.id, target);
  } catch (error) {
    showToast(`Couldn't mark it as ${target}: ` + error.message);
    refreshList();
    return;
  }
  article.reading_status = target;
  statusById.set(article.id, target);
  updateCounts();
  showToast(target === 'read' ? 'Marked as read' : 'Marked as unread', {
    action: {
      label: 'Undo',
      async run() {
        try {
          await setStatus(article.id, previous);
          refreshList();
        } catch (error) {
          showToast("Couldn't undo: " + error.message);
        }
      }
    }
  });
}

function deleteBySwipe(article, card) {
  // One Undo at a time: an earlier pending delete goes through now.
  flushPendingDeletes();
  const index = shownArticles.findIndex(a => a.id === article.id);
  const timer = setTimeout(() => commitDelete(article.id), SWIPE_UNDO_MS);
  pendingDeletes.set(article.id, { article, index, timer });
  removeShownCard(article, card);
  showToast('Deleted', {
    duration: SWIPE_UNDO_MS,
    action: { label: 'Undo', run: () => undoDelete(article.id) }
  });
}

function undoDelete(id) {
  const entry = pendingDeletes.get(id);
  if (!entry) return;
  clearTimeout(entry.timer);
  pendingDeletes.delete(id);
  const list = shownArticles.slice();
  list.splice(Math.min(Math.max(entry.index, 0), list.length), 0, entry.article);
  renderArticles(list);
}

// keepalive lets the request finish after the page is gone.
function commitDelete(id, { keepalive = false } = {}) {
  const entry = pendingDeletes.get(id);
  if (!entry) return;
  clearTimeout(entry.timer);
  pendingDeletes.delete(id);
  authFetch(`/api/articles/${id}`, { method: 'DELETE', keepalive })
    .then(res => {
      if (!res.ok) throw new Error(`server answered ${res.status}`);
      if (currentArticle && currentArticle.id === id) closeReader();
      updateCounts();
      loadTags();
    })
    .catch(error => {
      showToast(`Couldn't delete “${truncate(entry.article.title || '', 40)}”: ${error.message}`);
      refreshList();
    });
}

function flushPendingDeletes() {
  for (const id of [...pendingDeletes.keys()]) commitDelete(id, { keepalive: true });
}

// --- Select and analyze a set of articles ---
//
// Select mode turns cards into checkboxes; the selection survives switching
// views and tags, so a set can be gathered from anywhere in the library.
// analyseSet() also runs for a whole tag from the active-filter bar.

let selectMode = false;
const selectedIds = new Set();
let lastSetAnalysis = null; // { label, tag, data, articles }

// Select mode is a history layer (initBackNavigation): Back leaves it.
function setSelectMode(on) {
  selectMode = on;
  if (!on) selectedIds.clear();
  const btn = document.getElementById('selectModeBtn');
  btn.classList.toggle('active', on);
  btn.setAttribute('aria-pressed', on ? 'true' : 'false');
  btn.textContent = on ? 'Selecting…' : 'Select';
  document.getElementById('articlesList').classList.toggle('selecting', on);
  if (on) closeReader();
  renderSelection();
}

function toggleSelected(id, card) {
  if (selectedIds.has(id)) {
    selectedIds.delete(id);
    // Deselecting the last card ends select mode.
    if (!selectedIds.size) { setSelectMode(false); return; }
  } else {
    selectedIds.add(id);
  }
  card.classList.toggle('selected', selectedIds.has(id));
  card.querySelector('.card-select').checked = selectedIds.has(id);
  renderSelection();
}

// Batch Mark as read — Mark unread in Read, and in All (or elsewhere) when
// every selected article is already read (readTarget). One request; the
// server returns each article's previous status, which Undo puts back.
function selectionTarget() {
  return readTarget([...selectedIds].map(id => ({ reading_status: statusById.get(id) || 'unread' })));
}

async function markSelectionRead() {
  const ids = [...selectedIds];
  if (!ids.length) return;
  const status = selectionTarget();
  const unread = status === 'unread';
  const btn = document.getElementById('selectionReadBtn');
  btn.disabled = true;
  let previous;
  try {
    previous = await postStatuses(ids, status);
  } catch (error) {
    showToast("Couldn't change the reading status: " + error.message);
    btn.disabled = false;
    return;
  }
  btn.disabled = false;
  setSelectMode(false);
  refreshList();
  updateCounts();
  const n = ids.length;
  showToast(unread ? `Marked ${n === 1 ? 'one article' : `${n} articles`} unread` : `Marked ${n === 1 ? 'one article' : `${n} articles`} as read`, {
    action: {
      label: 'Undo',
      async run() {
        // Put each article back: one request per earlier status.
        const byStatus = {};
        for (const [id, s] of Object.entries(previous)) (byStatus[s] = byStatus[s] || []).push(Number(id));
        try {
          for (const [s, list] of Object.entries(byStatus)) await postStatuses(list, s);
        } catch (error) {
          showToast("Couldn't undo: " + error.message);
        }
        refreshList();
        updateCounts();
      }
    }
  });
}

async function postStatuses(ids, status) {
  const res = await authFetch('/api/articles/reading-status', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ids, status })
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `server answered ${res.status}`);
  return body.previous || {};
}

function renderSelection() {
  const bar = document.getElementById('selectionBar');
  bar.hidden = !selectMode;
  const n = selectedIds.size;
  document.getElementById('selectionCount').textContent = n
    ? `${n} selected`
    : 'Tap articles to select them';
  document.getElementById('selectionAnalyseBtn').disabled = n < 2;
  document.getElementById('selectionZoteroBtn').disabled = n < 1;
  const readBtn = document.getElementById('selectionReadBtn');
  readBtn.disabled = n < 1;
  readBtn.textContent = selectionTarget() === 'unread' ? 'Mark unread' : 'Mark as read';
  // Clear is always there: with nothing selected it is the way out.
  document.getElementById('selectionClearBtn').textContent = n ? 'Clear' : 'Cancel';
  document.querySelectorAll('.article-card').forEach(card => {
    const on = selectedIds.has(parseInt(card.dataset.id));
    card.classList.toggle('selected', on);
    const box = card.querySelector('.card-select');
    if (box) box.checked = on;
  });
}

function closeSetModal() {
  if (window._setAbort) window._setAbort.abort();
  document.getElementById('setModal').classList.add('hidden');
}

async function analyseSet({ ids, tag, label }) {
  const modal = document.getElementById('setModal');
  const result = document.getElementById('setResult');
  const saveBtn = document.getElementById('setSaveBtn');
  document.getElementById('setTitle').textContent = `Analyze ${label}`;
  saveBtn.hidden = true;
  lastSetAnalysis = null;
  claudeSet = null;
  document.getElementById('setClaudeActions').hidden = true;
  document.getElementById('setNoText').hidden = true;
  result.innerHTML = '<div class="vibe-meta">Loading articles…</div>';
  modal.classList.remove('hidden');

  let articles;
  try {
    const query = ids ? `ids=${ids.join(',')}` : `tag=${encodeURIComponent(tag)}`;
    const res = await authFetch(`/api/articles/set?${query}`);
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `server answered ${res.status}`);
    articles = (await res.json()).filter(a => a.source !== 'vibe');
  } catch (error) {
    result.innerHTML = `<div class="vibe-meta set-error">Could not load the articles: ${escapeHtml(error.message)}</div>`;
    return;
  }

  renderSetNoText(articles);

  // Claude can read the set even without local summaries or Ollama.
  claudeSet = { ids, tag, label, prompt: null };
  document.getElementById('setClaudeActions').hidden = false;

  if (articles.length < 2) {
    result.innerHTML = '<div class="vibe-meta">Analysis needs at least two articles (saved analyses don\'t count).</div>';
    return;
  }

  // Summarizing first only helps articles that have text to summarize.
  const missing = articles.filter(a => !a.insight_summary && a.has_text !== false);
  const notes = articles.filter(a => a.note).length;
  const meta = `${articles.length} articles · ${articles.length - missing.length} with AI summaries · ${notes} with your take`;

  if (missing.length) {
    result.innerHTML = `<div class="vibe-meta">${meta}</div>
      <p class="set-missing">${missing.length === 1 ? 'One article has' : `${missing.length} articles have`} no AI summary yet, so the AI would only see ${missing.length === 1 ? 'its' : 'their'} title and excerpt. Summarizing first gives a much better analysis, but takes a while.</p>
      <div class="vibe-save-row set-choice">
        <button type="button" class="btn btn-primary btn-small" id="setSummariseFirstBtn">Summarize them first</button>
        <button type="button" class="btn btn-secondary btn-small" id="setAnyway">Analyze anyway</button>
      </div>`;
    document.getElementById('setAnyway').onclick = () => runSetAnalysis(articles, { ids, tag, label, meta });
    document.getElementById('setSummariseFirstBtn').onclick = async () => {
      result.innerHTML = `<div class="vibe-meta">Summarizing ${missing.length} article${missing.length === 1 ? '' : 's'}… progress shows in the sidebar. You can close this window; summaries keep saving.</div>`;
      await startBatchInsights(missing);
      if (modal.classList.contains('hidden')) return;
      analyseSet({ ids, tag, label });
    };
    return;
  }

  runSetAnalysis(articles, { ids, tag, label, meta });
}

async function runSetAnalysis(articles, { tag, label, meta }) {
  const result = document.getElementById('setResult');
  const { connected } = await Ollama.checkConnection();
  if (!connected) {
    result.innerHTML = `<div class="vibe-meta">${meta}</div><p class="set-error">Ollama is not running on this computer. Start it with <code>ollama serve</code> and try again.</p>`;
    return;
  }

  result.innerHTML = `<div class="vibe-meta">${meta}</div><div id="setStream" class="insights-stream">Reading the articles together…</div>`;
  const abort = new AbortController();
  window._setAbort = abort;
  try {
    const data = await Ollama.generateSetAnalysis(articles, label, {
      signal: abort.signal,
      onToken(token, full) {
        const el = document.getElementById('setStream');
        if (el) el.textContent = generatingText(full);
      },
      onModelFallback(previous, replacement) {
        showToast(`${previous} is no longer installed — using ${replacement}`);
      }
    });
    if (data._parseError) {
      result.innerHTML = `<div class="vibe-meta">${meta}</div><p class="set-error">Couldn't generate — try again.</p>`;
      return;
    }
    lastSetAnalysis = { label, tag, data, articles, meta };
    result.innerHTML = `<div class="vibe-meta">${meta}</div>${setAnalysisHtml(data, articles)}`;
    document.getElementById('setSaveBtn').hidden = false;
  } catch (error) {
    if (error.name === 'AbortError') return;
    result.innerHTML = `<div class="vibe-meta">${meta}</div><p class="set-error">Analysis failed: ${escapeHtml(error.message)}</p>`;
  } finally {
    if (window._setAbort === abort) window._setAbort = null;
  }
}

// The model refers to articles by their number in the prompt ([1], [2]…).
function setItemTitle(ref, articles) {
  const n = typeof ref === 'number' ? ref : parseInt(String(ref).replace(/[^\d]/g, ''), 10);
  if (Number.isInteger(n) && articles[n - 1] && /^\[?\s*\d+\s*\]?$/.test(String(ref).trim())) return articles[n - 1].title;
  return String(ref);
}

function setList(items) {
  return `<ul>${items.map(i => `<li>${escapeHtml(typeof i === 'string' ? i : Object.values(i || {}).join(' — '))}</li>`).join('')}</ul>`;
}

// Plain, sanitizable HTML — used in the modal and as the saved entry's body.
function setAnalysisHtml(data, articles) {
  const arr = (v) => Array.isArray(v) ? v.filter(Boolean) : v ? [v] : [];
  let html = '';
  if (data.overview) html += `<h2>What these add up to</h2><p>${escapeHtml(data.overview)}</p>`;
  const themes = arr(data.themes).filter(t => t && typeof t === 'object' && t.name);
  if (themes.length) {
    html += '<h2>Themes</h2>';
    for (const t of themes) {
      html += `<h3>${escapeHtml(t.name)}</h3>`;
      if (t.description) html += `<p>${escapeHtml(t.description)}</p>`;
      const items = arr(t.items).map(i => setItemTitle(i, articles));
      if (items.length) html += setList(items);
    }
  }
  const sections = [
    ['tensions', 'Tensions'],
    ['my_takes', 'Your takes across the set'],
    ['puzzles', 'Puzzles'],
    ['field_sites', 'Possible field sites'],
    ['questions', 'Research questions']
  ];
  for (const [key, title] of sections) {
    const value = data[key];
    if (!value || (Array.isArray(value) && !value.length)) continue;
    html += `<h2>${title}</h2>` + (Array.isArray(value) ? setList(value) : `<p>${escapeHtml(String(value))}</p>`);
  }
  html += `<h2>Articles</h2><ol class="set-articles">${articles.map(a => `<li>${escapeHtml(a.title)}</li>`).join('')}</ol>`;
  return `<div class="set-analysis">${html}</div>`;
}

async function saveSetAnalysis() {
  if (!lastSetAnalysis) return;
  const { label, tag, data, articles, meta } = lastSetAnalysis;
  const btn = document.getElementById('setSaveBtn');
  btn.disabled = true;
  try {
    const res = await authFetch('/api/articles', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        source: 'vibe',
        title: `Analysis: ${label} (${new Date().toLocaleDateString()})`,
        content: `<p class="vibe-meta">${escapeHtml(meta)}</p>${setAnalysisHtml(data, articles)}`,
        excerpt: String(data.overview || data.summary || '').substring(0, 200),
        tags: tag ? [tag] : []
      })
    });
    if (!res.ok) throw new Error(`server answered ${res.status}`);
    showToast('Analysis saved to your library', { saved: true });
    btn.hidden = true;
    loadArticles();
    loadTags();
  } catch (error) {
    showToast('Not saved: ' + error.message);
  } finally {
    btn.disabled = false;
  }
}

// --- Send to Zotero ---
//
// A tag or a selection becomes a NEW Zotero collection (optionally inside an
// existing one). The server does the Zotero calls (src/zoteroexport.js); this
// drives them in chunks for progress and reports per item.

const ZOTERO_EXPORT_CHUNK = 25; // = EXPORT_CHUNK in src/zoteroexport.js
let zx = null; // { ids, tag, label, preview, running, cancelled }

function localDate() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// The analysis in the Analyze window, if it is for this set.
function currentAnalysisFor(set) {
  return lastSetAnalysis && lastSetAnalysis.label === set.label ? lastSetAnalysis : null;
}

function zxKeyProblemHtml(preview) {
  const link = `<a href="${escapeHtml(preview.keysUrl || 'https://www.zotero.org/settings/keys')}" target="_blank" rel="noopener noreferrer">zotero.org/settings/keys</a>`;
  const why = preview.writeProblem === 'no-notes'
    ? 'Your Zotero API key can write items but not notes.'
    : preview.writeProblem === 'unreachable'
    ? "Couldn't check your Zotero API key (Zotero did not answer)."
    : 'Your Zotero API key is read-only.';
  return `<p><strong>${why}</strong> Sending needs a key with <em>Allow write access</em> and <em>Allow notes access</em>. Edit your key (or make a new one) at ${link}, then save it in Zotero settings.</p>`;
}

async function openZoteroExport({ ids, tag, label, fromSelection = false }) {
  zx = { ids: ids || null, tag: tag || null, label, preview: null, running: false, cancelled: false, fromSelection };
  const modal = document.getElementById('zoteroExportModal');
  document.getElementById('zxTitle').textContent = `Send ${label} to Zotero`;
  document.getElementById('zxForm').hidden = false;
  document.getElementById('zxProgress').hidden = true;
  document.getElementById('zxReport').hidden = true;
  document.getElementById('zxKeyProblem').hidden = true;
  document.getElementById('zxSetNoteRow').hidden = true;
  document.getElementById('zxSummary').textContent = 'Checking your Zotero key…';
  document.getElementById('zxName').value = tag || `Keeper – ${localDate()}`;
  document.getElementById('zxItemType').value = localStorage.getItem('keeper_zotero_item_type') || 'newspaperArticle';
  const send = document.getElementById('zxSendBtn');
  send.disabled = true; send.hidden = false; send.textContent = 'Send';
  document.getElementById('zxCloseBtn').textContent = 'Cancel';
  modal.classList.remove('hidden');

  try {
    const query = ids ? `ids=${ids.join(',')}` : `tag=${encodeURIComponent(tag)}`;
    const res = await authFetch(`/api/zotero/export/preview?${query}`);
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      document.getElementById('zxSummary').innerHTML = body.error === 'Zotero not configured'
        ? 'Zotero isn\'t set up yet. <button type="button" class="link-btn" onclick="closeZoteroExport(); openZoteroModal()">Open Zotero settings</button>'
        : `Couldn't prepare the export: ${escapeHtml(body.error || `server answered ${res.status}`)}`;
      return;
    }
    zx.preview = body;
    const n = body.count, inZ = body.inZotero;
    document.getElementById('zxSummary').textContent = n
      ? `${n} article${n === 1 ? '' : 's'} will be sent${inZ ? ` · ${inZ} already in Zotero (added to the new collection, not duplicated)` : ''}.`
      : 'Nothing to send (saved analyses are not exported).';
    if (!body.canWrite) {
      const box = document.getElementById('zxKeyProblem');
      box.innerHTML = zxKeyProblemHtml(body);
      box.hidden = false;
    }
    const current = currentAnalysisFor(zx);
    if (current || body.savedAnalysis) {
      document.getElementById('zxSetNoteLabel').textContent = current
        ? 'Add the analysis from the Analyze window as a collection note'
        : `Add the saved analysis (${body.savedAnalysis.title}) as a collection note`;
      document.getElementById('zxSetNoteRow').hidden = false;
    }
    send.disabled = !(n && body.canWrite);
  } catch (error) {
    document.getElementById('zxSummary').textContent = `Couldn't prepare the export: ${error.message}`;
  }

  // Parent collections (optional); failure just leaves "Top level".
  try {
    const res = await authFetch('/api/zotero/collections');
    if (res.ok) {
      const collections = (await res.json()).sort((a, b) => a.name.localeCompare(b.name));
      document.getElementById('zxParent').innerHTML = '<option value="">— Top level —</option>' +
        collections.map(c => `<option value="${escapeHtml(c.key)}">${escapeHtml(c.name)}</option>`).join('');
    }
  } catch { /* optional */ }
}

function closeZoteroExport() {
  if (zx && zx.running) {
    if (!confirm('Stop sending? Items already sent stay in Zotero.')) return;
    zx.cancelled = true;
  }
  document.getElementById('zoteroExportModal').classList.add('hidden');
}

async function zxPost(path, payload) {
  const res = await authFetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const error = new Error(body.error || `server answered ${res.status}`);
    error.code = body.code;
    throw error;
  }
  return body;
}

async function runZoteroExport() {
  if (!zx || !zx.preview || zx.running) return;
  const name = document.getElementById('zxName').value.trim();
  if (!name) { document.getElementById('zxName').focus(); return; }
  const parent = document.getElementById('zxParent').value || null;
  const itemType = document.getElementById('zxItemType').value;
  localStorage.setItem('keeper_zotero_item_type', itemType);
  const wantSetNote = !document.getElementById('zxSetNoteRow').hidden && document.getElementById('zxSetNote').checked;
  const ids = zx.preview.ids;

  zx.running = true;
  document.getElementById('zxForm').hidden = true;
  document.getElementById('zxProgress').hidden = false;
  document.getElementById('zxSendBtn').hidden = true;
  document.getElementById('zxCloseBtn').textContent = 'Stop';
  const status = document.getElementById('zxStatus');
  const bar = document.getElementById('zxBar');
  const results = [];
  let collection = null, fatal = null, setNote = null;

  try {
    status.textContent = 'Creating the collection…';
    collection = (await zxPost('/api/zotero/export/collection', { name, parent })).key;

    for (let i = 0; i < ids.length && !zx.cancelled; i += ZOTERO_EXPORT_CHUNK) {
      const chunk = ids.slice(i, i + ZOTERO_EXPORT_CHUNK);
      status.textContent = `Sending ${Math.min(i + chunk.length, ids.length)} of ${ids.length}…`;
      try {
        const body = await zxPost('/api/zotero/export/items', { collection, ids: chunk, itemType });
        results.push(...body.results);
      } catch (error) {
        if (error.code === 'zotero_write_forbidden') throw error;
        // Keys of items created before the failure are already saved, so
        // sending again adds them rather than duplicating them.
        chunk.forEach(id => results.push({ id, title: null, item: 'failed', note: null, error: `${error.message} — some may have been created; send again to finish` }));
      }
      bar.style.width = `${Math.round(100 * Math.min(i + chunk.length, ids.length) / ids.length)}%`;
    }

    if (wantSetNote && !zx.cancelled) {
      status.textContent = 'Adding the analysis note…';
      const current = currentAnalysisFor(zx);
      try {
        await zxPost('/api/zotero/export/set-note', {
          collection, label: zx.label, ids, tag: zx.tag,
          analysisHtml: current ? setAnalysisHtml(current.data, current.articles) : ''
        });
        setNote = 'added';
      } catch (error) {
        setNote = `failed: ${error.message}`;
      }
    }
  } catch (error) {
    fatal = error;
  } finally {
    zx.running = false;
  }

  renderZoteroReport({ name, collection, results, fatal, setNote, cancelled: zx.cancelled });
  // Sent from the selection bar: the batch is done, so is selecting.
  if (zx.fromSelection && selectMode) setSelectMode(false);
  loadArticles();
}

function renderZoteroReport({ name, collection, results, fatal, setNote, cancelled }) {
  document.getElementById('zxProgress').hidden = true;
  const report = document.getElementById('zxReport');
  report.hidden = false;
  document.getElementById('zxCloseBtn').textContent = 'Done';
  const label = { created: 'Created', added: 'Added to collection', failed: 'Failed' };
  const noteLabel = { created: 'Note added', updated: 'Note updated', none: 'Nothing to note', failed: 'Note failed' };
  const count = (pred) => results.filter(pred).length;
  let html = '';
  if (fatal) {
    html += fatal.code === 'zotero_write_forbidden'
      ? `<div class="zx-problem">${zxKeyProblemHtml({ writeProblem: 'read-only', keysUrl: 'https://www.zotero.org/settings/keys' })}</div>`
      : `<p class="set-error">Stopped: ${escapeHtml(fatal.message)}</p>`;
  }
  if (collection) {
    html += `<p class="zx-summary">Collection <strong>${escapeHtml(name)}</strong>: ${count(r => r.item === 'created')} created · ${count(r => r.item === 'added')} added · ${count(r => r.note === 'updated')} notes updated · ${count(r => r.item === 'failed' || r.note === 'failed')} failed${cancelled ? ' · stopped early' : ''}.${setNote ? ` Analysis note: ${escapeHtml(setNote)}.` : ''}</p>`;
  }
  if (results.length) {
    html += `<table class="zx-table"><thead><tr><th>Article</th><th>Item</th><th>Keeper note</th></tr></thead><tbody>${results.map(r => {
      const title = r.title || (allArticlesById(r.id) || {}).title || `#${r.id}`;
      return `<tr class="${r.error ? 'zx-failed' : ''}"><td dir="${textDir(title)}">${escapeHtml(title)}${r.error ? `<div class="zx-error">${escapeHtml(r.error)}</div>` : ''}</td><td>${label[r.item] || '—'}</td><td>${noteLabel[r.note] || '—'}</td></tr>`;
    }).join('')}</tbody></table>`;
  }
  report.innerHTML = html;
}

function allArticlesById(id) {
  return allArticles.find(a => a.id === id) || null;
}

// --- Range Vibe ---

window._lastVibeResult = null;

async function runRangeVibe(days, startTs, endTs) {
  const resultDiv = document.getElementById('rangeVibeResult');
  const { connected } = await Ollama.checkConnection();
  if (!connected) {
    showToast('Ollama not running. Start it with: ollama serve');
    return;
  }

  const now = Date.now();
  if (days) {
    endTs = now;
    startTs = now - (days * 24 * 60 * 60 * 1000);
  }

  window._lastVibeResult = null;
  resultDiv.style.display = 'block';
  resultDiv.innerHTML = '<div class="vibe-meta">Loading articles...</div>';

  try {
    const res = await authFetch(`/api/articles/range?start=${startTs}&end=${endTs}`);
    const articles = await res.json();

    if (articles.length === 0) {
      resultDiv.innerHTML = '<div class="vibe-meta">No articles saved in this period.</div>';
      return;
    }

    const rangeLabel = days
      ? `in the last ${days} days`
      : `from ${new Date(startTs).toLocaleDateString()} to ${new Date(endTs).toLocaleDateString()}`;

    const dateTitle = days
      ? `Last ${days} days`
      : `${new Date(startTs).toLocaleDateString()} - ${new Date(endTs).toLocaleDateString()}`;

    resultDiv.innerHTML = `<div class="vibe-meta">${articles.length} articles ${rangeLabel}</div><div id="vibeStream" class="insights-stream">Analyzing reading patterns...</div>`;

    let vibeSummary = '';
    await Ollama.generateRangeVibe(articles, rangeLabel, {
      onToken(token, full) {
        document.getElementById('vibeStream').textContent = full;
      },
      onDone(full) {
        vibeSummary = full;
        document.getElementById('vibeStream').textContent = full;
      }
    });

    // Research themes analysis
    resultDiv.innerHTML += '<div id="themeStream" class="insights-stream" style="margin-top:12px;">Analyzing research themes...</div>';
    let themesData = null;
    try {
      themesData = await Ollama.generateResearchThemes(articles, rangeLabel, {
        onToken(token, full) {
          document.getElementById('themeStream').textContent = generatingText(full);
        }
      });
      if (themesData._parseError) {
        document.getElementById('themeStream').textContent = "Couldn't analyze themes — try again.";
        themesData = null;
      } else {
        renderResearchThemes(themesData, resultDiv);
      }
    } catch {
      // Theme analysis is bonus — don't fail the whole vibe
    }

    // Store result for saving
    window._lastVibeResult = {
      title: `Range Vibe: ${dateTitle}`,
      summary: vibeSummary,
      themes: themesData,
      articleCount: articles.length,
      rangeLabel
    };

    // Add save button
    resultDiv.innerHTML += '<div class="vibe-save-row"><button class="btn btn-primary btn-small" onclick="saveRangeVibe()">Save to Library</button></div>';
  } catch (error) {
    resultDiv.innerHTML = `<div class="vibe-meta" style="color:var(--accent);">Error: ${error.message}</div>`;
  }
}

async function saveRangeVibe() {
  if (!window._lastVibeResult) return;

  const { title, summary, themes, articleCount, rangeLabel } = window._lastVibeResult;

  // Build content with formatted sections
  let content = `<h2>Reading Patterns</h2>\n<p>${escapeHtml(summary)}</p>\n`;
  content += `<p class="vibe-meta">${articleCount} articles ${escapeHtml(rangeLabel)}</p>\n`;

  if (themes) {
    if (themes.themes && themes.themes.length) {
      content += '<h2>Research Themes</h2>\n';
      for (const t of themes.themes) {
        content += `<h3>${escapeHtml(t.name)}</h3>\n<p>${escapeHtml(t.description || '')}</p>\n`;
        if (t.items && t.items.length) {
          content += '<ul>' + t.items.map(i => `<li>${escapeHtml(i)}</li>`).join('') + '</ul>\n';
        }
      }
    }
    if (themes.connections && themes.connections.length) {
      content += '<h2>Connections</h2>\n<ul>' + themes.connections.map(c => `<li>${escapeHtml(c)}</li>`).join('') + '</ul>\n';
    }
    if (themes.gaps && themes.gaps.length) {
      content += '<h2>Gaps</h2>\n<ul>' + themes.gaps.map(g => `<li>${escapeHtml(g)}</li>`).join('') + '</ul>\n';
    }
  }

  try {
    await authFetch('/api/articles', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        source: 'vibe',
        title,
        content,
        excerpt: summary.substring(0, 200)
      })
    });
    showToast('Range Vibe saved to library');
    window._lastVibeResult = null;
    loadArticles();
  } catch (error) {
    showToast('Failed to save: ' + error.message);
  }
}

function renderResearchThemes(data, container) {
  const themeStream = document.getElementById('themeStream');
  if (!themeStream) return;

  let html = '<div class="research-themes">';

  if (data.themes && data.themes.length) {
    html += '<h4 style="margin-bottom:8px;">Research Themes</h4>';
    html += data.themes.map(t => `
      <div class="theme-cluster">
        <h4>${escapeHtml(t.name)}</h4>
        <p>${escapeHtml(t.description || '')}</p>
        ${t.items && t.items.length ? `<ul>${t.items.map(i => `<li>${escapeHtml(i)}</li>`).join('')}</ul>` : ''}
      </div>
    `).join('');
  }

  if (data.connections && data.connections.length) {
    html += `<div class="theme-connections"><h4>Connections</h4><ul>${data.connections.map(c => `<li>${escapeHtml(c)}</li>`).join('')}</ul></div>`;
  }

  if (data.gaps && data.gaps.length) {
    html += `<div class="theme-gaps"><h4>Gaps</h4><ul>${data.gaps.map(g => `<li>${escapeHtml(g)}</li>`).join('')}</ul></div>`;
  }

  html += '</div>';
  themeStream.outerHTML = html;
}

// --- Fetch Full Text ---

async function fetchFullText() {
  if (!currentArticle) return;

  const row = document.getElementById('fetchFullTextRow');
  row.innerHTML = '<span class="fetch-fulltext-status">Fetching full text...</span>';

  try {
    const res = await authFetch(`/api/articles/${currentArticle.id}/fetch-fulltext`, {
      method: 'POST'
    });

    if (!res.ok) {
      const err = await res.json();
      let msg = escapeHtml(err.error);
      if (err.attempts && err.attempts.length) {
        msg += '<br><small style="color:var(--text-secondary);">' + err.attempts.map(a => escapeHtml(a)).join('<br>') + '</small>';
      }
      row.innerHTML = `<span class="fetch-fulltext-status">${msg}</span>
        <button class="btn btn-secondary btn-small" onclick="fetchFullText()">Retry</button>
        <label class="btn btn-primary btn-small upload-pdf-btn">Upload PDF<input type="file" accept=".pdf" onchange="uploadPdf(this)" style="display:none;" /></label>`;
      return;
    }

    const result = await res.json();
    const methodLabels = {
      unpaywall_html: 'Unpaywall (Open Access)',
      unpaywall_pdf: 'Unpaywall PDF (Open Access)',
      semantic_scholar_pdf: 'Semantic Scholar (Open Access)',
      doi_direct: 'Publisher page (DOI)',
      zotero_fulltext: 'Zotero indexed text',
      zotero_pdf: 'Zotero PDF attachment'
    };

    row.innerHTML = `<span class="fetch-fulltext-status" style="color: green;">Full text retrieved via ${methodLabels[result.method] || result.method} (${result.wordCount} words, ${result.readingTime} min read)</span>`;
    showToast('Full text fetched successfully');

    // Reload the article to show the new content
    openReader(currentArticle.id);
  } catch (error) {
    row.innerHTML = `<span class="fetch-fulltext-status" style="color:var(--accent);">Failed: ${escapeHtml(error.message)}</span><button class="btn btn-secondary btn-small" onclick="fetchFullText()" style="margin-left:8px;">Retry</button>`;
  }
}

function cleanPdfText(text) {
  // Conservative line-by-line cleanup: only remove clear artifacts, never cut article content
  let lines = text.split('\n');

  lines = lines.filter(line => {
    const trimmed = line.trim();
    if (!trimmed) return true;
    // Standalone page numbers
    if (/^\d{1,4}$/.test(trimmed)) return false;
    // Running headers/footers: "220 N. KERSSENS" pattern
    if (/^\d{1,4}\s+[A-Z]\.\s+[A-Z]/.test(trimmed) && trimmed.length < 60) return false;
    // DOI / URL-only lines
    if (/^https?:\/\/doi\.org/i.test(trimmed)) return false;
    // Citation metadata (kept — useful for reference)
    if (/^Full Terms\s*(& |and )/i.test(trimmed)) return false;
    if (/^Submit your article/i.test(trimmed)) return false;
    if (/^(Article views|View related|View Crossmark|Citing articles|View citing)/i.test(trimmed)) return false;
    if (/^Published online:/i.test(trimmed)) return false;
    // Contact/copyright footer
    if (/^CONTACT\s+\w/i.test(trimmed)) return false;
    if (/^©\s*\d{4}\s*The Author/i.test(trimmed)) return false;
    if (/^This is an Open Access article distributed/i.test(trimmed)) return false;
    if (/permits non-commercial re-use, distribution/i.test(trimmed)) return false;
    if (/provided the original work is properly cited/i.test(trimmed)) return false;
    return true;
  });

  // Consolidate runs of 3+ blank lines down to 2
  let result = [];
  let blankCount = 0;
  for (const line of lines) {
    if (!line.trim()) {
      blankCount++;
      if (blankCount <= 2) result.push(line);
    } else {
      blankCount = 0;
      result.push(line);
    }
  }

  return result.join('\n').trim();
}

async function uploadPdf(input) {
  if (!currentArticle || !input.files.length) return;

  const file = input.files[0];
  if (!file.name.endsWith('.pdf')) {
    showToast('Please select a PDF file');
    return;
  }

  const row = document.getElementById('fetchFullTextRow');
  row.innerHTML = `<span class="fetch-fulltext-status">Extracting text from ${escapeHtml(file.name)}...</span>`;

  try {
    // Extract text client-side using pdf.js
    const arrayBuffer = await file.arrayBuffer();
    const pdf = await pdfjsLib.getDocument({ data: arrayBuffer }).promise;
    let fullText = '';

    for (let i = 1; i <= pdf.numPages; i++) {
      const page = await pdf.getPage(i);
      const textContent = await page.getTextContent();
      const pageText = textContent.items.map(item => item.str).join(' ');
      fullText += pageText + '\n\n';
    }

    fullText = cleanPdfText(fullText);
    if (fullText.length < 100) {
      row.innerHTML = `<span class="fetch-fulltext-status" style="color:var(--accent);">PDF text extraction returned too little text (${fullText.length} chars). Is this a scanned PDF?</span>
        <label class="btn btn-secondary btn-small upload-pdf-btn">Try Another<input type="file" accept=".pdf" onchange="uploadPdf(this)" style="display:none;" /></label>`;
      return;
    }

    row.innerHTML = `<span class="fetch-fulltext-status">Extracted ${fullText.split(/\s+/).length} words from ${pdf.numPages} pages. Saving...</span>`;

    // Send plain text only. The server escapes it and builds the stored HTML
    // itself, so no client-supplied markup is ever persisted.
    const res = await authFetch(`/api/articles/${currentArticle.id}/upload-pdf`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: fullText })
    });

    if (!res.ok) {
      const err = await res.json();
      row.innerHTML = `<span class="fetch-fulltext-status" style="color:var(--accent);">${escapeHtml(err.error)}</span>
        <label class="btn btn-secondary btn-small upload-pdf-btn">Retry Upload<input type="file" accept=".pdf" onchange="uploadPdf(this)" style="display:none;" /></label>`;
      return;
    }

    const result = await res.json();
    row.innerHTML = `<span class="fetch-fulltext-status" style="color: green;">Full text extracted from PDF (${result.wordCount} words, ${result.readingTime} min read)</span>`;
    showToast('PDF text extracted successfully');
    openReader(currentArticle.id);
  } catch (error) {
    row.innerHTML = `<span class="fetch-fulltext-status" style="color:var(--accent);">Extraction failed: ${escapeHtml(error.message)}</span>
      <label class="btn btn-secondary btn-small upload-pdf-btn">Retry Upload<input type="file" accept=".pdf" onchange="uploadPdf(this)" style="display:none;" /></label>`;
  }
}

// --- Zotero ---

function capitalize(s) {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

async function openZoteroModal() {
  const modal = document.getElementById('zoteroModal');
  modal.classList.remove('hidden');

  // Check if already configured
  try {
    const res = await authFetch('/api/zotero/settings');
    const settings = await res.json();
    if (settings.configured) {
      document.getElementById('zoteroUserId').value = settings.userId || '';
      document.getElementById('zoteroApiKey').value = '••••••••';
      document.getElementById('zoteroDisconnectBtn').style.display = '';
      document.getElementById('zoteroImport').style.display = '';
      document.getElementById('zoteroConnectionStatus').textContent = 'Connected';
      document.getElementById('zoteroConnectionStatus').className = 'ollama-connection-msg success';
      loadZoteroCollections();
    } else {
      document.getElementById('zoteroImport').style.display = 'none';
      document.getElementById('zoteroDisconnectBtn').style.display = 'none';
    }
  } catch {
    // first time, show setup
  }
}

async function testZoteroConnection() {
  const status = document.getElementById('zoteroConnectionStatus');
  status.textContent = 'Testing...';
  status.className = 'ollama-connection-msg';

  const userId = document.getElementById('zoteroUserId').value.trim();
  const apiKey = document.getElementById('zoteroApiKey').value.trim();

  if (!userId || !apiKey || apiKey === '••••••••') {
    status.textContent = 'Enter your User ID and API key first.';
    status.className = 'ollama-connection-msg error';
    return;
  }

  // Save temporarily to test
  try {
    await authFetch('/api/zotero/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ apiKey, userId })
    });

    const res = await authFetch('/api/zotero/test', { method: 'POST' });
    const data = await res.json();

    if (data.connected) {
      status.textContent = 'Connected successfully!';
      status.className = 'ollama-connection-msg success';
    } else {
      status.textContent = 'Connection failed: ' + (data.error || 'Unknown error');
      status.className = 'ollama-connection-msg error';
    }
  } catch (error) {
    status.textContent = 'Connection failed: ' + error.message;
    status.className = 'ollama-connection-msg error';
  }
}

async function saveZoteroSettings() {
  const userId = document.getElementById('zoteroUserId').value.trim();
  const apiKey = document.getElementById('zoteroApiKey').value.trim();

  if (!userId || !apiKey || apiKey === '••••••••') {
    showToast('Enter User ID and API key');
    return;
  }

  try {
    await authFetch('/api/zotero/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ apiKey, userId })
    });
    showToast('Zotero settings saved');
    document.getElementById('zoteroImport').style.display = '';
    document.getElementById('zoteroDisconnectBtn').style.display = '';
    loadZoteroCollections();
  } catch (error) {
    showToast('Failed to save: ' + error.message);
  }
}

async function disconnectZotero() {
  if (!confirm('Disconnect Zotero? Imported articles will remain.')) return;
  try {
    await authFetch('/api/zotero/settings', { method: 'DELETE' });
    document.getElementById('zoteroUserId').value = '';
    document.getElementById('zoteroApiKey').value = '';
    document.getElementById('zoteroImport').style.display = 'none';
    document.getElementById('zoteroDisconnectBtn').style.display = 'none';
    document.getElementById('zoteroConnectionStatus').textContent = '';
    showToast('Zotero disconnected');
  } catch (error) {
    showToast('Failed: ' + error.message);
  }
}

async function loadZoteroCollections() {
  const select = document.getElementById('zoteroCollectionSelect');
  select.innerHTML = '<option value="">Loading...</option>';
  try {
    const res = await authFetch('/api/zotero/collections');
    const collections = await res.json();
    select.innerHTML = '<option value="">Select a collection...</option>' +
      collections.map(c => `<option value="${escapeHtml(c.key)}">${escapeHtml(c.name)} (${escapeHtml(c.numItems)})</option>`).join('');
  } catch {
    select.innerHTML = '<option value="">Failed to load collections</option>';
  }
}

async function previewZoteroByDate() {
  const start = document.getElementById('zoteroStartDate').value;
  const end = document.getElementById('zoteroEndDate').value;
  if (!start || !end) { showToast('Select both dates'); return; }
  await previewZoteroItems('/api/zotero/preview/daterange', { startDate: start, endDate: end });
}

async function previewZoteroByCollection() {
  const key = document.getElementById('zoteroCollectionSelect').value;
  if (!key) { showToast('Select a collection'); return; }
  await previewZoteroItems('/api/zotero/preview/collection', { collectionKey: key });
}

async function previewZoteroBySearch() {
  const query = document.getElementById('zoteroSearchInput').value.trim();
  if (!query) { showToast('Enter a search query'); return; }
  await previewZoteroItems('/api/zotero/preview/search', { query });
}

async function previewZoteroItems(endpoint, body) {
  const resultsDiv = document.getElementById('zoteroPreviewResults');
  const listDiv = document.getElementById('zoteroPreviewList');
  const countSpan = document.getElementById('zoteroPreviewCount');

  resultsDiv.style.display = '';
  listDiv.innerHTML = '<div style="padding:12px;color:var(--text-secondary);">Loading from Zotero...</div>';

  try {
    const res = await authFetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    const items = await res.json();

    if (items.error) throw new Error(items.error);

    zoteroPreviewItems = items;
    countSpan.textContent = `${items.length} item(s) found`;
    document.getElementById('zoteroSelectAll').checked = true;

    if (items.length === 0) {
      listDiv.innerHTML = '<div style="padding:12px;color:var(--text-secondary);">No items found.</div>';
      return;
    }

    listDiv.innerHTML = items.map((item, i) => {
      const authors = (item.creators || [])
        .filter(c => c.creatorType === 'author')
        .map(c => `${c.firstName || ''} ${c.lastName || ''}`.trim())
        .join(', ');
      return `
        <div class="zotero-preview-item">
          <input type="checkbox" checked data-index="${i}" />
          <div class="zotero-item-info">
            <div class="zotero-item-title">${escapeHtml(item.title || 'Untitled')}</div>
            <div class="zotero-item-meta">${escapeHtml(authors)}${item.date ? ` (${escapeHtml(item.date)})` : ''}${item.publicationTitle ? ` — ${escapeHtml(item.publicationTitle)}` : ''}</div>
          </div>
          <span class="zotero-item-type">${escapeHtml(item.itemType || '')}</span>
        </div>
      `;
    }).join('');
  } catch (error) {
    listDiv.innerHTML = `<div style="padding:12px;color:var(--accent);">Error: ${error.message}</div>`;
  }
}

async function importSelectedZotero() {
  const checkboxes = document.querySelectorAll('.zotero-preview-item input[type="checkbox"]:checked');
  const selectedKeys = Array.from(checkboxes).map(cb => zoteroPreviewItems[parseInt(cb.dataset.index)].key);

  if (selectedKeys.length === 0) {
    showToast('No items selected');
    return;
  }

  const statusDiv = document.getElementById('zoteroImportStatus');
  const importBtn = document.getElementById('zoteroImportBtn');
  statusDiv.style.display = '';
  statusDiv.textContent = `Importing ${selectedKeys.length} item(s)...`;
  importBtn.disabled = true;
  importBtn.textContent = 'Importing...';

  try {
    const res = await authFetch('/api/zotero/import/selected', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ keys: selectedKeys })
    });
    const result = await res.json();

    if (result.error) throw new Error(result.error);

    let parts = [];
    if (result.imported.length) parts.push(`${result.imported.length} imported`);
    if (result.skipped.length) parts.push(`${result.skipped.length} skipped`);
    if (result.failed.length) parts.push(`${result.failed.length} failed`);
    const status = parts.join(' · ');
    statusDiv.textContent = status;

    // Show details for failures
    if (result.failed.length) {
      statusDiv.innerHTML += '<ul class="zotero-fail-list">' +
        result.failed.map(f => `<li>"${escapeHtml(f.title)}": ${escapeHtml(f.error)}</li>`).join('') +
        '</ul>';
    }

    showToast(status);
    loadArticles();
    loadTags();
  } catch (error) {
    statusDiv.textContent = 'Import failed: ' + error.message;
    showToast('Import failed: ' + error.message);
  } finally {
    importBtn.disabled = false;
    importBtn.textContent = 'Import Selected';
  }
}

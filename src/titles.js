// Server-side access to public/titles.js, so the Worker and the browser
// agree on what a missing title is (same pattern as src/textstate.js).
import '../public/titles.js';

export const { isIdLike, titleFromUrl, cleanTitleHint, isMissingTitle, TITLE_MAX } = globalThis.KeeperTitles;

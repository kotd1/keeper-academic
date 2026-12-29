// Server-side access to public/textstate.js: the same hasFullText() the
// browser uses, so the two can never disagree. That file is a plain script
// that sets globalThis.KeeperText; importing it for its side effect works in
// the Worker bundle and in Node tests alike.
import '../public/textstate.js';

export const { hasFullText, hasTextToAnalyse, isPartialText, textState, isPlaceholderExcerpt, pastedTextToHtml, plainText, countWords } = globalThis.KeeperText;

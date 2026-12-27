// Server-side access to public/contenttype.js, so the Worker and the browser
// share one domain list (same pattern as src/titles.js).
import '../public/contenttype.js';

export const { classify, isContentType, CONTENT_TYPES, LABELS } = globalThis.KeeperContentType;

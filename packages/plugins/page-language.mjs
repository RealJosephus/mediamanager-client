import { localize } from './localize.mjs';
import messages from './player-labels.mjs';

// The workspace supplies the UI language within this script's lexical scope.
// The page's own lang, metadata, subtitles and document direction stay intact.
const locale = typeof pluginLocale === 'string' ? pluginLocale : 'en-US';
export const tr = localize(messages, locale);
export const pageDirection = ['ar', 'he'].includes(locale.split('-')[0]) ? 'rtl' : 'ltr';

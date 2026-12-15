import messages from './player-labels.mjs';

// The workspace supplies the UI language within this script's lexical scope.
// The page's own lang, metadata, subtitles and document direction stay intact.
const locale = typeof pluginLocale === 'string' ? pluginLocale : 'en-US';
// Page assets have a disjoint dependency graph from the provider worker.
// The host has already resolved the locale before building this page script.
const column = ['en-GB', 'zh-CN', 'zh-TW', 'zh-HK', 'ja-JP', 'ko-KR', 'de-DE', 'fr-FR', 'es-ES', 'ar-EG', 'he-IL'].indexOf(locale);
export function tr(key, args) {
  const text = column >= 0 && Object.hasOwn(messages, key) ? messages[key][column] : key;
  return args ? text.replace(/\{(value|position|duration)\}/g, (token, key) => args[key] ?? token) : text;
}
export const pageDirection = ['ar', 'he'].includes(locale.split('-')[0]) ? 'rtl' : 'ltr';

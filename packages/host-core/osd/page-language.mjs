// The workspace supplies the UI language within this script's lexical scope.
// The page's own lang, metadata, subtitles and document direction stay intact.
const locale = typeof pluginLocale === 'string' ? pluginLocale : 'en-US';
export function tr(key, args) {
  const text = pluginPlayerMessages[key] ?? key;
  return args ? text.replace(/\{(value|position|duration|chapter)\}/g, (token, key) => args[key] ?? token) : text;
}
export const pageDirection = ['ar', 'he'].includes(locale.split('-')[0]) ? 'rtl' : 'ltr';

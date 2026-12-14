// Only literals from the owning plugin are keys. Interpolate data after choosing
// a message so names, URLs and downloaded text are never interpreted as labels.
const languages = ['en-GB', 'zh-CN', 'zh-TW', 'zh-HK', 'ja-JP', 'ko-KR', 'de-DE', 'fr-FR', 'es-ES', 'ar-EG', 'he-IL'];

/** @param {string} message */
export function workspaceMessage(message) {
  const error = Error(message);
  error.name = 'WorkspaceMessage';
  return error;
}

/** @param {number|string} value @param {{ locale: string, formatLocale?: string, hourCycle?: string }} preferences */
export function localTimestamp(value, preferences) {
  const { locale, formatLocale, hourCycle } = preferences;
  return new Date(value).toLocaleString(formatLocale ?? locale,
    hourCycle === 'h12' || hourCycle === 'h23' ? { hourCycle } : undefined);
}

/** @param {Record<string, readonly string[]>} table @param {string} locale
 * @returns {(key: string, values?: Record<string, string | number>) => string} */
export function localize(table, locale) {
  let index = languages.indexOf(locale);
  if (index < 0 && locale) {
    try {
      const tag = new Intl.Locale(locale);
      if (tag.language === 'zh') {
        index = languages.indexOf(tag.maximize().script === 'Hant'
          ? (['HK', 'MO'].includes(tag.region) ? 'zh-HK' : 'zh-TW') : 'zh-CN');
      } else if (tag.language !== 'en') {
        index = languages.findIndex(item => item.startsWith(tag.language + '-'));
      }
    } catch { /* The English literal remains available on every runtime. */ }
  }
  return (key, values) => {
    const text = index >= 0 && Object.hasOwn(table, key) ? table[key][index] : key;
    if (!values) return text;
    return text.replace(/\{([a-zA-Z]\w*)\}/g, (field, name) =>
      Object.hasOwn(values, name) ? String(values[name]) : field);
  };
}

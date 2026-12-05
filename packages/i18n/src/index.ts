import { createInstance } from 'i18next';
import ICU from 'i18next-icu';
import { english, messageFields, type MessageKey } from './en.ts';
export type { MessageKey } from './en.ts';

type Arguments<K extends MessageKey> = K extends keyof typeof messageFields
  ? [values: Record<(typeof messageFields)[K][number], string | number>]
  : [];

export function localeTag(value: string): string {
  try { return new Intl.Locale(value).toString(); } catch { return 'en-US'; }
}

const rtlScripts = new Set(['Adlm', 'Arab', 'Hebr', 'Nkoo', 'Rohg', 'Samr', 'Syrc', 'Thaa']);
export function textDirection(tag: string): 'rtl' | 'ltr' {
  try {
    const script = new Intl.Locale(tag).maximize().script;
    return script && rtlScripts.has(script) ? 'rtl' : 'ltr';
  } catch { return 'ltr'; }
}

function fallbackLanguages(tag: string) {
  const language = localeTag(tag);
  if (/^zh(?:-|$)/i.test(language)) {
    const traditional = new Intl.Locale(language).maximize().script === 'Hant';
    return [...(traditional ? ['zh-TW', 'zh-CN'] : ['zh-CN', 'zh-TW']), 'en-US'];
  }
  return ['en-US'];
}

export const i18n = createInstance();
void i18n.use(ICU).init({
  resources: { 'en-US': english },
  lng: localeTag(Intl.DateTimeFormat().resolvedOptions().locale),
  fallbackLng: fallbackLanguages,
  ns: Object.keys(english),
  defaultNS: 'common',
  initAsync: false,
  interpolation: { escapeValue: false },
});

export function message<K extends MessageKey>(key: K, ...args: Arguments<K>): string {
  return i18n.t(key, key, args[0] ?? {});
}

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
  const chain: string[] = [];
  const push = (candidate: string | undefined) => {
    if (candidate && candidate !== language && !chain.includes(candidate)) chain.push(candidate);
  };
  try {
    const parsed = new Intl.Locale(language);
    if (parsed.language === 'zh') {
      const traditional = parsed.maximize().script === 'Hant';
      for (const item of traditional ? ['zh-Hant', 'zh-TW', 'zh-HK', 'zh-Hans', 'zh-CN', 'zh'] : ['zh-Hans', 'zh-CN', 'zh-Hant', 'zh-TW', 'zh']) {
        push(item);
      }
    } else {
      if (parsed.script) push(`${parsed.language}-${parsed.script}`);
      if (parsed.region || parsed.script) push(parsed.language);
    }
  } catch {
    // Fall back to en-US below.
  }
  push('en-US');
  return chain;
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

let languageNames: { locale: string; formatter: Intl.DisplayNames } | undefined;

export function mediaLanguageName(value: unknown): string | undefined {
  const tag = typeof value === 'string' ? value.trim() : '';
  if (!tag || tag.toLowerCase() === 'und') return;
  if (typeof Intl.DisplayNames !== 'function') return tag;
  const locale = i18n.resolvedLanguage ?? i18n.language;
  try {
    if (!languageNames || languageNames.locale !== locale) {
      languageNames = { locale, formatter: new Intl.DisplayNames(locale, { type: 'language', fallback: 'none' }) };
    }
    return languageNames.formatter.of(tag) ?? tag;
  } catch { return tag; }
}

export function mediaTrackLabel(track: { title?: string | null; language?: string | null }, number: number,
  language = mediaLanguageName(track.language)): string {
  const title = track.title?.trim() || message('player:numberedTrack', { number });
  return language && title.toLowerCase() !== language.toLowerCase() ? title + ' · ' + language : title;
}

export function formatPlaybackTime(seconds: number) {
  if (!Number.isFinite(seconds)) return '–:––';
  const value = Math.max(0, Math.floor(seconds)), hours = Math.floor(value / 3600);
  return (hours ? hours + ':' : '') + String(Math.floor(value / 60) % 60).padStart(hours ? 2 : 1, '0') + ':' + String(value % 60).padStart(2, '0');
}

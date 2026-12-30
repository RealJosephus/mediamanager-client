import { createInstance } from 'i18next';
import ICU from 'i18next-icu';
import { english, messageFields, type MessageKey } from './en.ts';
import { localeLoaders, type ResourceLocale } from './locales.ts';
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

export function inlineStep(towardRight: boolean, direction: string): -1 | 1 {
  return towardRight !== (direction === 'rtl') ? 1 : -1;
}

const regions = new Map(Object.keys(localeLoaders).map(tag => [tag.split('-')[0]!, tag]));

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
      if (traditional && (parsed.region === 'MO' || parsed.region === 'HK')) push('zh-HK');
      for (const item of traditional ? ['zh-Hant', 'zh-TW', 'zh-HK', 'zh-Hans', 'zh-CN', 'zh'] : ['zh-Hans', 'zh-CN', 'zh-Hant', 'zh-TW', 'zh']) {
        push(item);
      }
    } else {
      if (parsed.script) push(`${parsed.language}-${parsed.script}`);
      if (parsed.region || parsed.script) push(parsed.language);
      if (parsed.language === 'en') {
        if (['GB', 'AU', 'IE', 'NZ'].includes(parsed.region ?? '')) push('en-GB');
      } else {
        push(regions.get(parsed.language));
      }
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
  lng: 'en-US',
  fallbackLng: fallbackLanguages,
  ns: Object.keys(english),
  defaultNS: 'common',
  initAsync: false,
  interpolation: { escapeValue: false },
});

export function message<K extends MessageKey>(key: K, ...args: Arguments<K>): string {
  return i18n.t(key, key, args[0] ?? {});
}

const mediaLanguageAliases: Readonly<Record<string, string>> = {
  chs: 'zh-Hans', cht: 'zh-Hant',
  alb: 'sq', arm: 'hy', baq: 'eu', bur: 'my', chi: 'zh', cze: 'cs',
  dut: 'nl', fre: 'fr', geo: 'ka', ger: 'de', gre: 'el', ice: 'is',
  mac: 'mk', mao: 'mi', may: 'ms', per: 'fa', rum: 'ro', slo: 'sk',
  tib: 'bo', wel: 'cy',
};

const languageNames = new Map<string, Intl.DisplayNames>();

function languageDisplayName(value: unknown, locale: string): string | undefined {
  const tag = typeof value === 'string' ? value.trim() : '';
  if (!tag || tag.toLowerCase() === 'und') return;
  if (typeof Intl.DisplayNames !== 'function') return tag;
  const lookup = mediaLanguageAliases[tag.toLowerCase()] ?? tag;
  try {
    let names = languageNames.get(locale);
    if (!names) {
      names = new Intl.DisplayNames(locale, { type: 'language', fallback: 'none' });
      languageNames.set(locale, names);
    }
    return names.of(lookup) ?? tag;
  } catch { return tag; }
}

export function mediaLanguageName(value: unknown, locale = i18n.resolvedLanguage ?? i18n.language) {
  return languageDisplayName(value, locale);
}

/** Search by native name as well as by the language selected for the interface. */
export function mediaLanguageEndonym(value?: string | null) {
  const locale = value && parseMediaLanguage(value)?.language;
  if (!locale || !/^[a-z]{2,3}$/.test(locale)) return;
  return languageDisplayName(value, locale);
}

// Some servers supply a generic ISO code and put the script or region in the title.
const trackVariants = [
  ['zh-Hans', /^(?:Chinese Simplified|Simplified(?: Chinese)?|(?:简体|簡體)(?:中文)?)$/i],
  ['zh-Hant', /^(?:Chinese Traditional|Traditional(?: Chinese)?|(?:繁体|繁體)(?:中文)?)$/i],
  ['pt-BR', /^Brazilian(?: Portuguese)?$/i],
  ['pt-PT', /^European(?: Portuguese)?$/i],
  ['es-419', /^Latin American(?: Spanish)?$/i],
  ['es-ES', /^European(?: Spanish)?$/i],
  ['nb', /^(?:Norwegian Bokmal|Bokmål, Norwegian)$/i],
  ['el', /^Greek, Modern \(1453-\)$/i],
] as const;

function titleVariant(tag: string | null | undefined, title: string) {
  // External subtitle files can report just a Chinese script code as the
  // title, with no language tag. Keep named editions and conflicting tags.
  const script = mediaLanguageAliases[title.toLowerCase()] ?? title;
  if (/^zh-(?:Hans|Hant)$/i.test(script) && (!tag?.trim() || tag.toLowerCase() === 'und' || languageMatchesPreference(tag, script)))
    return script;
  if (!tag) return;
  // Sidecar titles can repeat their locale, e.g. "es-419.Latin American".
  // Strip it only for a matching variant, never for a named translation.
  return trackVariants.find(([locale, pattern]) => {
    const qualified = title.toLowerCase().startsWith(locale.toLowerCase() + '.');
    if (!pattern.test(qualified ? title.slice(locale.length + 1) : title) || !languageMatchesPreference(tag, locale)) return false;
    const region = parseMediaLanguage(tag)?.region;
    const variantRegion = parseMediaLanguage(locale)?.region;
    return !region || !variantRegion || region === variantRegion;
  })?.[0];
}

/** Match only whole language titles. Extra text can identify a different edition. */
export function mediaLanguageTitle(tag: string | null | undefined, title: string) {
  const variant = titleVariant(tag, title);
  if (variant) return mediaLanguageName(variant);
  const language = mediaLanguageName(tag);
  if (!language || !tag) return;
  if ([language, languageDisplayName(tag, 'en-US'), tag].some(name => name?.toLowerCase() === title.toLowerCase()) ||
    /^[a-z]{2,3}(?:-[a-z\d]{2,4})*$/i.test(title) && mediaLanguageName(title) === language) return language;
}

export function mediaTrackLabel(track: { title?: string | null; language?: string | null }, number: number,
  language = mediaLanguageName(track.language)): string {
  const title = track.title?.trim() || message('player:numberedTrack', { number });
  const localized = mediaLanguageTitle(track.language, title);
  if (localized) return localized;
  return language && title.toLowerCase() !== language.toLowerCase() ? title + ' · ' + language : title;
}

/** The native picker receives trusted UI text only. WebKit supplies the name and actual permissions. */
export function extensionLabels() {
  const keys = Object.keys(english.extensions) as (keyof typeof english.extensions)[];
  return Object.fromEntries(keys.map(key => [english.extensions[key], key === 'prompt'
    ? message('extensions:prompt', { name: '{name}' }) : message(`extensions:${key}`)]));
}

/** The TV generates the address and pairing code after opening the one-file transfer. */
export function ruleTransferLabels() {
  const keys = Object.keys(english.transfer) as (keyof typeof english.transfer)[];
  const lang = resolvedUiLocale();
  return { lang, dir: textDirection(lang), ...Object.fromEntries(keys.map(key => [key, key === 'steps'
    ? message('transfer:steps', { url: '{url}', code: '{code}', minutes: '{minutes}' }) : message(`transfer:${key}`)])) };
}

/** Only text for the current headset session crosses the native process boundary. */
export function headsetControlLabels() {
  const locale = resolvedUiLocale();
  const seconds = (value: string) => message('vr:seconds', { value });
  return {
    locale, rtl: textDirection(locale) === 'rtl',
    play: message('common:play'), pause: message('common:pause'), off: message('common:off'),
    previous: message('home:previous'), next: message('home:next'), back: message('library:guideBack'),
    chapters: message('player:chapters'), audio: message('library:techAudio'), subtitles: message('player:subtitles'),
    externalSubtitles: message('vr:externalSubtitles'), reset: message('player:resetDelay'),
    subtitleDelay: message('player:subtitleDelay'),
    secondarySubtitleTrack: message('player:secondarySubtitleTrack'),
    secondarySubtitleDelay: message('player:secondarySubtitleDelay'),
    swapSubtitles: message('player:swapSubtitles'),
    subtitleLayout: message('player:subtitleLayout'),
    layoutAuto: message('player:layoutAuto'),
    layoutSplit: message('player:layoutSplit'),
    layoutOriginal: message('player:layoutOriginal'),
    layoutBar: message('player:layoutBar'),
    subtitleLock: message('player:subtitleLock'),
    lockNone: message('player:lockNone'),
    lockPrimary: message('player:lockPrimary'),
    lockSecondary: message('player:lockSecondary'),
    primaryMargin: message('player:primaryMargin'),
    secondaryMargin: message('player:secondaryMargin'),
    subtitleCollision: message('player:subtitleCollision'),
    room: message('vr:room'), depth: message('vr:depth'), recenter: message('vr:recenter'),
    exit: message('vr:exitTo2D'), failure: message('vr:controlFailed'),
    earlier: seconds('−30'), backTen: seconds('−10'), nextTen: seconds('+10'), later: seconds('+30'),
  };
}

export { formatPlaybackTime } from '../../host-core/osd/controls.mjs';

export type CjkGlyphVariant = 'zh-CN' | 'zh-TW' | 'zh-HK' | 'ja-JP' | 'ko-KR';
export type HourCyclePreference = 'auto' | 'h23' | 'h12';

export function systemLocale(): string {
  try {
    return localeTag(Intl.DateTimeFormat().resolvedOptions().locale);
  } catch {
    return 'en-US';
  }
}

export function resolvedUiLocale(): string {
  return localeTag(i18n.resolvedLanguage ?? i18n.language ?? systemLocale());
}

export function pluginLabel(item: { name: string; localizedNames?: Readonly<Record<string, string>> }): string {
  const names = item.localizedNames;
  if (names && typeof names === 'object') {
    const locale = resolvedUiLocale();
    for (const tag of [locale, ...fallbackLanguages(locale)]) {
      const label = Object.hasOwn(names, tag) && names[tag];
      if (typeof label === 'string' && label.trim()) return label;
    }
  }
  return item.name;
}

export function resolveUiLocale(preference?: string | null): string {
  if (!preference || preference === 'system') return systemLocale();
  return localeTag(preference);
}

export function resolveFormatLocale(preference?: string | null, uiLocale = resolvedUiLocale()): string {
  if (!preference || preference === 'follow-ui') return localeTag(uiLocale);
  return localeTag(preference);
}

export function resolveMetadataLocale(preference?: string | null, uiLocale = resolvedUiLocale()): string {
  if (!preference || preference === 'follow-ui') return localeTag(uiLocale);
  return localeTag(preference);
}

export function metadataFallbackChain(preference?: string | null, uiLocale = resolvedUiLocale()): string[] {
  const primary = resolveMetadataLocale(preference, uiLocale);
  return [primary, ...fallbackLanguages(primary)];
}

export function resolveCollatorLocale(preference?: string | null, uiLocale = resolvedUiLocale()): string {
  if (!preference || preference === 'follow-ui') return localeTag(uiLocale);
  return localeTag(preference);
}

export function createMediaCollator(collatorPreference?: string | null, uiLocale = resolvedUiLocale()): Intl.Collator {
  const tag = resolveCollatorLocale(collatorPreference, uiLocale);
  try {
    return new Intl.Collator(tag, { numeric: true, sensitivity: 'base' });
  } catch {
    return new Intl.Collator('en-US', { numeric: true, sensitivity: 'base' });
  }
}

const explicitCjkVariants = new Set<CjkGlyphVariant>(['zh-CN', 'zh-TW', 'zh-HK', 'ja-JP', 'ko-KR']);

export function inferCjkFromTag(tag: string): CjkGlyphVariant | undefined {
  try {
    const parsed = new Intl.Locale(localeTag(tag));
    if (parsed.language === 'ja') return 'ja-JP';
    if (parsed.language === 'ko') return 'ko-KR';
    if (parsed.language === 'zh') {
      if (parsed.script === 'Hans') return 'zh-CN';
      const region = (parsed.region ?? '').toUpperCase();
      if (region === 'HK' || region === 'MO') return 'zh-HK';
      const max = parsed.maximize();
      if (max.script === 'Hant' || region === 'TW') return 'zh-TW';
      return 'zh-CN';
    }
  } catch {
    // Ignore invalid tag.
  }
  return undefined;
}

export function resolveCjkGlyphVariant(
  cjkPreference?: string | null,
  collatorPreference?: string | null,
  uiLocale = resolvedUiLocale(),
): CjkGlyphVariant {
  if (cjkPreference && explicitCjkVariants.has(cjkPreference as CjkGlyphVariant)) {
    return cjkPreference as CjkGlyphVariant;
  }
  if (collatorPreference && collatorPreference !== 'follow-ui') {
    const fromCollator = inferCjkFromTag(collatorPreference);
    if (fromCollator) return fromCollator;
  }
  return inferCjkFromTag(uiLocale) ?? 'zh-CN';
}

let changeId = 0;
const imports = new Map<string, Promise<void>>();

async function loadMessages(language: string) {
  for (const tag of [language, ...fallbackLanguages(language)]) {
    if (tag === 'en-US') return;
    if (!Object.hasOwn(localeLoaders, tag)) continue;
    let pending = imports.get(tag);
    if (!pending) {
      pending = localeLoaders[tag as keyof typeof localeLoaders]().then(({ default: resources }) => {
        for (const [ns, data] of Object.entries(resources)) i18n.addResourceBundle(tag, ns, data);
      });
      imports.set(tag, pending);
    }
    try { await pending; return; }
    catch {
      // Move down the regional fallback chain. A later selection can retry this download.
      if (imports.get(tag) === pending) imports.delete(tag);
    }
  }
}

export async function applyLocaleEnvironment(options: {
  uiLocale?: string | null;
  collatorLocale?: string | null;
  cjkGlyphVariant?: string | null;
  rootElement?: { lang: string; dir: string; dataset: Record<string, string | undefined> } | null;
}): Promise<{ uiLocale: string; direction: 'ltr' | 'rtl'; cjk: CjkGlyphVariant }> {
  const generation = ++changeId;
  const requested = resolveUiLocale(options.uiLocale);
  await loadMessages(requested);
  if (generation === changeId && (i18n.language !== requested || i18n.resolvedLanguage !== requested)) {
    await i18n.changeLanguage(requested);
  }
  const explicit = Boolean(options.uiLocale && options.uiLocale !== 'system');
  const uiLocale = explicit ? requested : localeTag(i18n.resolvedLanguage ?? requested);
  const direction = textDirection(uiLocale);
  const cjk = resolveCjkGlyphVariant(options.cjkGlyphVariant, options.collatorLocale, requested);
  const root = options.rootElement ?? (typeof document === 'object' ? document.documentElement : null);
  if (root && generation === changeId) {
    if (root.lang !== uiLocale) root.lang = uiLocale;
    if (root.dir !== direction) root.dir = direction;
    if (root.dataset.cjk !== cjk) root.dataset.cjk = cjk;
  }
  return { uiLocale, direction, cjk };
}

export function formatWallClockTime(
  value: Date | number,
  formatPreference?: string | null,
  hourCycle: HourCyclePreference = 'auto',
  uiLocale = resolvedUiLocale(),
): string {
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) return '';
  const locale = resolveFormatLocale(formatPreference, uiLocale);
  const options: Intl.DateTimeFormatOptions = {
    hour: '2-digit',
    minute: '2-digit',
    ...(hourCycle === 'auto' ? {} : { hourCycle, hour12: hourCycle === 'h12' }),
  };
  try {
    return new Intl.DateTimeFormat(locale, options).format(date);
  } catch {
    return date.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' });
  }
}

export function formatDateShort(
  value: Date | number | string,
  formatPreference?: string | null,
  uiLocale = resolvedUiLocale(),
): string {
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) return typeof value === 'string' ? value : '';
  const locale = resolveFormatLocale(formatPreference, uiLocale);
  try {
    return new Intl.DateTimeFormat(locale, { year: 'numeric', month: 'short', day: 'numeric' }).format(date);
  } catch {
    return date.toISOString().slice(0, 10);
  }
}

export function formatNumber(
  value: number,
  formatPreference?: string | null,
  uiLocale = resolvedUiLocale(),
): string {
  if (!Number.isFinite(value)) return '0';
  const locale = resolveFormatLocale(formatPreference, uiLocale);
  try {
    return new Intl.NumberFormat(locale).format(value);
  } catch {
    return String(value);
  }
}

/** Keep pixel dimensions, counter readings and other technical values ungrouped. */
export function formatMeasurement(value: number, locale = resolvedUiLocale(), digits?: number, style: 'decimal' | 'percent' = 'decimal') {
  if (!Number.isFinite(value)) return '';
  return new Intl.NumberFormat(localeTag(locale), {
    useGrouping: false, style, minimumFractionDigits: digits ?? 0, maximumFractionDigits: digits ?? 12,
  }).format(value);
}

/** Match fixed-page jump limits to the counter and reflowable books to the percent slider. */
export function formatReadingRange(count: number | undefined, locale = resolvedUiLocale()) {
  return count === undefined
    ? formatMeasurement(0, locale, 0, 'percent') + '–' + formatMeasurement(1, locale, 0, 'percent')
    : formatMeasurement(1, locale) + '–' + formatMeasurement(count, locale);
}

/** Reserve the two endpoints for transfers that have actually started or finished. */
export function formatProgressPercent(ratio: number, locale = resolvedUiLocale()) {
  const percent = (value: number) => formatMeasurement(value, locale, 0, 'percent');
  if (ratio > 0 && ratio < 0.01) return '<' + percent(0.01);
  if (ratio > 0.99 && ratio < 1) return '>' + percent(0.99);
  return percent(Math.min(1, Math.max(0, ratio)));
}

function parseMediaLanguage(raw: string): { language: string; script?: string; region?: string } | undefined {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === 'und') return undefined;
  const lower = trimmed.toLowerCase();
  const mapped = mediaLanguageAliases[lower] ?? trimmed;
  try {
    const parsed = new Intl.Locale(mapped);
    const hasExplicitVariant = Boolean(parsed.script || parsed.region);
    const script = hasExplicitVariant ? (parsed.script ?? parsed.maximize().script) : undefined;
    return { language: parsed.language.toLowerCase(), script, region: parsed.region };
  } catch {
    return { language: lower };
  }
}

export function languageMatchesPreference(
  trackLanguage: string | null | undefined,
  preference: string | null | undefined,
  uiLocale = resolvedUiLocale(),
): boolean {
  if (!trackLanguage || !preference || preference === 'original' || preference === 'off') return false;
  const targetTag = preference === 'follow-ui' ? uiLocale : preference;
  const track = parseMediaLanguage(trackLanguage);
  const target = parseMediaLanguage(targetTag);
  if (!track || !target || track.language !== target.language) return false;
  if (track.language === 'zh' && track.script && target.script) {
    return track.script === target.script;
  }
  return true;
}

export interface TrackPreferences {
  uiLocale: string;
  audioLanguage: string;
  subtitleLanguage: string;
  subtitleMode: 'Default' | 'Smart' | 'Always' | 'OnlyForced' | 'None';
  preferAudio?: boolean;
  preferSubtitles?: boolean;
}

/** Reorder long menus only. Playback defaults and decoder indices stay in provider order. */
export function orderMediaTracks<T extends { language?: string | null; title?: string | null }>(
  tracks: readonly T[], kind: 'audio' | 'subtitle', preferences?: TrackPreferences,
): readonly T[] {
  const language = kind === 'audio' ? preferences?.audioLanguage : preferences?.subtitleLanguage ?? 'follow-ui';
  if (tracks.length < 6 || !language || language === 'original' || language === 'off') return tracks;
  const target = parseMediaLanguage(language === 'follow-ui'
    ? preferences ? resolveUiLocale(preferences.uiLocale) : resolvedUiLocale() : language);
  if (!target) return tracks;
  const matches: T[] = [], variants: T[] = [], other: T[] = [];
  for (const track of tracks) {
    const tag = (track.title && titleVariant(track.language, track.title.trim())) || track.language;
    const actual = tag && parseMediaLanguage(tag);
    if (!actual || actual.language !== target.language) other.push(track);
    else if (target.script && actual.script && actual.script !== target.script ||
             target.region && actual.region && actual.region !== target.region) variants.push(track);
    else matches.push(track);
  }
  return matches.length || variants.length ? [...matches, ...variants, ...other] : tracks;
}

const serverLanguages: Readonly<Record<string, string>> = {
  en: 'eng', zh: 'zho', ja: 'jpn', ko: 'kor', de: 'deu', fr: 'fra', es: 'spa', ar: 'ara', he: 'heb',
};

/** Sent only by the explicit per-account sync action. Clear obsolete choices as well. */
export function accountTrackSettings(preference: TrackPreferences) {
  function resolve(value: string) {
    if (value === 'original' || value === 'off') return '';
    if (value !== 'follow-ui') return value;
    const tag = new Intl.Locale(resolveUiLocale(preference.uiLocale));
    if (tag.language === 'zh' && tag.maximize().script === 'Hant') return 'zh-Hant';
    return serverLanguages[tag.language] ?? tag.language;
  }
  return {
    audioLanguage: resolve(preference.audioLanguage),
    playDefaultAudio: preference.audioLanguage === 'original',
    subtitleLanguage: resolve(preference.subtitleLanguage),
    subtitleMode: preference.subtitleLanguage === 'off' ? 'None' as const : preference.subtitleMode,
  };
}

export interface SelectableTrack {
  kind: 'audio' | 'subtitle';
  index: number;
  language?: string | null;
  forced?: boolean;
  default?: boolean;
}

/** An unset preference leaves the provider or decoder's remembered selection intact. */
export function preferredTracks(tracks: readonly SelectableTrack[] | undefined, preference?: TrackPreferences, audioOverride?: number) {
  const selection: { audio?: number; subtitle?: number } = {};
  if (!tracks?.length || !preference) return selection;
  const ui = resolveUiLocale(preference.uiLocale);
  const matching = (track: SelectableTrack, language: string) => languageMatchesPreference(track.language, language, ui);
  const audio = tracks.filter(track => track.kind === 'audio');
  const current = audio.find(track => track.default) ?? audio[0];
  if (preference.preferAudio && preference.audioLanguage !== 'original') {
    const match = audio.filter(track => matching(track, preference.audioLanguage));
    const desired = match.find(track => track.default) ?? match[0];
    if (desired) selection.audio = desired.index;
  }
  const subtitles = tracks.filter(track => track.kind === 'subtitle');
  if (!preference.preferSubtitles || !subtitles.length) return selection;
  const mode = preference.subtitleMode, language = preference.subtitleLanguage;
  if (mode === 'None' || language === 'off') return { ...selection, subtitle: -1 };
  const selected = audio.find(track => track.index === (audioOverride ?? selection.audio)) ?? current;
  const candidates = subtitles.filter(track => matching(track, language));
  const forced = candidates.find(track => track.forced && track.default) ?? candidates.find(track => track.forced)
    ?? subtitles.find(track => track.forced && (!track.language || track.language === 'und'));
  const full = candidates.find(track => !track.forced && track.default) ?? candidates.find(track => !track.forced);
  if (mode === 'OnlyForced' || (mode === 'Smart' && selected && matching(selected, language))) {
    selection.subtitle = forced?.index ?? -1;
  } else {
    const desired = full ?? forced ?? (mode === 'Always' ? subtitles.find(track => track.default) ?? subtitles[0] : undefined);
    if (desired) selection.subtitle = desired.index;
    else if (mode === 'Smart') selection.subtitle = -1;
  }
  return selection;
}

type MappedContract = 'task' | 'vfsState' | 'deliveryMode' | 'backupError';
export type ServerContractCategory = MappedContract | 'setting' | 'choice' | 'taskState' | 'taskCategory' | 'taskDescription';

// Only English constants from the server contract are keys. User names, mount
// paths and text entered in a plugin's own settings remain opaque data.
const taskTerms = new Map<string, string>();
for (const [key, value] of Object.entries(english.contracts)) {
  if (!key.startsWith('Task') && !key.startsWith('CleanupUserDataTask')) continue;
  const kind = key.endsWith('Category') ? 'taskCategory' : key.endsWith('Description') ? 'taskDescription' : 'task';
  taskTerms.set(kind + '/' + value, key);
}

function contractText(key: string, fallback: string) {
  if (!Object.hasOwn(english.contracts, key) || Object.hasOwn(messageFields, 'contracts:' + key)) return fallback;
  return message(('contracts:' + key) as Exclude<Extract<MessageKey, `contracts:${string}`>, keyof typeof messageFields>);
}

const serverContractMap: Readonly<Record<MappedContract, Readonly<Record<string, MessageKey>>>> = {
  task: {
    'Scan Media Library': 'admin:contract_ScanMediaLibrary',
    'Refresh Guide': 'admin:contract_RefreshGuide',
    'Clean Transcode Directory': 'admin:contract_CleanTranscodeDirectory',
    'Extract Chapter Images': 'admin:contract_ExtractChapterImages',
  },
  vfsState: {
    healthy: 'admin:contract_vfsHealthy',
    degraded: 'admin:contract_vfsDegraded',
    offline: 'admin:contract_vfsOffline',
    'read-only': 'admin:contract_vfsReadOnly',
  },
  deliveryMode: {
    'client-proxy': 'diagnostics:clientProxy',
    server: 'admin:contract_deliveryServer',
    'proxy-via-server': 'admin:contract_deliveryProxyViaServer',
    'redirect-proxy': 'admin:contract_deliveryRedirectProxy',
    'redirect-302': 'admin:contract_deliveryRedirect302',
  },
  backupError: {
    invalid_version: 'admin:backup_invalid_version',
    newer_server_required: 'admin:backup_newer_server_required',
    unsupported_engine: 'admin:backup_unsupported_engine',
    incompatible_instance: 'admin:backup_incompatible_instance',
    invalid_inventory: 'admin:backup_invalid_inventory',
    missing_volume_identity: 'admin:backup_missing_volume_identity',
    duplicate_configuration: 'admin:backup_duplicate_configuration',
    invalid_attributes: 'admin:backup_invalid_attributes',
    invalid_modification_time: 'admin:backup_invalid_modification_time',
    path_collision: 'admin:backup_path_collision',
    backup_directory_overlap: 'admin:backup_backup_directory_overlap',
    missing_database_catalog: 'admin:backup_missing_database_catalog',
    missing_storage_definition: 'admin:backup_missing_storage_definition',
    invalid_archive: 'admin:backup_invalid_archive',
    unsupported_database: 'admin:backup_unsupported_database',
    unavailable_volume: 'admin:backup_unavailable_volume',
    volume_mismatch: 'admin:backup_volume_mismatch',
    unsupported_timestamp: 'admin:backup_unsupported_timestamp',
    rollback_unsupported: 'admin:backup_rollback_unsupported',
    directory_unavailable: 'admin:backup_directory_unavailable',
    host_file_unavailable: 'admin:backup_host_file_unavailable',
    invalid_backup: 'admin:backup_invalid_backup',
    conflict: 'admin:backup_conflict',
    library_scan: 'admin:backup_library_scan',
    created: 'admin:backup_created',
    unverified: 'admin:backup_unverified',
    restore_accepted: 'admin:backup_restore_accepted',
    restored: 'admin:backup_restored',
    restore_unconfirmed: 'admin:backup_restore_unconfirmed',
    unwritable_volume: 'admin:contract_backupUnwritable',
    insufficient_space: 'admin:contract_backupSpace',
    backup_in_progress: 'admin:contract_backupBusy',
    invalid_destination: 'admin:contract_backupDestination',
  },
};

export function translateServerContractTerm(category: ServerContractCategory, rawValue: string, fallback = rawValue): string {
  if (category === 'setting' || category === 'choice') return contractText(category + '_' + rawValue, fallback);
  if (category === 'taskState') return contractText('state_' + rawValue, fallback);
  if (category === 'taskDescription' || category === 'taskCategory' || category === 'task') {
    if (category === 'taskDescription') {
      const age = /^Deletes log files that are more than (\d+) days old\.$/.exec(rawValue);
      if (age) return message('contracts:TaskCleanLogsDescription', { days: age[1]! });
    }
    const term = taskTerms.get(category + '/' + rawValue);
    if (term && (category !== 'task' || !Object.hasOwn(serverContractMap.task, rawValue))) return contractText(term, fallback);
    if (category !== 'task') return fallback;
  }
  const table = serverContractMap[category];
  const key = Object.hasOwn(table, rawValue) ? table[rawValue] : undefined;
  return key ? message(key as Exclude<MessageKey, keyof typeof messageFields>) : fallback;
}

/** Resolve only explicit server vocabulary references from a declarative schema.
 * Parameters are always interpolation values, never keys or message templates. */
export function serverSchemaText(key: string, fallback: string, args?: Readonly<Record<string, string | number>>): string {
  if (!key.startsWith('server:')) return fallback;
  const term = key.slice(7);
  if (term === 'task') return translateServerContractTerm('task', fallback);
  if (term === 'taskStatus') {
    return fallback.split('\n').map(line => translateServerContractTerm('taskState', line,
      translateServerContractTerm('taskCategory', line, translateServerContractTerm('taskDescription', line)))).join('\n');
  }
  const [action, task, category] = term.split('.');
  if (action === 'taskStatus' && task) {
    if (typeof args?.category !== 'string' || typeof args.state !== 'string'
        || typeof args.description !== 'string' || typeof args.result !== 'string') return fallback;
    const description = task === 'TaskCleanLogs' ? translateServerContractTerm('taskDescription', args.description)
      : contractText(task + 'Description', args.description);
    return [contractText(category ?? '', args.category), translateServerContractTerm('taskState', args.state),
      typeof args.progress === 'string' ? args.progress : '',
      description, translateServerContractTerm('taskState', args.result)].filter(Boolean).join('\n');
  }
  if (action === 'runTask' || action === 'stopTask') {
    if (typeof args?.name !== 'string') return fallback;
    const name = task ? contractText(task, args.name) : translateServerContractTerm('task', args.name);
    return message(`contracts:${action}`, { name });
  }
  if (term === 'rules') return typeof args?.path === 'string' ? message('contracts:rules', { path: args.path }) : fallback;
  if (term === 'mount' && typeof args?.id === 'string' && typeof args.path === 'string'
    && (args.policy === 'required' || args.policy === 'optional')) {
    return [args.id, args.path, message(`contracts:${args.policy}`)].join(' · ');
  }
  if (term === 'storageStatus') {
    const notice = message('contracts:availability');
    return typeof args?.count === 'number' && args.count > 0
      ? message('contracts:unavailable', { count: args.count }) + '\n' + notice : notice;
  }
  if (term.startsWith('delivery/')) return translateServerContractTerm('deliveryMode', term.slice(9), fallback);
  if (term.startsWith('json/') || term.startsWith('readOnly/')) {
    const field = term.slice(term.indexOf('/') + 1);
    const name = translateServerContractTerm('setting', field, '');
    if (!name) return fallback;
    return term.startsWith('json/') ? name + ' (JSON)' : message('contracts:readOnly', { name });
  }
  return contractText(term, fallback);
}

type DiagnosticTerm = Exclude<keyof typeof english.diagnostics, 'channels' | 'mediaHttp'>;
const diagnosticTerms = {
  decoder: { no: 'software', software: 'software', hardware: 'hardware', unavailable: 'noHardware' },
  color: { tv: 'limited', limited: 'limited', pc: 'full', full: 'full', unknown: 'unknown', linear: 'linear',
    SDR: 'standard', HDR: 'high', sdr: 'standard', hdr: 'high' },
  fallback: {
    'External proxy authorization unavailable': 'missingProxy',
    'External proxy unavailable during a range read': 'proxyRead',
    'Preferred stream route unavailable during a range read': 'routeRead',
    'Preferred stream route unavailable at startup': 'routeOpen',
    'Matroska windows unavailable': 'missingWindows',
    'Matroska decoder fallback': 'decoderFallback',
    'decoder error': 'decoderError',
    'unsupported codec': 'support',
  },
} as const satisfies Record<string, Record<string, DiagnosticTerm>>;

export function diagnosticValue(kind: keyof typeof diagnosticTerms | 'delivery', raw: string | null | undefined) {
  if (!raw) return;
  if (kind === 'delivery') {
    const text = translateServerContractTerm('deliveryMode', raw);
    return text === raw ? raw : text + ' · ' + raw;
  }
  const table: Readonly<Record<string, DiagnosticTerm>> = diagnosticTerms[kind];
  if (!Object.hasOwn(table, raw)) return raw;
  return message(`diagnostics:${table[raw]!}`);
}

export function videoOutputNotice(code: string): string {
  switch (code) {
    case 'dolby-mapping': return message('diagnostics:dolbyMapping');
    case 'tone-mapping': return message('diagnostics:toneMapping');
    case 'frame-timeout': return message('diagnostics:frameTimeout');
    case 'color-mismatch': return message('diagnostics:colorMismatch');
    case 'check-failed': return message('diagnostics:colorCheckFailed');
    default: return message('player:directOutputFallback');
  }
}

export function headsetNotice(code?: string): string {
  switch (code) {
    case 'layout-read': return message('diagnostics:headsetLayout');
    case 'restore-failed': return message('diagnostics:headsetRestore');
    default: return message('diagnostics:immersiveFailed');
  }
}

export function adminActionMessage(result: { message: string; messageCode?: string }): string {
  const code = result.messageCode;
  if (code === 'operation.cancelled') return translateServerContractTerm('taskState', 'Cancelled', result.message);
  if (code === 'operation.disclosureExpired') return message('admin:disclosureExpired');
  if (code === 'task.start') return message('admin:taskStart');
  if (code === 'task.stop') return message('admin:taskStop');
  if (typeof code === 'string' && code.startsWith('backup.')) {
    return translateServerContractTerm('backupError', code.slice(7), message('admin:backup_invalid_backup'));
  }
  return result.message || message('admin:saved');
}

function localeOptionLabel(tag: string, englishLabel: string, suffix = ''): string {
  if (typeof Intl.DisplayNames === 'function') {
    try {
      const native = new Intl.DisplayNames(tag, { type: 'language', fallback: 'none' }).of(tag);
      if (native && native.toLowerCase() !== englishLabel.toLowerCase()) {
        return `${englishLabel} · ${native} (${tag}${suffix})`;
      }
    } catch {
      // Fall back to English label below.
    }
  }
  return `${englishLabel} (${tag}${suffix})`;
}

export const supportedLocaleCatalog = [
  { value: 'en-US', label: 'English - United States (en-US)' },
  { value: 'en-GB', label: 'English - United Kingdom (en-GB)' },
  { value: 'zh-CN', label: localeOptionLabel('zh-CN', 'Simplified Chinese') },
  { value: 'zh-TW', label: localeOptionLabel('zh-TW', 'Traditional Chinese - Taiwan') },
  { value: 'zh-HK', label: localeOptionLabel('zh-HK', 'Traditional Chinese - Hong Kong') },
  { value: 'ja-JP', label: localeOptionLabel('ja-JP', 'Japanese') },
  { value: 'ko-KR', label: localeOptionLabel('ko-KR', 'Korean') },
  { value: 'de-DE', label: localeOptionLabel('de-DE', 'German') },
  { value: 'fr-FR', label: localeOptionLabel('fr-FR', 'French') },
  { value: 'es-ES', label: localeOptionLabel('es-ES', 'Spanish') },
  { value: 'ar-EG', label: localeOptionLabel('ar-EG', 'Arabic', ' · RTL') },
  { value: 'he-IL', label: localeOptionLabel('he-IL', 'Hebrew', ' · RTL') },
] as const satisfies readonly { value: ResourceLocale; label: string }[];

export const supportedTrackLanguageCatalog = [
  { value: 'eng', label: 'English (eng)' },
  { value: 'zho', label: localeOptionLabel('zh-CN', 'Chinese - Simplified / General').replace('(zh-CN)', '(zho)') },
  { value: 'zh-Hant', label: localeOptionLabel('zh-Hant', 'Chinese - Traditional') },
  { value: 'jpn', label: localeOptionLabel('ja', 'Japanese').replace('(ja)', '(jpn)') },
  { value: 'kor', label: localeOptionLabel('ko', 'Korean').replace('(ko)', '(kor)') },
  { value: 'deu', label: localeOptionLabel('de', 'German').replace('(de)', '(deu)') },
  { value: 'fra', label: localeOptionLabel('fr', 'French').replace('(fr)', '(fra)') },
  { value: 'spa', label: localeOptionLabel('es', 'Spanish').replace('(es)', '(spa)') },
  { value: 'ara', label: localeOptionLabel('ar', 'Arabic').replace('(ar)', '(ara)') },
  { value: 'heb', label: localeOptionLabel('he', 'Hebrew').replace('(he)', '(heb)') },
] as const;

export const supportedCollatorCatalog = [
  { value: 'en-US', label: 'Latin A-Z (en-US)' },
  { value: 'zh-u-co-pinyin', label: 'Chinese Pinyin (zh-u-co-pinyin)' },
  { value: 'zh-Hant-u-co-stroke', label: 'Traditional Chinese Stroke (zh-Hant-u-co-stroke)' },
  { value: 'ja-JP', label: 'Japanese Gojuon (ja-JP)' },
  { value: 'ko-KR', label: 'Korean Hangul (ko-KR)' },
] as const;

// @ts-check
import { languageOrder } from './media-browser-locales.mjs';
import { included, tabName, validId } from './presentation-cards.mjs';
import { fixedBlocks, homeChoices, storedType } from './home-layout.mjs';

/** @typedef {import('../plugin-sdk/src/index.ts').SourceDisplaySettings} Settings */
/** @typedef {import('../plugin-sdk/src/index.ts').SourcePresentationPatch} Patch */
/** @typedef {import('../plugin-sdk/src/index.ts').SourceLibraryView} View */
/** @typedef {Record<string, any>} Row */

/** @param {unknown} value @param {boolean} fallback */
const flag = (value, fallback) => value === true || value === 'true' ? true : value === false || value === 'false' ? false : fallback;
/** @param {unknown} value @param {number} fallback */
const seconds = (value, fallback) => {
  const ms = typeof value === 'number' || typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : 0;
  return Number.isSafeInteger(ms) && ms > 0 ? ms / 1000 : fallback;
};
export const orders = { default: 'DefaultChannelOrder', number: 'ChannelNumber,SortName', recent: 'DatePlayed,ChannelNumber,SortName',
  name: 'SortName', favorites: 'IsFavorite,DefaultChannelOrder', 'favorite-number': 'IsFavorite,ChannelNumber,SortName',
  'favorite-name': 'IsFavorite,SortName' };
const seriesModes = { episodes: 'episodes', 'single-season': 'episodessingleseason', seasons: 'seasons' };
const commonModes = /** @type {const} */ (['Default', 'Always', 'OnlyForced', 'None', 'Smart']);
export const orderedSubtitleModes = /** @type {const} */ ([...commonModes, 'HearingImpaired']);
/** @param {boolean} variant @returns {readonly string[]} */
const subtitleModes = variant => variant ? orderedSubtitleModes : commonModes;
const rewind = [0, 5, 10, 15, 20];

/** @typedef {import('../plugin-sdk/src/index.ts').ScopedStorage} Storage */
/** @typedef {Pick<Settings, 'maxDaysForNextUp' | 'enableRewatching'>} NextUp */
const nextUpKey = 'next-up';
/** @param {unknown} days */
function validDays(days) {
  return typeof days === 'number' && Number.isInteger(days) && days >= 0 && days <= 1000;
}

/** @param {Storage} storage @returns {Promise<Required<NextUp>>} */
export async function readNextUp(storage) {
  const raw = await storage.get(nextUpKey);
  let saved;
  try { saved = raw && JSON.parse(raw); } catch { /* An explicit edit can repair a malformed preference. */ }
  return { maxDaysForNextUp: validDays(saved?.maxDaysForNextUp) ? saved.maxDaysForNextUp : 365,
    enableRewatching: saved?.enableRewatching === true };
}

/** @param {Settings} before @param {Partial<Settings>} delta */
export function nextUpChanges(before, delta) {
  /** @type {NextUp} */
  const patch = {};
  if (Object.hasOwn(delta, 'maxDaysForNextUp')) {
    if (before.maxDaysForNextUp === undefined) throw Error('unsupported');
    if (!validDays(delta.maxDaysForNextUp)) throw Error('request');
    if (before.maxDaysForNextUp !== delta.maxDaysForNextUp) patch.maxDaysForNextUp = delta.maxDaysForNextUp;
    delete delta.maxDaysForNextUp;
  }
  if (Object.hasOwn(delta, 'enableRewatching')) {
    if (before.enableRewatching === undefined) throw Error('unsupported');
    if (typeof delta.enableRewatching !== 'boolean') throw Error('request');
    if (before.enableRewatching !== delta.enableRewatching) patch.enableRewatching = delta.enableRewatching;
    delete delta.enableRewatching;
  }
  return patch;
}

/** @param {NextUp} before @param {NextUp} delta @param {Storage} storage @param {() => void} check */
export async function saveNextUp(before, delta, storage, check) {
  const current = await readNextUp(storage);
  check();
  for (const key of /** @type {(keyof NextUp)[]} */ (Object.keys(delta))) {
    if (before[key] !== current[key]) throw Error('configuration-changed');
  }
  await storage.set(nextUpKey, JSON.stringify({ ...current, ...delta }));
}

/** @param {Row} config @param {Row} prefs @param {boolean} variant @param {string} [locale] @returns {Settings} */
export function readSettings(config, prefs, variant, locale = 'en-US') {
  /** @type {Settings} */
  const result = {
    skipBackSeconds: seconds(prefs.skipBackLength, 10), skipForwardSeconds: seconds(prefs.skipForwardLength, variant ? 10 : 30),
    autoplayNext: flag(config.EnableNextEpisodeAutoPlay, true), hidePlayedInLatest: flag(config.HidePlayedInLatest, true),
    audioLanguage: typeof config.AudioLanguagePreference === 'string' ? config.AudioLanguagePreference : '',
    subtitleLanguage: typeof config.SubtitleLanguagePreference === 'string' ? config.SubtitleLanguagePreference : '',
    subtitleMode: subtitleModes(variant).includes(config.SubtitleMode) ? config.SubtitleMode : 'Default',
    playDefaultAudio: flag(config.PlayDefaultAudioTrack, true), rememberAudio: flag(config.RememberAudioSelections, true),
    rememberSubtitles: flag(config.RememberSubtitleSelections, true),
  };
  if (typeof config.DisplayMissingEpisodes === 'boolean') result.showMissingEpisodes = config.DisplayMissingEpisodes;
  if (variant && typeof config.DisplaySpecialsWithinSeasons === 'boolean') result.showSpecialsWithinSeasons = config.DisplaySpecialsWithinSeasons;
  if (variant) {
    const [audio = '', ...alternates] = languageOrder(config.AudioLanguagePreference);
    const [subtitle = '', ...translations] = languageOrder(config.SubtitleLanguagePreference);
    result.audioLanguage = audio;
    result.audioLanguageFallbacks = alternates;
    result.subtitleLanguage = subtitle;
    result.subtitleLanguageFallbacks = translations;
    result.seriesDisplay = prefs.seriesDisplay === 'seasons' ? 'seasons' : prefs.seriesDisplay === 'episodessingleseason' ? 'single-season' : 'episodes';
    result.logoAsTitle = flag(prefs.enableLogoAsTitle, locale.toLowerCase().startsWith('en'));
    result.hideSpoilers = flag(prefs.hideEpisodeSpoilerInfo, false);
    result.showSubtitlesOnSkipBack = flag(config.ShowSubtitlesOnSkipBack, false);
    result.resumeRewindSeconds = rewind.includes(config.ResumeRewindSeconds) ? config.ResumeRewindSeconds : 0;
    result.enableFocusPreviews = flag(prefs.enableHomescreenFocusPreviews, false);
    result.showGuideChannelNumber = flag(prefs.showChannelNumberInGuide, true);
    result.guideChannelStyle = ['name', 'both'].includes(prefs.guideChannelStyle) ? prefs.guideChannelStyle : 'image';
    result.guideOrder = /** @type {Settings['guideOrder']} */ (Object.entries(orders).find(([, v]) => v === prefs['livetv-channelorder'])?.[0] ?? 'default');
  } else result.useEpisodeImages = flag(prefs.useEpisodeImagesInNextUpAndResume, false);
  return result;
}

const accountKeys = { autoplayNext: 'EnableNextEpisodeAutoPlay', hidePlayedInLatest: 'HidePlayedInLatest',
  showMissingEpisodes: 'DisplayMissingEpisodes', showSpecialsWithinSeasons: 'DisplaySpecialsWithinSeasons',
  audioLanguage: 'AudioLanguagePreference', subtitleLanguage: 'SubtitleLanguagePreference', subtitleMode: 'SubtitleMode',
  playDefaultAudio: 'PlayDefaultAudioTrack', rememberAudio: 'RememberAudioSelections', rememberSubtitles: 'RememberSubtitleSelections',
  showSubtitlesOnSkipBack: 'ShowSubtitlesOnSkipBack', resumeRewindSeconds: 'ResumeRewindSeconds' };
const displayKeys = { logoAsTitle: 'enableLogoAsTitle', useEpisodeImages: 'useEpisodeImagesInNextUpAndResume', hideSpoilers: 'hideEpisodeSpoilerInfo',
  enableFocusPreviews: 'enableHomescreenFocusPreviews', skipBackSeconds: 'skipBackLength', skipForwardSeconds: 'skipForwardLength',
  seriesDisplay: 'seriesDisplay', guideChannelStyle: 'guideChannelStyle', guideOrder: 'livetv-channelorder', showGuideChannelNumber: 'showChannelNumberInGuide' };
const lists = { orderedViews: 'OrderedViews', hiddenViews: 'MyMediaExcludes', excludedViews: 'LatestItemsExcludes' };

/** @param {Row} item @param {boolean} variant */
function writeId(item, variant) {
  return variant && validId(item.Guid) ? item.Guid : item.Id;
}

/** @param {Settings} settings @param {Partial<Settings>} edits @param {Row} account */
function orderedLanguages(settings, edits, account) {
  for (const [name, fallback, field] of /** @type {const} */ ([
    ['audioLanguage', 'audioLanguageFallbacks', 'AudioLanguagePreference'],
    ['subtitleLanguage', 'subtitleLanguageFallbacks', 'SubtitleLanguagePreference'],
  ])) {
    if (!Object.hasOwn(edits, name) && !Object.hasOwn(edits, fallback)) continue;
    const first = Object.hasOwn(edits, name) ? edits[name] : settings[name];
    const others = Object.hasOwn(edits, fallback) ? edits[fallback] : first ? settings[fallback] : [];
    if (typeof first !== 'string' || !Array.isArray(others) || !first && others.length) throw Error('request');
    const order = first ? [first, ...others] : [];
    if (order.some(code => typeof code !== 'string' || !code || code.trim() !== code || code.includes(',')) ||
        new Set(order).size !== order.length) throw Error('request');
    if (first !== settings[name] || JSON.stringify(others) !== JSON.stringify(settings[fallback])) account[field] = order.join(',');
  }
}

/** @param {{variant: boolean; config: Row; settings: Settings; patch: Patch; sources: Row[]; views: View[]}} input */
export function changes({ variant, config, settings, patch, sources, views }) {
  /** @type {Row} */
  const account = {};
  /** @type {Row} */
  const display = {};
  if (variant) orderedLanguages(settings, patch.settings ?? {}, account);
  for (const [name, value] of Object.entries(patch.settings ?? {})) {
    if (variant && ['audioLanguage', 'subtitleLanguage', 'audioLanguageFallbacks', 'subtitleLanguageFallbacks'].includes(name)) continue;
    const current = settings[/** @type {keyof Settings} */ (name)];
    if (!Object.hasOwn(settings, name) || current === undefined || typeof current !== typeof value) throw new Error('unsupported');
    if (value === current) continue;
    if (Object.hasOwn(accountKeys, name)) {
      if (name === 'subtitleMode' && !subtitleModes(variant).includes(String(value)) ||
          name === 'resumeRewindSeconds' && !rewind.includes(Number(value))) throw new Error('request');
      account[accountKeys[/** @type {keyof typeof accountKeys} */ (name)]] = value;
    } else {
      const field = displayKeys[/** @type {keyof typeof displayKeys} */ (name)];
      if (!field) throw new Error('unsupported');
      if (name === 'skipBackSeconds' || name === 'skipForwardSeconds') {
        const ms = Number(value) * 1000;
        if (!Number.isSafeInteger(ms) || ms < 1 || ms > 2147483647) throw new Error('request');
        display[field] = String(ms);
      } else if (name === 'guideOrder' || name === 'seriesDisplay') {
        const choices = name === 'guideOrder' ? orders : seriesModes;
        if (!Object.hasOwn(choices, String(value))) throw new Error('request');
        display[field] = /** @type {Row} */ (choices)[String(value)];
      } else {
        if (name === 'guideChannelStyle' && !['image', 'both', 'name'].includes(String(value))) throw new Error('request');
        display[field] = String(value);
      }
    }
  }

  for (const [name, field] of Object.entries(lists)) {
    const ids = patch[/** @type {keyof typeof lists} */ (name)];
    if (!ids) continue;
    const available = sources.filter(item => views.some(view => view.id === item.Id && (name !== 'hiddenViews' || view.canHide)));
    if (!Array.isArray(ids) || new Set(ids).size !== ids.length) throw new Error('request');
    const chosen = ids.map(id => {
      const item = available.find(item => item.Id === id);
      if (!item) throw new Error('forbidden');
      return writeId(item, variant);
    });
    const retained = Array.isArray(config[field]) ? config[field].filter((/** @type {unknown} */ id) =>
      !available.some(item => included(item, [id]))) : [];
    account[field] = [...chosen, ...retained];
  }
  for (const [id, tab] of Object.entries(patch.landing ?? {})) {
    const item = sources.find(item => item.Id === id), view = views.find(view => view.id === id);
    if (!item || !view || !view.tabs.includes(tab)) throw new Error('forbidden');
    if (!variant && view.kind === 'music-videos') throw new Error('unsupported');
    display['landing-' + (view.kind === 'live-tv' ? 'livetv' : writeId(item, variant))] = tabName(tab, variant, view.kind);
  }
  return { account, display };
}

/** @param {Row} prefs @param {boolean} variant @param {readonly import('../plugin-sdk/src/index.ts').SourceHomeBlock['value'][]} [values] */
export function completeSlots(prefs, variant, values) {
  const { rows, unsafe } = fixedBlocks(prefs, variant);
  if (unsafe || (values && values.length !== rows.length)) throw new Error('configuration-changed');
  const choices = homeChoices(variant);
  return Object.fromEntries(rows.map((row, i) => {
    const next = values?.[i];
    let stored = row.stored;
    if (values) {
      if (next === undefined) throw new Error('request');
      if (next === 'default' || next === row.defaultValue) stored = '';
      else if (next !== row.value) {
        if (next === 'unknown' || !choices.includes(next)) throw new Error('request');
        stored = storedType(next);
      }
    }
    return ['homesection' + i, stored];
  }));
}

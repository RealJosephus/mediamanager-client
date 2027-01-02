// @ts-check
import { metadataFilters } from './metadata-filters.mjs';
import { checkedId, included, key, libraryView, mediaCard, record, validId } from './presentation-cards.mjs';
import { fetchSection, fixedBlocks, homeChoices, homePlan } from './home-layout.mjs';
import { actionChanges, readActions, saveActions } from './segment-preferences.mjs';
import { accountSettings, changes, completeSlots, nextUpChanges, readNextUp, readSettings, saveNextUp } from './presentation-settings.mjs';
import { languageOrder, orderedSubtitleModes, trackLanguages } from './media-browser-locales.mjs';
import { searchable, searchItems } from './search-query.mjs';
import { collectionCandidate, managesCollections, playlistMethods } from './playlists.mjs';
import { fetchLibrary, fetchLibraryFilters } from './library-query.mjs';
import { itemEditor } from './metadata-page.mjs';

/** @typedef {import('../plugin-sdk/src/index.ts').SourcePresentationContract} Contract */
/** @typedef {import('../plugin-sdk/src/index.ts').SourcePresentationRequest} Options */
/** @typedef {import('../plugin-sdk/src/index.ts').SourcePresentation} Presentation */
/** @typedef {import('../plugin-sdk/src/index.ts').SourceMediaCard} Card */
/** @typedef {import('../plugin-sdk/src/index.ts').SourceLibraryView} View */
/** @typedef {import('../plugin-sdk/src/index.ts').SourceHomeBlock} Block */
/** @typedef {Record<string, any>} Row */
/** @typedef {{ choices: readonly import('../plugin-sdk/src/index.ts').SourceHomeChoice[];
 * criteria: import('../plugin-sdk/src/index.ts').SourceHomeCriteriaOptions;
 * lookups: readonly import('../plugin-sdk/src/index.ts').SourceHomeLookup[];
 * libraryParents: readonly import('../plugin-sdk/src/index.ts').SourceHomeChoice[];
 * candidates(input: import('../plugin-sdk/src/index.ts').SourceHomeCandidateRequest, userId: string,
 *   get: (path: string) => Promise<any>): Promise<import('../plugin-sdk/src/index.ts').SourceHomeCandidatePage>;
 * block(row: Row, sources: Row[]): Block;
 * write(block: Block, prior: Row | undefined, sources: Row[], views: View[], offered: Map<string, Set<string>>): Row }} SectionEditor */

/** @param {unknown} version @param {string} minimum */
export function atLeast(version, minimum) {
  if (typeof version !== 'string' || !/^\d+\.\d+/.test(version)) throw new Error('response');
  const actual = version.split(/[+-]/)[0]?.split('.').map(Number) ?? [];
  for (const [index, minor] of minimum.split('.').map(Number).entries()) {
    const value = actual[index] ?? 0;
    if (!Number.isSafeInteger(value)) throw new Error('response');
    if (value !== minor) return value > minor;
  }
  return true;
}

/** @param {unknown} input @returns {Row[]} */
function list(input) {
  if (!Array.isArray(input)) throw new Error('response');
  return input.map(record);
}

/**
 * All provider DTOs, including policy, PIN and unknown preference fields, stay inside this instance.
 * @param {{request(path: string, options?: RequestInit): Promise<Response>; root: URL | string;
 *   deviceStorage?: import('../plugin-sdk/src/index.ts').ScopedStorage; selfPolicy?: boolean; loginPolicy?: Row;
 *   collectionWrites?: import('./playlists.mjs').CollectionWrites;
 *   reviewConfiguration?: import('./media-browser-admin.mjs').ReviewConfiguration;
 *   sectionEditor?: SectionEditor;
 *   playlistRules?: import('./playlists.mjs').PlaylistRules;
 *   chapters?(entries: unknown, duration: number): import('../plugin-sdk/src/index.ts').SourceChapter[];
 *   onModel?(model: Presentation, config: Row, policy: Row, locale: string | undefined, version: unknown): void; userId: string; variant: boolean; native: boolean; providerIds(raw: Row | undefined): Card['providerIds']}} input
 * @returns {Omit<Contract, 'hideFromResume'> & Partial<Pick<Contract, 'hideFromResume'>>}
 */
export function presentationMethods({ request, userId, root, variant, native, providerIds, chapters, onModel, deviceStorage,
  collectionWrites, playlistRules, selfPolicy, loginPolicy, reviewConfiguration, sectionEditor }) {
  const accountPath = 'Users/' + encodeURIComponent(checkedId(userId));
  const homePath = accountPath + '/HomeSections';
  const displayPath = 'DisplayPreferences/usersettings?' + new URLSearchParams({ UserId: userId, Client: 'emby' });
  const dictionaryPath = 'usersettings/' + encodeURIComponent(userId);
  // A grant change or PIN unlock can replace a session in the same slot.
  // Never reuse an earlier editor's revision on the replacement session.
  const sessionId = globalThis.crypto?.randomUUID?.() ?? Date.now().toString(36) + Math.random().toString(36);
  let generation = 0;
  let historyRead = 0;
  let historyWrite = Promise.resolve();
  /** @type {string | undefined} */
  let historyRevision;
  /** @type {Awaited<ReturnType<typeof load>> | undefined} */
  let active;
  /** @type {{revision: string; sources: Row[]; views: View[]; groups?: Awaited<ReturnType<typeof getGroups>>;
   * languages: Map<string, string>; blocks: Row[]; readOnly: boolean; offered: Map<string, Set<string>>} | undefined} */
  let editor;
  /** @param {AbortSignal} [signal] */
  function bounded(signal) {
    if (signal?.aborted) throw new Error('forbidden');
    return signal && AbortSignal.any([signal, AbortSignal.timeout(20_000)]);
  }
  /** @param {string} path @param {AbortSignal} [signal] */
  const get = async (path, signal) => (await request(path, { signal: bounded(signal) })).json();
  /** @param {string} path @param {unknown} value @param {AbortSignal} [signal] */
  const post = (path, value, signal) => request(path, { method: 'POST', body: JSON.stringify(value), signal: bounded(signal) });
  /** @param {boolean} hidden @param {AbortSignal} [signal] */
  async function getViews(hidden, signal) {
    const params = new URLSearchParams({ UserId: userId, EnableImages: 'true', EnableImageTypes: 'Primary,Thumb,Backdrop', ImageTypeLimit: '1' });
    if (hidden) params.set('IncludeHidden', 'true');
    const page = await get((variant ? accountPath + '/Views' : 'UserViews') + '?' + params, signal);
    return list(record(page).Items);
  }
  /** @param {unknown} version @param {AbortSignal} [signal] */
  async function getGroups(version, signal) {
    const seen = new Set();
    const path = !native && atLeast(version, '13')
      ? 'UserViews/GroupingOptions?' + new URLSearchParams({ UserId: userId })
      : accountPath + '/GroupingOptions';
    return list(await get(path, signal)).map(row => {
      const Id = checkedId(row.Id);
      if (seen.has(key(Id)) || typeof row.Name !== 'string' || !row.Name.trim()) throw new Error('response');
      seen.add(key(Id));
      return { Id, Name: row.Name };
    });
  }
  /** @param {unknown} input */
  function accountData(input) {
    const user = record(input);
    if (key(user.Id) !== key(userId)) throw new Error('unauthorized');
    return { config: record(user.Configuration), policy: record(user.Policy ?? {}) };
  }
  /** @param {AbortSignal} [signal] */
  async function readAccount(signal) {
    return accountData(await (await request(selfPolicy ? 'Users/Me' : accountPath, { signal })).json());
  }
  /** @param {boolean} dictionary @param {AbortSignal} [signal] */
  async function readDisplay(dictionary, signal) {
    const data = record(await get(dictionary ? dictionaryPath : displayPath, signal));
    return { data, prefs: dictionary ? data : record(data.CustomPrefs ?? {}) };
  }
  /** @param {Row[]} sources @param {Row} config @param {Row} prefs @param {boolean} hidden @param {boolean} admin */
  function mapViews(sources, config, prefs, hidden, admin) {
    return sources.flatMap(source => {
      const view = libraryView(source, config, prefs, variant, root, admin);
      if (view?.tabs.includes('songs') && (native || variant)) view.canFilterLyrics = true;
      return view && (hidden || !view.hidden) ? [view] : [];
    });
  }

  /** @param {number} epoch @param {AbortSignal} [signal] */
  function checkLoad(epoch, signal) {
    if (signal?.aborted) throw new Error('forbidden');
    if (epoch !== generation) throw new Error('configuration-changed');
  }
  /** @param {Options} options @param {number} epoch @param {AbortSignal} [signal] */
  async function load(options, epoch, signal) {
    const [{ config, policy }, sources, version] = await Promise.all([
      readAccount(bounded(signal)), getViews(false, signal), native ? undefined : get('System/Info/Public', signal).then(info => record(info).Version),
    ]);
    checkLoad(epoch, signal);
    const dictionary = variant && atLeast(version, '4.9.0.23');
    const accessibleCaptions = variant && atLeast(version, '4.8.0.67');
    const server = !!sectionEditor && atLeast(version, '4.10.0.4');
    const supportsNextUpOptions = native || !variant && atLeast(version, '10.9');
    const modernFilters = native || !variant && atLeast(version, '10.12');
    const extendedVideo = native || variant && atLeast(version, '4.8.0.47');
    const rules = playlistRules?.(version);
    const playlistEntryIds = rules?.entryIds ?? (native || variant), playlistMove = rules?.move;
    /** @type {import('./playlist-settings.mjs').SettingsMode | undefined} */
    const playlistSettingsMode = native ? 'conditional' : rules?.settings;
    const playlistAdditionReview = native || variant && atLeast(version, '4.8.0.30');
    const [{ prefs }, dynamicRows, nextUp] = await Promise.all([
      readDisplay(dictionary, signal),
      server ? get(homePath + '?' + new URLSearchParams({ displayMode: options.television ? 'tv' : 'mobile,desktop' }), signal).then(list) : [],
      supportsNextUpOptions && deviceStorage ? readNextUp(deviceStorage).catch(() => undefined) : undefined,
    ]);
    checkLoad(epoch, signal);
    const admin = policy.IsAdministrator === true;
    const views = mapViews(sources, config, prefs, false, admin);
    // In the 10.11.3 in-memory query, the final grouping pass still checks
    // the server setting even for an explicit true. The repository query
    // introduced in 12 honors the request independently.
    if (!native && !variant && atLeast(version, '10.11.3') && !atLeast(version, '12')) {
      for (const view of views) if (view.kind === 'movies') view.collectionGrouping = 'ungroup';
    }
    if (admin && !policy.IsDisabled) for (const view of views) {
      view.metadataFilters = metadataFilters(view, variant, options.locale);
    }
    if (variant && !extendedVideo) for (const view of views) view.canFilterHdr = false;
    if (native || variant && atLeast(version, '4.9.0.42')) for (const view of views) {
      const supported = view.tabs.filter(tab => ['movies', 'videos', 'series', 'episodes'].includes(tab));
      if (supported.length) view.duplicateTabs = supported;
    }
    const live = policy.EnableLiveTvAccess !== false || admin;
    const plan = homePlan({ server, sources, views, variant, options, dynamicRows, prefs, live, excludes: config.LatestItemsExcludes });
    const settings = readSettings(config, prefs, variant, options.locale);
    if (variant && typeof config.ShowSubtitlesOnSkipBack !== 'boolean' && !atLeast(version, '4.11.0.5')) {
      delete settings.showSubtitlesOnSkipBack;
    }
    if (!accessibleCaptions && settings.subtitleMode === 'HearingImpaired') settings.subtitleMode = 'Default';
    if (nextUp) Object.assign(settings, nextUp);
    if (variant || deviceStorage) {
      Object.assign(settings, await readActions(config, variant, deviceStorage));
      settings.segmentStorage = variant ? 'account' : 'device';
    }
    const restricted = !variant && !native && atLeast(version, '13') && !admin;
    /** @type {Presentation} */
    const model = {
      ...(restricted && { libraryOrganizationReadOnly: true, readOnlySettings: [...accountSettings] }),
      playlists: policy.IsDisabled !== true,
      collectionEditing: managesCollections(policy) ? { onlineMetadata: !variant } : undefined,
      search: searchable(views, live, variant, variant && atLeast(version, '4.10.0.5')),
      revision: sessionId + ':' + epoch, administrator: policy.IsAdministrator === true,
      home: { format: server ? 'dynamic' : 'fixed', sections: plan.sections, allDisabled: plan.allDisabled },
      library: { views, inlineSpecials: config.DisplaySpecialsWithinSeasons === true,
        spoilerPolicy: settings.hideSpoilers ? 'hide-unplayed-media-and-overview' : 'none',
        autoJumpSingleFolder: variant && String(prefs.enableAutoFolderJumpThrough).toLowerCase() !== 'false',
        seriesDisplay: settings.seriesDisplay ?? 'seasons', hideMissingEpisodes: config.DisplayMissingEpisodes !== true },
      settings,
    };
    /** @param {Row} row @param {Card['kind']} [kind] @param {boolean} [canHide] @param {boolean} [episodeImages] */
    function map(row, kind, canHide = false, episodeImages = true) {
      if (!kind && variant && row.Type === 'Audio' && row.SupportsResume === true) kind = 'audiobook';
      const card = mediaCard(row, { root, providerIds, hideSpoilers: settings.hideSpoilers, kind, episodeImages,
        playbackAllowed: loginPolicy?.EnableMediaPlayback !== false && policy.EnableMediaPlayback !== false,
        canDownload: loginPolicy?.EnableContentDownloading !== false && policy.EnableContentDownloading !== false, canHide });
      if (!card || card.missing && model.library.hideMissingEpisodes) return;
      if (card.kind === 'audiobook' && chapters && Array.isArray(row.Chapters)) card.chapters = chapters(row.Chapters, card.duration);
      if (!card.missing) Object.assign(card, itemEditor(row, policy, variant, options.locale));
      if (model.collectionEditing && !card.missing && collectionCandidate(row, variant)) card.canAddToCollection = true;
      return card;
    }
    return { model, policy, restricted, searchableItems: new Set(), dictionary, config, prefs, sources, views, settings, server, options,
      version,
      modernFilters, extendedVideo, supportsNextUpOptions, accessibleCaptions, playlistEntryIds, playlistMove, playlistSettingsMode, playlistAdditionReview, plan, map };
  }
  /** @param {string} revision @param {AbortSignal} [signal] */
  function check(revision, signal) {
    if (signal?.aborted) throw new Error('forbidden');
    if (!active || active.model.revision !== revision || revision !== sessionId + ':' + generation) throw new Error('configuration-changed');
    return active;
  }
  /** @type {Contract['presentation']} */
  async function presentation(options, signal) {
    if (signal?.aborted) throw new Error('forbidden');
    const epoch = ++generation;
    historyRevision = undefined;
    editor = undefined; active = undefined;
    const result = await load(options, epoch, signal);
    checkLoad(epoch, signal);
    active = result;
    onModel?.(result.model, result.config, result.policy, result.options.locale, result.version);
    return result.model;
  }

  /** @param {string} revision @param {AbortSignal} [signal] */
  function pageReader(revision, signal) {
    /** @param {string} path */
    return async path => {
      check(revision, signal);
      const page = await get(path, signal);
      check(revision, signal);
      return page;
    };
  }
  /** @type {Contract['fetchPage']} */
  const fetchPage = async (revision, sectionId, offset, order, descending, signal) => {
    const state = check(revision, signal);
    const page = await fetchSection({ ...state, root, sectionId, offset, order, descending, userId, variant,
      get: pageReader(revision, signal), map: (row, section) => {
      const resume = ['resume-video', 'resume-audio', 'next-up'].includes(section.kind);
      const episodeImages = resume ? section.imagePreference === 'primary' ||
        section.imagePreference === 'auto' && state.settings.useEpisodeImages === true : true;
      return state.map(row, section.kind === 'active-recordings' ? 'recording' : undefined, variant && resume, episodeImages);
    } });
    check(revision, signal);
    return page;
  };

  /** @type {NonNullable<Contract['libraryFilters']>} */
  const libraryFilters = async (revision, scope, signal) => {
    const state = check(revision, signal);
    const facets = await fetchLibraryFilters({ variant, native, modern: state.modernFilters, extendedVideo: state.extendedVideo,
      userId, views: state.views, scope,
      get: pageReader(revision, signal) });
    check(revision, signal);
    return facets;
  };

  /** @type {Contract['libraryPage']} */
  const libraryPage = async (revision, query, signal) => {
    const state = check(revision, signal);
    const page = await fetchLibrary({ variant, native, modern: state.modernFilters, extendedVideo: state.extendedVideo,
      nullableProviderIds: !native && !variant && !atLeast(state.version, '10.11'),
      separateIsoTypes: !native && !variant && !atLeast(state.version, '12.0'),
      userId, query, get: pageReader(revision, signal), views: state.views, map: state.map, locale: state.options.locale, settings: state.settings,
      hideMissing: state.model.library.hideMissingEpisodes, hidePlayed: state.config.HidePlayedInSuggestions === true });
    check(revision, signal);
    return page;
  };

  // A selection may still be saving when the user returns to Search. Order
  // writes per account and let readers observe their outcome even if the
  // response was lost. Never retry a write on the user's behalf.
  /** @param {string} revision @param {() => Promise<unknown>} send @param {AbortSignal} [signal] */
  function changeHistory(revision, send, signal) {
    historyRevision = undefined;
    const result = historyWrite.then(async () => {
      check(revision, signal);
      await send();
      check(revision, signal);
    });
    historyWrite = result.catch(() => {});
    return result;
  }

  /** @type {Contract['searchCatalog']} */
  const searchCatalog = async (revision, query, signal) => {
    const state = check(revision, signal), search = state.model.search;
    if (!search) throw new Error('unsupported');
    const recent = search.empty === 'recent' && !query.text.trim() && !query.group && !query.offset;
    const read = recent ? ++historyRead : undefined;
    if (recent) historyRevision = undefined;
    for (;;) {
      const observed = historyWrite;
      if (recent) {
        await observed;
        check(revision, signal);
        if (observed !== historyWrite) continue;
      }
      const page = await searchItems({ variant, userId, query, search, hideMissing: state.model.library.hideMissingEpisodes,
        get: pageReader(revision, signal), map: state.map });
      check(revision, signal);
      if (recent && observed !== historyWrite) continue;
      if (read === historyRead && page.entries.length && state.policy.IsDisabled !== true) {
        historyRevision = revision + '/' + read;
        return { ...page, historyRevision };
      }
      if (search.empty === 'recent' && query.text.trim()) for (const entry of page.entries) state.searchableItems.add(entry.id);
      return page;
    }
  };

  /** @type {Contract['recordSearch']} */
  const recordSearch = async (revision, ids) => {
    const state = check(revision);
    if (state.model.search?.empty !== 'recent' || !ids.length || state.policy.IsDisabled === true ||
        ids.some(id => !state.searchableItems.has(id))) throw new Error('forbidden');
    await changeHistory(revision, () => post(accountPath + '/SearchedItems', { Ids: ids }));
  };

  // SearchedItems always marks the supplied IDs. Clearing is a separate
  // account-wide operation, never a request to unmark the first page.
  /** @type {NonNullable<Contract['clearSearchHistory']>} */
  const clearSearchHistory = async (revision, expected, signal) => {
    const state = check(revision, signal);
    if (state.model.search?.empty !== 'recent' || !expected) throw new Error('forbidden');
    if (historyRevision !== expected) throw new Error('configuration-changed');
    const { policy } = await readAccount(signal);
    check(revision, signal);
    if (policy.IsDisabled === true) throw new Error('forbidden');
    if (historyRevision !== expected) throw new Error('configuration-changed');
    await changeHistory(revision, () => request(accountPath + '/RecentlySearched/Delete', {
      method: 'POST', signal: bounded(signal),
    }), signal);
  };

  /** @type {Contract['homeEditor']} */
  const homeEditor = async revision => {
    const state = check(revision);
    const [sources, raw, groups, cultures] = await Promise.all([getViews(true), state.server ? get(homePath + '?isEditMode=true').then(list) : [],
      variant ? undefined : getGroups(state.version), get('Localization/Cultures')]);
    const views = mapViews(sources, state.config, state.prefs, true, state.policy.IsAdministrator === true);
    const fixed = fixedBlocks(state.prefs, variant);
    const unsafe = raw.some(row => !validId(row.Id)) || new Set(raw.map(row => row.Id)).size !== raw.length;
    const blocks = state.server && sectionEditor ? raw.map((row, i) => sectionEditor.block(validId(row.Id) ? row : { ...row, Id: 'invalid-' + i }, sources))
      : fixed.rows.map(({ id, value, defaultValue }) => ({ id, value, defaultValue, implicitDefault: true }));
    const readOnly = state.server ? unsafe : fixed.unsafe;
    check(revision);
    const languages = trackLanguages(cultures, variant);
    editor = { revision, sources, views, groups, blocks: raw, readOnly, languages: languages.labels, offered: new Map() };
    return { revision, views, blocks, readOnly, resetsWhenEmpty: state.server, choices: state.server && sectionEditor ? sectionEditor.choices : homeChoices(variant),
      ...(state.restricted && { libraryOrganizationReadOnly: true, readOnlySettings: [...accountSettings] }),
      ...(state.server && sectionEditor ? { criteria: sectionEditor.criteria, lookups: sectionEditor.lookups,
        libraryParents: sectionEditor.libraryParents } : {}),
      ...(state.accessibleCaptions && { subtitleModes: orderedSubtitleModes }),
      trackLanguages: {
        audioLanguage: languages.choices([state.settings.audioLanguage, ...state.settings.audioLanguageFallbacks ?? []]),
        subtitleLanguage: languages.choices([state.settings.subtitleLanguage, ...state.settings.subtitleLanguageFallbacks ?? []]),
      },
      groupingOptions: groups?.map(row => ({ id: row.Id, name: row.Name, grouped: included(row, state.config.GroupedFolders) })) };
  };

  /** @type {NonNullable<Contract['homeCandidates']>} */
  const homeCandidates = async (revision, input) => {
    const state = check(revision), current = editor;
    if (!current || current.revision !== revision || current.readOnly) throw new Error('configuration-changed');
    if (!state.server || !sectionEditor || !sectionEditor.lookups.includes(input.group)) throw new Error('unsupported');
    const { saved, group } = input;
    if (saved !== undefined) {
      if (!Array.isArray(saved) || !saved.length || saved.length > 32 || input.search || new Set(saved).size !== saved.length) {
        throw new Error('request');
      }
      const known = new Set(current.blocks.flatMap(row => {
        const block = sectionEditor.block(row, current.sources);
        if (group === 'collection' || group === 'playlist') return block.value === group && block.parentId ? [block.parentId] : [];
        return block.criteria?.[group] ?? [];
      }));
      if (saved.some(id => !known.has(id))) throw new Error('forbidden');
    }
    const result = await sectionEditor.candidates(input, userId, get);
    check(revision);
    if (editor !== current) throw new Error('configuration-changed');
    if (saved) return result;
    const offered = current.offered.get(input.group) ?? new Set();
    for (const entry of result.entries) offered.add(entry.value);
    current.offered.set(input.group, offered);
    return result;
  };

  /** @param {string} revision @param {Row} updates @param {boolean} [layout] @param {AbortSignal} [signal] */
  async function saveDisplay(revision, updates, layout = false, signal) {
    const state = check(revision, signal), { data, prefs } = await readDisplay(state.dictionary, signal);
    check(revision, signal);
    if ((layout && fixedBlocks(prefs, variant).unsafe) || Object.keys(updates).some(id => prefs[id] !== state.prefs[id])) {
      throw new Error('configuration-changed');
    }
    if (state.dictionary) await post(dictionaryPath + '/Partial', updates, signal);
    else {
      const slots = !variant && !layout ? completeSlots(prefs, false) : {};
      await post(displayPath, { ...data, Client: 'emby', CustomPrefs: { ...prefs, ...slots, ...updates } }, signal);
    }
  }

  /** @type {Contract['editHome']} */
  const editHome = async (revision, change, signal) => {
    const state = check(revision, signal), current = editor;
    if (!current || current.revision !== revision || current.readOnly) throw new Error('configuration-changed');
    if (!state.server) {
      if (change.action !== 'replace') throw new Error('unsupported');
      if (!Array.isArray(change.values)) throw new Error('request');
      await saveDisplay(revision, completeSlots(state.prefs, variant, change.values), true, signal);
    } else {
      if (change.action === 'replace') throw new Error('unsupported');
      const raw = list(await get(homePath + '?isEditMode=true', signal));
      check(revision, signal);
      if (current !== editor || JSON.stringify(raw) !== JSON.stringify(current.blocks)) throw new Error('configuration-changed');
      const id = change.action === 'save' ? change.block.id : change.id;
      const index = raw.findIndex(row => row.Id === id);
      if (index < 0 && (change.action !== 'save' || id)) throw new Error('forbidden');
      if (change.action === 'move') {
        if (!Number.isInteger(change.index) || change.index < 0 || change.index >= raw.length) throw new Error('request');
        const expected = raw.map(row => row.Id);
        expected.splice(index, 1);
        expected.splice(change.index, 0, id);
        await post(homePath + '/Move', { Ids: [id], NewIndex: change.index }, signal);
        check(revision, signal);
        // A successful HTTP response can also mean the server ignored the move.
        const actual = list(await get(homePath + '?isEditMode=true', signal));
        check(revision, signal);
        if (current !== editor || actual.length !== expected.length || actual.some((row, i) => row.Id !== expected[i])) {
          throw new Error('configuration-changed');
        }
      } else if (change.action === 'delete') await post(homePath + '/Delete', { Ids: [id] }, signal);
      else {
        if (!sectionEditor || change.action !== 'save') throw new Error('unsupported');
        await post(homePath, sectionEditor.write(change.block, raw[index], current.sources, current.views, current.offered), signal);
      }
    }
    check(revision, signal);
    return presentation(state.options);
  };

  /** @type {Contract['updatePresentation']} */
  const updatePresentation = async (revision, patch, signal) => {
    const state = check(revision, signal);
    const settings = { ...patch.settings };
    if (variant && !state.accessibleCaptions && settings.subtitleMode === 'HearingImpaired') throw Error('unsupported');
    /** @type {Row} */
    const modes = {};
    const device = actionChanges(state.settings, settings, modes);
    const nextUp = nextUpChanges(state.settings, settings);
    const { account, display } = changes({ config: state.config, variant, settings: state.settings, patch: { ...patch, settings },
      sources: editor?.sources ?? state.sources, views: editor?.views ?? state.views });
    Object.assign(account, modes);
    if (state.restricted && (Object.keys(account).length || patch.groupedViews !== undefined)) throw Error('forbidden');
    const fields = ['AudioLanguagePreference', 'SubtitleLanguagePreference'];
    const languages = fields.flatMap(field => {
      if (!account[field]) return [];
      const before = variant ? languageOrder(state.config[field]) : [];
      const after = variant ? languageOrder(account[field]) : [account[field]];
      return after.map(code => ({ code, retained: before.includes(code) }));
    });
    if (languages.length) {
      const current = editor;
      if (current?.revision !== revision) throw new Error('configuration-changed');
      const latest = trackLanguages(await get('Localization/Cultures', signal), variant);
      check(revision, signal);
      for (const { code, retained } of languages) {
        const prior = current.languages.get(code);
        // Unknown legacy codes can be kept and moved, never copied
        // between fields or introduced without an offered choice.
        if (!prior && !retained) throw new Error('request');
        if (latest.labels.get(code) !== prior) throw new Error('configuration-changed');
      }
    }
    if (patch.groupedViews !== undefined) {
      if (variant) throw new Error('unsupported');
      const groups = editor?.groups, chosen = patch.groupedViews;
      if (!groups || editor?.revision !== revision) throw new Error('configuration-changed');
      if (!Array.isArray(chosen) || new Set(chosen).size !== chosen.length) throw new Error('request');
      if (chosen.some(id => !groups.some(group => group.Id === id))) throw new Error('forbidden');
      if (JSON.stringify(await getGroups(state.version, signal)) !== JSON.stringify(groups)) throw new Error('configuration-changed');
      check(revision, signal);
      const previous = state.config.GroupedFolders ?? [];
      if (!Array.isArray(previous) || !previous.every(validId)) throw new Error('response');
      account.GroupedFolders = [...chosen, ...previous.filter(id => !groups.some(group => included(group, [id])))];
    }
    if (Object.keys(account).length) {
      const review = await reviewConfiguration?.(accountPath, bounded(signal));
      const { config } = review ? accountData(review.document) : await readAccount(bounded(signal));
      check(revision, signal);
      if (Object.keys(account).some(id => JSON.stringify(config[id]) !== JSON.stringify(state.config[id]))) throw new Error('configuration-changed');
      await (review?.write ?? request)(accountPath + '/Configuration', {
        method: 'POST', body: JSON.stringify({ ...config, ...account }), signal: bounded(signal),
      });
    }
    if (Object.keys(display).length) await saveDisplay(revision, display, false, signal);
    if (Object.keys(device).length) {
      check(revision, signal);
      if (!deviceStorage) throw Error('unsupported');
      await saveActions(state.settings, device, deviceStorage, signal);
    }
    if (Object.keys(nextUp).length) {
      check(revision, signal);
      if (!deviceStorage) throw Error('unsupported');
      await saveNextUp(state.settings, nextUp, deviceStorage, () => check(revision, signal));
    }
    check(revision, signal);
    const refreshed = await presentation(state.options);
    check(refreshed.revision, signal);
    if (account.GroupedFolders) {
      const { config } = check(refreshed.revision);
      const current = config.GroupedFolders ?? [];
      if (!Array.isArray(current) || current.length !== account.GroupedFolders.length ||
          account.GroupedFolders.some((/** @type {string} */ id) => !included({ Id: id }, current))) throw new Error('configuration-changed');
    }
    if (variant && fields.some(field => Object.hasOwn(account, field) &&
        languageOrder(check(refreshed.revision).config[field]).join(',') !== account[field])) throw new Error('configuration-changed');
    if (Object.entries(patch.settings ?? {}).some(([id, value]) => {
      const stored = /** @type {Row} */ (refreshed.settings)[id];
      return Array.isArray(value) ? JSON.stringify(value) !== JSON.stringify(stored) : stored !== value;
    })) {
      throw new Error('configuration-changed');
    }
    return refreshed;
  };

  /** @type {NonNullable<Contract['refreshItem']>} */
  const refreshItem = async (revision, itemId, options, signal) => {
    const state = check(revision, signal);
    if (state.policy.IsAdministrator !== true || !['scan', 'missing', 'all'].includes(options?.mode) ||
        options.replaceAllImages !== undefined && typeof options.replaceAllImages !== 'boolean' ||
        options.mode === 'scan' && options.replaceAllImages) throw new Error('forbidden');
    const action = options.mode === 'scan' ? 'canScan' : 'canRefresh';
    const offered = state.views.filter(view => view.id === itemId);
    const target = offered[0];
    if (offered.length !== 1 || !target?.[action]) throw new Error('forbidden');
    const { policy, config } = await readAccount(bounded(signal));
    if (policy.IsAdministrator !== true) throw new Error('forbidden');
    const views = mapViews(await getViews(false, signal), config, state.prefs, false, true).filter(view => view.id === itemId);
    if (views.length !== 1 || !views[0]?.[action] || views[0].kind !== target.kind || views[0].name !== target.name) {
      throw new Error('configuration-changed');
    }
    const path = 'Items/' + encodeURIComponent(checkedId(itemId));
    const review = await reviewConfiguration?.(path + '/MetadataEditor', bounded(signal));
    check(revision, signal);
    const mode = options.mode === 'scan' ? 'Default' : 'FullRefresh';
    const replaceMetadata = options.mode === 'all';
    const replaceImages = mode === 'FullRefresh' && options.replaceAllImages === true;
    const params = new URLSearchParams({
      Recursive: 'true',
      ImageRefreshMode: mode,
      MetadataRefreshMode: mode,
      ReplaceAllImages: String(replaceImages),
      ReplaceAllMetadata: String(replaceMetadata),
    });
    await (review?.write ?? request)(path + '/Refresh?' + params, { method: 'POST', signal: bounded(signal) });
  };
  /** @type {Contract['setPlayed']} */
  const setPlayed = async (itemId, played) => {
    const path = accountPath + '/PlayedItems/' + encodeURIComponent(checkedId(itemId));
    await request(path + (variant && !played ? '/Delete' : ''), { method: variant || played ? 'POST' : 'DELETE' });
  };
  /** @type {Contract['hideFromResume']} */
  const hideFromResume = async (itemId, hide) => {
    await request(accountPath + '/Items/' + encodeURIComponent(checkedId(itemId)) + '/HideFromResume?Hide=' + String(hide), { method: 'POST' });
  };
  return { ...playlistMethods({ root, userId, request, variant, native, check, readAccount, collectionWrites }), presentation, fetchPage, libraryPage, libraryFilters, searchCatalog, recordSearch,
    ...(variant && { clearSearchHistory }), homeEditor, editHome, updatePresentation, refreshItem, setPlayed,
    ...sectionEditor ? { homeCandidates } : {}, ...variant ? { hideFromResume } : {} };
}

// @ts-check
import { cardPage, checkedId, included, key, record, validId } from './presentation-cards.mjs';
import { videoLibraryQuery } from './library-query.mjs';
import { suggestedPage } from './library-programs.mjs';

/** @typedef {import('../plugin-sdk/src/index.ts').SourceHomeKind} Kind */
/** @typedef {import('../plugin-sdk/src/index.ts').SourceHomeSection} Section */
/** @typedef {import('../plugin-sdk/src/index.ts').SourceHomeBlock} Block */
/** @typedef {import('../plugin-sdk/src/index.ts').SourceHomeChoice} Choice */
/** @typedef {import('../plugin-sdk/src/index.ts').SourceLibraryView} View */
/** @typedef {import('../plugin-sdk/src/index.ts').SourcePresentationRequest} Options */
/** @typedef {import('../plugin-sdk/src/index.ts').SourceMediaCard} Card */
/** @typedef {Record<string, any>} Row */

/** @type {Record<string, Choice>} */
const types = {
  userviews: 'libraries', folders: 'libraries', smalllibrarytiles: 'libraries', librarytiles: 'libraries',
  'librarytiles-automobile': 'libraries', 'smalllibrarytiles-automobile': 'libraries',
  librarybuttons: 'library-buttons', resume: 'resume-video', resumeaudio: 'resume-audio', resumebook: 'resume-book',
  nextup: 'next-up', latestmedia: 'latest', latestmediablock: 'latest', livetv: 'on-now', onnow: 'on-now',
  activerecordings: 'active-recordings', none: 'none', collections: 'collections', playlists: 'playlists',
  playlist: 'playlist', boxset: 'collection', items: 'items', latestmoviereleases: 'movie-releases',
  latestepisodereleases: 'episode-releases', latestdownloads: 'downloads',
};
const base = ['smalllibrarytiles', 'resume', 'resumeaudio', 'resumebook', 'livetv', 'nextup', 'latestmedia', 'none', 'none', 'none'];
const legacy = ['smalllibrarytiles', 'resume', 'resumeaudio', 'livetv', 'none', 'latestmedia', 'none'];
const fixed = ['smalllibrarytiles', 'librarybuttons', 'activerecordings', 'resume', 'resumeaudio', 'latestmedia', 'nextup', 'livetv', 'resumebook', 'none'];
const dynamic = ['userviews', 'resume', 'resumeaudio', 'latestmediablock', 'collections', 'playlists', 'boxset', 'playlist', 'items',
  'latestmoviereleases', 'latestepisodereleases', 'onnow', 'activerecordings'];

/** @param {boolean} variant @param {boolean} server @returns {Choice[]} */
export function homeChoices(variant, server) {
  const values = server ? dynamic : fixed.filter(value => !variant || value !== 'resumebook');
  return [...server ? [] : [/** @type {const} */ ('default')], ...values.map(value => /** @type {Choice} */ (types[value]))];
}

/** @param {Block['value']} choice @param {boolean} server */
export function storedType(choice, server) {
  const result = (server ? dynamic : fixed).find(id => types[id] === choice);
  if (!result) throw new Error('unsupported');
  return result;
}

/** @param {unknown} name @returns {Block['value']} */
function kindOf(name) {
  if (typeof name !== 'string' || !Object.hasOwn(types, name.toLowerCase())) return 'unknown';
  return types[name.toLowerCase()] ?? 'unknown';
}

/** @param {Row} prefs @param {boolean} variant */
export function fixedBlocks(prefs, variant) {
  const defaults = variant ? legacy : base;
  const unsafe = Object.keys(prefs).some(name => /^homesection/i.test(name) && !defaults.some((_, i) => name === 'homesection' + i));
  /** @type {(Block & { stored: string })[]} */
  const rows = defaults.map((fallback, index) => {
    const name = 'homesection' + index, raw = prefs[name];
    const defaultValue = types[fallback];
    const choice = kindOf(raw);
    /** @type {Block['value']} */
    const value = raw === undefined || raw === null || raw === '' || choice === defaultValue ? 'default' : choice;
    return { id: String(index), value, defaultValue, stored: raw === undefined || raw === null || raw === '' ? fallback : raw };
  });
  return { rows, unsafe: unsafe || rows.some(row => typeof row.stored !== 'string') };
}

/** @param {Row} row @param {Kind} kind @param {View | undefined} library @returns {Section['viewType']} */
function viewType(row, kind, library) {
  const mode = String(row.ViewType || '').toLowerCase();
  if (mode === 'premiereinfo') return 'notice';
  if (mode === 'text' || mode === 'content' || mode === 'spotlight' || mode === 'buttons' || mode === 'list') return mode;
  if (kind === 'libraries') return 'tiles';
  if (row.ImageType === 'Thumb') return 'landscape-cards';
  if (row.ImageType === 'Primary') return 'poster-cards';
  if (kind === 'resume-audio' || library?.defaultViewShape === 'square') return 'square-cards';
  if (['next-up', 'resume-video', 'on-now', 'active-recordings', 'episode-releases'].includes(kind)
    || library?.defaultViewShape === 'landscape') return 'landscape-cards';
  return 'poster-cards';
}

/** @param {Row} row */
export function sectionStyle(row) {
  const imagePreference = row.ImageType === 'Primary' ? 'primary' : row.ImageType === 'Thumb' ? 'thumb' : 'auto';
  const direction = row.ScrollDirection === 'Vertical' ? 'vertical' : row.ScrollDirection === 'Horizontal' ? 'horizontal' : 'auto';
  return /** @type {const} */ ({ imagePreference, direction });
}

/** @param {Row} row @param {Row[]} sources @returns {Block} */
export function serverBlock(row, sources) {
  const value = kindOf(row.SectionType);
  const known = value !== 'unknown' && value !== 'default' && value !== 'none' && value !== 'library-buttons';
  return {
    id: checkedId(row.Id), value, title: typeof row.CustomName === 'string' ? row.CustomName : row.Name,
    viewType: viewType(row, known ? value : 'information', undefined), ...sectionStyle(row),
    display: row.DisplayMode === 'tv' ? 'television' : row.DisplayMode === 'mobile,desktop' ? 'standard' : 'always',
    excludedLibraries: sources.filter(item => included(item, row.ExcludedFolders)).map(item => item.Id),
    parentId: row.ParentId, includeNextUp: row.IncludeNextUpInResume !== false,
  };
}

/** Include identifiers of libraries absent from the navigation response. An
 * excluded GUID can also appear as a short local ID in a section response.
 * @param {Row[]} sources @param {unknown[]} lists */
function excludedParents(sources, ...lists) {
  const ids = lists.flatMap(list => Array.isArray(list) ? list.filter(validId) : []);
  const excluded = new Set(ids.map(key));
  for (const source of sources) {
    if (!included(source, ids)) continue;
    for (const id of [source.Id, source.Guid, source.DisplayParentId]) if (validId(id)) excluded.add(key(id));
  }
  return excluded;
}

/**
 * @param {{variant: boolean; server: boolean; views: View[]; sources: Row[]; prefs: Row; options: Options;
 *   dynamicRows: Row[]; live: boolean; excludes?: unknown }} input
 */
export function homePlan({ variant, server, views, sources, prefs, options, dynamicRows, live, excludes }) {
  const fixedLayout = fixedBlocks(prefs, variant);
  /** @type {Section[]} */
  const sections = [];
  /** @type {Map<string, {section: Section; row: Row; seed: number; excluded: Set<unknown>}>} */
  const plans = new Map();
  const accountExclusions = excludedParents(sources, excludes);
  const roots = new Set(sources.flatMap(row => [row.Id, row.Guid, row.DisplayParentId].filter(validId).map(key)));
  /** @param {Row} row @param {Kind} kind @param {View} [parent] */
  function add(row, kind, parent) {
    if (!live && (kind === 'active-recordings' || kind === 'on-now')) return;
    const originId = checkedId(row.Id);
    const id = JSON.stringify([originId, parent?.id ?? null, sections.length]);
    const view = viewType(row, kind, parent);
    const text = row.TextInfo?.Text ?? row.PremiumMessage ?? row.Subtitle;
    const title = row.CustomName ?? row.Name ?? row.TextInfo?.Name;
    /** @type {Section} */
    const section = {
      id, originId, kind, viewType: view, ...sectionStyle(row),
      text: typeof text === 'string' ? text : undefined, title: typeof title === 'string' && title.trim() ? title : undefined,
      libraryId: parent?.id, libraryName: parent?.name, temporary: row.temporary === true,
      releaseCategory: parent?.kind === 'series' && (kind === 'latest' || kind === 'episode-releases') ? 'series'
        : parent?.kind === 'movies' && (kind === 'latest' || kind === 'movie-releases') ? 'movies' : undefined,
    };
    sections.push(section);
    const excluded = kind === 'libraries' ? excludedParents(sources, row.ExcludedFolders)
      : row.ExcludedFolders ? excludedParents(sources, excludes, row.ExcludedFolders) : accountExclusions;
    plans.set(id, { section, row, excluded, seed: Math.floor(Math.random() * 10000000) + 1 });
  }
  /** @param {View} view @param {Row} section */
  function eligible(view, section) {
    const item = sources.find(item => item.Id === view.id);
    return !!item && !view.excludeFromHome && !included(item, section.ExcludedFolders)
      && !['playlists', 'livetv', 'boxsets', 'channels', ...variant ? [] : ['folders']].includes(item.CollectionType);
  }
  if (server) {
    for (const raw of dynamicRows) {
      const row = record(raw);
      if (typeof row.DisplayMode === 'string' && row.DisplayMode &&
          !row.DisplayMode.split(',').some(mode => (options.television ? ['tv'] : ['desktop', 'mobile']).includes(mode))) continue;
      if (!validId(row.Id)) continue;
      if (['text', 'content', 'premiereinfo'].includes(String(row.ViewType).toLowerCase())) {
        add(row, 'information');
        continue;
      }
      const kind = kindOf(row.SectionType);
      if (kind === 'unknown' || kind === 'default' || kind === 'none' || kind === 'library-buttons') continue;
      const parentId = row.ParentId || row.ParentItem?.Id;
      const source = parentId && sources.find(item => included(item, [parentId]));
      const library = views.find(view => view.id === source?.Id);
      if (kind === 'latest' && (!library || !eligible(library, row))) continue;
      if (library && (library.excludeFromHome || included(source, row.ExcludedFolders)) && kind !== 'libraries') continue;
      if (parentId && !library && !['playlist', 'collection'].includes(kind)) continue;
      add(row, kind, library);
    }
  } else {
    const values = fixedLayout.rows.map(row => kindOf(row.stored));
    if (!variant && options.television && !values.some(value => value === 'libraries' || value === 'library-buttons')) {
      add({ Id: 'tv', temporary: true }, 'libraries');
    }
    for (const [index, kind] of values.entries()) {
      if (kind === 'none' || kind === 'unknown' || kind === 'default') continue;
      const row = { Id: String(index) };
      if (kind === 'latest') {
        for (const view of views) if (eligible(view, row)) add(row, kind, view);
      } else if (kind === 'library-buttons') add({ ...row, ViewType: 'buttons' }, 'libraries');
      else add(row, kind);
    }
  }
  return { sections, plans, roots, allDisabled: server ? dynamicRows.length === 0 : fixedLayout.rows.every(row => kindOf(row.stored) === 'none') };
}

/** A season or album ID alone cannot establish which library an item belongs to.
 * @param {Row} row */
function parentKeys(row) {
  return [row.TopParentId, row.CollectionFolderId, row.ParentId, row.ParentItem?.Id,
    ...(Array.isArray(row.AncestorIds) ? row.AncestorIds : [])].filter(validId).map(key);
}

/**
 * @param {{plan: ReturnType<typeof homePlan>; sectionId: string; offset: number; order?: import('../plugin-sdk/src/index.ts').SourceLibrarySort; descending?: boolean; options: Options; userId: string;
 *   root: URL | string; server: boolean; variant: boolean; supportsNextUpOptions: boolean; views: View[]; settings: import('../plugin-sdk/src/index.ts').SourceDisplaySettings;
 *   get: (path: string) => Promise<any>; map: (item: Row, section: Section) => Card | undefined}} input
 * @returns {Promise<import('../plugin-sdk/src/index.ts').SourceCardPage>}
 */
export async function fetchSection({ plan, sectionId, offset, order, descending = true, options, userId, server, variant, supportsNextUpOptions, views, settings, get, map }) {
  const request = plan.plans.get(sectionId);
  if (!request || !Number.isSafeInteger(offset) || offset < 0) throw new Error('request');
  const { section, seed } = request, { kind } = section;
  const empty = { entries: [], next: null };
  if (kind === 'information' || kind === 'downloads') return empty;
  const user = 'Users/' + encodeURIComponent(userId);
  const size = kind === 'next-up' ? options.overflow === false ? 15 : 24 : options.overflow === false ? 5
    : section.releaseCategory && order && options.videoShelfLimit ? options.videoShelfLimit : 12;
  const query = new URLSearchParams({ UserId: userId, StartIndex: String(offset), Limit: String(size),
    Fields: 'Overview,ProviderIds,ParentId,ProductionYear,PremiereDate,EndDate,DateCreated', EnableTotalRecordCount: 'true', EnableUserData: 'true',
    EnableImages: 'true', EnableImageTypes: 'Primary,Thumb,Backdrop,Logo', ImageTypeLimit: '1' });
  const { excluded } = request;
  if (kind === 'resume-audio' || kind === 'latest' && views.some(view =>
    view.id === section.libraryId && (view.kind === 'books' || view.kind === 'audiobooks')))
    query.set('Fields', query.get('Fields') + ',Chapters');
  const needsRoot = !section.libraryId && !['on-now', 'active-recordings', 'playlists', 'collections'].includes(kind);
  /** @param {Row} page */
  async function recommendations(page) {
    if (!Array.isArray(page.Items)) throw new Error('response');
    /** @type {Set<Row>} */
    const hidden = new Set();
    /** @type {Map<string, Row[]>} */
    const unresolved = new Map();
    if (excluded.size) for (const row of page.Items) {
      const parents = parentKeys(row);
      if (parents.some(id => excluded.has(id))) hidden.add(row);
      else if (needsRoot && !parents.some(id => plan.roots.has(id))) {
        if (!validId(row.Id)) { hidden.add(row); continue; }
        const same = unresolved.get(row.Id) ?? [];
        same.push(row);
        unresolved.set(row.Id, same);
      }
    }
    const pending = unresolved.entries();
    async function resolve() {
      for (const [id, rows] of pending) {
        try {
          const ancestors = await get('Items/' + encodeURIComponent(id) + '/Ancestors?' + new URLSearchParams({ UserId: userId }));
          if (Array.isArray(ancestors)) {
            const ids = ancestors.flatMap(parent => {
              const entry = record(parent);
              return [entry.Id, entry.Guid, entry.DisplayParentId].filter(validId).map(key);
            });
            if (ids.some(value => plan.roots.has(value)) && !ids.some(value => excluded.has(value))) continue;
          }
        } catch (error) {
          if (error instanceof Error && error.message === 'unauthorized') throw error;
        }
        for (const row of rows) hidden.add(row);
      }
    }
    await Promise.all(Array.from({ length: Math.min(3, unresolved.size) }, resolve));
    // Keep the raw page length for paging. Hidden titles must never reach image or card mapping.
    return cardPage(page, offset, size, row => hidden.has(row) ? undefined : map(row, section));
  }
  /** @param {View} view @returns {Card} */
  const tile = view => ({ kind: 'library', id: view.id, title: view.name, overview: '', position: 0, duration: 0,
    playable: false, posterUrl: view.posterUrl, thumbUrl: view.thumbUrl });
  if (section.releaseCategory && order) {
    const parent = views.find(view => view.id === section.libraryId);
    if (!parent || parent.excludeFromHome || parent.kind !== section.releaseCategory) return empty;
    query.set('ParentId', parent.id);
    query.set('Recursive', 'true');
    videoLibraryQuery(query, section.releaseCategory, order, descending, variant);
    if (settings.hidePlayedInLatest) query.set('IsPlayed', 'false');
    return recommendations(await get(user + '/Items?' + query));
  }
  if (server && kind !== 'episode-releases') {
    query.set('RandomSeed', String(seed));
    const page = await get(user + '/Sections/' + encodeURIComponent(section.originId) + '/Items?' + query);
    if (kind !== 'libraries') return recommendations(page);
    return cardPage(page, offset, size, row => {
      const view = views.find(view => view.id === row.Id);
      return view && !request.excluded.has(key(view.id)) ? tile(view) : undefined;
    });
  }
  const separate = plan.sections.some(item => item.kind === 'next-up');
  let path;
  switch (kind) {
    case 'libraries':
      return { entries: views.map(tile), next: null, total: views.length };
    case 'resume-video':
    case 'resume-audio':
    case 'resume-book':
      path = user + '/Items/Resume';
      query.set('MediaTypes', kind === 'resume-audio' ? 'Audio' : kind === 'resume-book' ? 'Book' : 'Video');
      if (variant) {
        query.set('Recursive', 'true');
        if (kind === 'resume-video' && separate) query.set('IncludeNextUp', 'false');
      }
      break;
    case 'next-up': {
      path = 'Shows/NextUp';
      if (variant) query.set('LegacyNextUp', 'true');
      else if (supportsNextUpOptions) {
        query.set('EnableResumable', String(!plan.sections.some(item => item.kind === 'resume-video')));
        query.set('EnableRewatching', String(options.enableRewatching === true));
        const days = options.maxDaysForNextUp ?? 365, cutoff = new Date();
        if (!Number.isSafeInteger(days) || days < 0 || days > 365000) throw new Error('request');
        cutoff.setDate(cutoff.getDate() - days);
        query.set('NextUpDateCutoff', cutoff.toISOString());
      }
      break;
    }
    case 'latest': {
      const parent = views.find(view => view.id === section.libraryId);
      if (!parent || parent.excludeFromHome || offset) return empty;
      query.set('ParentId', parent.id);
      if (parent.kind !== 'music' && settings.hidePlayedInLatest) query.set('IsPlayed', 'false');
      const list = await get(user + '/Items/Latest?' + query);
      if (!Array.isArray(list)) throw new Error('response');
      return recommendations({ Items: list, TotalRecordCount: list.length });
    }
    case 'on-now': {
      const page = await suggestedPage((path, params) => get(path + '?' + params), query, { when: 'now' }, offset, size);
      return { ...await recommendations(page), next: page.next };
    }
    case 'active-recordings':
      path = 'LiveTv/Recordings'; query.set('IsInProgress', 'true'); break;
    case 'playlists':
    case 'collections':
    case 'movie-releases':
    case 'episode-releases': {
      path = user + '/Items';
      query.set('Recursive', 'true');
      query.set('IncludeItemTypes', { playlists: 'Playlist', collections: 'BoxSet', 'movie-releases': 'Movie', 'episode-releases': 'Series' }[kind]);
      if (kind.endsWith('-releases')) {
        const date = new Date(); date.setFullYear(date.getFullYear() - 1);
        query.set('MaxPremiereDate', new Date().toISOString());
        query.set('MinPremiereDate', date.toISOString()); query.set('SortBy', 'PremiereDate,SortName'); query.set('SortOrder', 'Descending,Ascending');
      }
      break;
    }
    default: return empty;
  }
  return recommendations(await get(path + '?' + query));
}

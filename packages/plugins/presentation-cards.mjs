// @ts-check

/** @typedef {import('../plugin-sdk/src/index.ts').SourceMediaCard} Card */
/** @typedef {import('../plugin-sdk/src/index.ts').SourceLibraryView} View */
/** @typedef {import('../plugin-sdk/src/index.ts').SourceLibraryTab} Tab */
/** @typedef {import('../plugin-sdk/src/index.ts').SourceCardPage} Page */
/** @typedef {Record<string, any>} Row */

/** @param {Row} item @returns {import('../plugin-sdk/src/index.ts').SourceEpisodeOrder | undefined} */
export function episodeOrder(item) {
  const ids = item.ProviderIds;
  const group = ids && typeof ids === 'object' && !Array.isArray(ids)
    ? Object.entries(ids).find(([key]) => key.toLowerCase() === 'tmdbepisodegroup')?.[1] : undefined;
  if (typeof group === 'string' && group.trim()) return { kind: 'group', id: group.trim() };
  switch (typeof item.DisplayOrder === 'string' && item.DisplayOrder.trim().toLowerCase()) {
    case 'aired': case 'originalairdate': return { kind: 'aired' };
    case 'absolute': return { kind: 'absolute' };
    case 'dvd': return { kind: 'dvd' };
    case 'digital': return { kind: 'digital' };
    case 'storyarc': return { kind: 'storyArc' };
    case 'production': return { kind: 'production' };
    case 'tv': return { kind: 'tv' };
    default: return undefined;
  }
}

/** @param {unknown} id @returns {id is string} */
export function validId(id) {
  return typeof id === 'string' && id.length > 0 && id.length <= 512 && !/[/\\?#\s\x00-\x1f]/.test(id) && id !== '.' && id !== '..';
}
/** @param {unknown} id */
export function checkedId(id) {
  if (validId(id)) return id;
  throw new Error('response');
}
/** @param {unknown} value */
export function key(value) {
  return typeof value === 'string' && /^(?:[a-f\d]{32}|[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12})$/i.test(value) ? value.replaceAll('-', '').toLowerCase() : value;
}
/** @param {Row} row @param {unknown} list */
export function included(row, list) {
  return Array.isArray(list) && list.some(id => validId(id) && [row.Id, row.Guid, row.DisplayParentId].some(value => key(id) === key(value)));
}
/** @param {unknown} value */
export function record(value) {
  if (!value || Array.isArray(value) || typeof value !== 'object') throw new Error('response');
  return /** @type {Row} */ (value);
}

/** @type {Record<string, View['kind']>} */
export const libraries = { movies: 'movies', tvshows: 'series', music: 'music', books: 'books', audiobooks: 'audiobooks',
  photos: 'photos', homevideos: 'home-videos', musicvideos: 'music-videos', boxsets: 'collections', playlists: 'playlists',
  livetv: 'live-tv', folders: 'folders', mixed: 'mixed' };

/** @type {Record<View['kind'], Tab[]>} */
const tabs = {
  movies: ['movies', 'suggestions', 'favorites', 'collections', 'genres', 'studios', 'playlists', 'persons'],
  series: ['series', 'suggestions', 'upcoming', 'genres', 'studios', 'episodes', 'collections', 'playlists', 'persons'],
  music: ['albums', 'suggestions', 'album-artists', 'artists', 'playlists', 'songs', 'genres', 'collections'],
  books: ['folders', 'books', 'audiobooks', 'authors', 'suggestions', 'genres', 'collections', 'favorites'],
  audiobooks: ['audiobooks', 'authors', 'genres', 'folders'],
  photos: ['folders', 'photos', 'photo-albums'], 'home-videos': ['folders', 'photos', 'photo-albums', 'videos'],
  'music-videos': ['folders', 'suggestions', 'music-videos', 'playlists'],
  collections: ['collections', 'favorites', 'genres'], playlists: ['playlists', 'favorites'],
  mixed: ['folders', 'suggestions', 'mixed', 'collections', 'playlists'], folders: ['folders'],
  'live-tv': ['on-now', 'guide', 'channels', 'recordings', 'schedule', 'series-timers'],
};
/** @type {Partial<Record<View['kind'], Tab[]>>} */
const variantTabs = {
  movies: ['videos', 'suggestions', 'trailers', 'favorites', 'collections', 'genres', 'tags', 'studios', 'playlists', 'folders', 'persons'],
  series: ['series', 'suggestions', 'upcoming', 'favorites', 'collections', 'genres', 'tags', 'studios', 'episodes', 'folders', 'playlists'],
  music: ['albums', 'suggestions', 'album-artists', 'artists', 'playlists', 'songs', 'genres', 'tags', 'collections', 'folders'],
  books: ['books', 'collections', 'genres', 'tags', 'folders'],
  audiobooks: ['audiobooks', 'authors', 'playlists', 'genres', 'tags', 'folders'],
  mixed: ['mixed', 'videos', 'series', 'photos', 'favorites', 'collections', 'genres', 'tags', 'studios', 'playlists', 'folders'],
};

/** @param {Tab} tab @param {boolean} variant @param {View['kind']} [kind] */
export function tabName(tab, variant, kind) {
  if (variant && kind === 'audiobooks') {
    if (tab === 'audiobooks') return 'albums';
    if (tab === 'authors') return 'artists';
  }
  return tab === 'on-now' ? variant ? 'suggestions' : 'programs' : tab === 'series-timers' ? variant ? 'series' : 'seriestimers'
    : tab === 'mixed' && variant ? 'moviesshows' : tab.replaceAll('-', '');
}

/** @param {Row} row @param {boolean} variant @returns {Tab[]} */
function enabledTabs(row, variant) {
  const kind = Object.hasOwn(libraries, row.CollectionType) ? libraries[row.CollectionType] : 'mixed';
  const options = variant ? variantTabs[kind ?? 'mixed'] ?? tabs[kind ?? 'mixed'] : tabs[kind ?? 'mixed'];
  if (!variant || !Array.isArray(row.Subviews)) return options;
  const available = new Set(row.Subviews.map((/** @type {unknown} */ value) => String(value).toLowerCase()));
  return options.filter(tab => {
    if (kind === 'series' && ['suggestions', 'upcoming', 'favorites'].includes(tab)) return true;
    if (kind === 'movies' && ['suggestions', 'trailers'].includes(tab)) return true;
    if (tab === 'mixed') return available.has('movies') && available.has('series');
    if (tab === 'series' && available.has('movies')) return false;
    if (tab === 'videos' && available.has('movies')) return !available.has('series') || kind === 'movies';
    return available.has(tabName(tab, variant, kind));
  });
}

/** @param {URL | string} root @param {unknown} id @param {string} type @param {unknown} tag @param {number} width */
export function image(root, id, type, tag, width) {
  if (!validId(id) || typeof tag !== 'string' || !tag.trim()) return;
  const path = 'Items/' + encodeURIComponent(id) + '/Images/' + type + (type === 'Backdrop' ? '/0' : '');
  const url = new URL(path, root);
  url.searchParams.set('tag', tag);
  url.searchParams.set('maxWidth', String(width));
  return url.href;
}

/** @param {Row} row @param {Row} config @param {Row} prefs @param {boolean} variant @param {URL | string} root @param {boolean} [admin] @returns {View | undefined} */
export function libraryView(row, config, prefs, variant, root, admin = false) {
  const id = checkedId(row.Id);
  if (typeof row.Name !== 'string') throw new Error('response');
  const kind = (Object.hasOwn(libraries, row.CollectionType) && libraries[row.CollectionType]) || 'mixed';
  const available = enabledTabs(row, variant);
  if (!available.length) return;
  const prefIds = kind === 'live-tv' ? ['livetv'] : variant && validId(row.Guid) ? [row.Guid, id] : [id];
  const landing = prefIds.map(raw => {
    const saved = prefs['landing-' + raw] ?? prefs['landing-' + key(raw)];
    const candidate = saved === 'shows' ? 'series' : kind === 'movies' && variant && saved === 'movies' ? 'videos' : saved;
    return available.find(tab => tabName(tab, variant, kind) === candidate);
  }).find(Boolean);
  const first = kind === 'series' && available.includes('episodes') ? 'episodes' : /** @type {Tab} */ (available[0]);
  return { id, kind, name: row.Name, tabs: available, defaultLandingTab: landing ?? first,
    landingConfigured: !!landing,
    defaultSort: 'title', defaultViewShape: kind === 'music' || kind === 'audiobooks' ? 'square'
      : ['home-videos', 'photos', 'live-tv', 'music-videos'].includes(kind) ? 'landscape' : 'poster',
    collectionGrouping: kind === 'movies' ? 'optional' : ['series', 'mixed'].includes(kind) ? variant ? 'optional' : 'server' : 'none',
    ...kind === 'movies' && { suggestionScope: variant ? 'account' : 'library' },
    posterUrl: image(root, id, 'Primary', row.ImageTags?.Primary, 720),
    thumbUrl: image(root, id, 'Thumb', row.ImageTags?.Thumb, 720) ?? image(root, id, 'Backdrop', row.BackdropImageTags?.[0], 720),
    excludeFromHome: included(row, config.LatestItemsExcludes),
    canSetLanding: variant || kind !== 'music-videos', canFilterHdr: variant, canListFilters: true,
    ...kind === 'series' && available.includes('series') && {
      seriesStatuses: variant ? ['continuing', 'ended'] : ['continuing', 'ended', 'unreleased'],
      multipleSeriesStatuses: !variant,
    },
    ...!variant && kind === 'series' && available.includes('episodes') && {
      episodeFilters: config.DisplayMissingEpisodes === true ? ['specials', 'missing', 'unaired'] : ['specials', 'unaired'],
    },
    resolutions: variant ? ['sd', 'hd', '720p', '1080p', '4k'] : ['sd', 'hd', '4k'],
    videoFeatures: ['subtitles', 'trailers', 'extras', 'themeAudio', 'themeVideo', 'stereoscopic'],
    canHide: variant || row.Type === 'Channel' || ['collections', 'playlists'].includes(kind),
    canRefresh: admin && kind !== 'live-tv' && (!variant || kind !== 'collections'),
    canScan: admin && kind !== 'live-tv' && (!variant || !['collections', 'playlists'].includes(kind)),
    hidden: included(row, config.MyMediaExcludes) };
}

/** @type {Record<string, Card['kind']>} */
export const cardKinds = {
  Movie: 'movie', Series: 'series', Episode: 'episode', Season: 'season', Video: 'video', Trailer: 'trailer', MusicVideo: 'video',
  BoxSet: 'collection', Playlist: 'playlist', MusicArtist: 'artist', MusicAlbum: 'album', Audio: 'track', AudioBook: 'audiobook',
  Book: 'book', Photo: 'photo', PhotoAlbum: 'photo-album', Folder: 'folder', CollectionFolder: 'library', UserView: 'library',
  TvChannel: 'channel', LiveTvChannel: 'channel', Program: 'program', LiveTvProgram: 'program', TvProgram: 'program', Recording: 'recording',
  LiveTvRecording: 'recording',
  Genre: 'genre', MusicGenre: 'genre', Tag: 'tag', Studio: 'studio', Person: 'person', Author: 'author',
};
/** @param {unknown} ticks */
function seconds(ticks) { return typeof ticks === 'number' && Number.isFinite(ticks) && ticks > 0 ? ticks / 10000000 : 0; }
/** @param {unknown} id */
function optionalId(id) { return validId(id) ? id : undefined; }
/** @param {unknown} value */
function integer(value) { return typeof value === 'number' && Number.isSafeInteger(value) ? value : undefined; }

// Audio DTOs may carry the release, recording, artist and album artist together.
// Only the ID of this entity can identify its card. A release group is not an edition.
/** @param {Card['kind']} kind @param {Row | undefined} raw @param {Card['providerIds']} ids */
function cardIdentity(kind, raw, ids) {
  const field = kind === 'artist' ? 'musicbrainzartist' : kind === 'album' ? 'musicbrainzalbum'
    : kind === 'track' ? 'musicbrainztrack' : undefined;
  if (!field || !raw || typeof raw !== 'object') return ids;
  const values = new Set(Object.entries(raw).flatMap(([name, value]) => {
    const key = name.toLowerCase();
    return (key === field || key === 'musicbrainz') && typeof value === 'string' && value.trim()
      ? [value.trim().toLowerCase()] : [];
  }));
  if (values.size > 1) return undefined;
  const [musicbrainz] = values;
  return musicbrainz ? { ...ids, musicbrainz } : ids;
}

/**
 * Remove spoilers before serializing the result, including images used by previews and accessibility summaries.
 * @param {Row} row
 * @param {{ root: URL | string; hideSpoilers?: boolean; episodeImages?: boolean; canHide?: boolean; canDownload?: boolean; playbackAllowed?: boolean;
 *   kind?: Card['kind']; providerIds?: (raw: Row | undefined) => Card['providerIds'] }} options
 * @returns {Card | undefined}
 */
export function mediaCard(row, options) {
  // An account-wide playback restriction marks even browsable series and
  // folders as None. Keep filtering item-specific denials and placeholders.
  if (!row || (row.PlayAccess === 'None' && options.playbackAllowed !== false || row.IsPlaceHolder) &&
      !row.IsMissing && row.LocationType !== 'Virtual') return;
  const id = checkedId(row.Id), { root } = options;
  const kind = options.kind ?? (Object.hasOwn(cardKinds, row.Type) ? cardKinds[row.Type] : row.IsFolder ? 'folder' : undefined);
  if (!kind || kind === 'photo' && row.MediaType && String(row.MediaType).toLowerCase() !== 'photo') return;
  const played = row.UserData?.Played, hide = !!options.hideSpoilers && kind === 'episode' && played !== true;
  const parentThumb = image(root, row.ParentThumbItemId, 'Thumb', row.ParentThumbImageTag, 960);
  const parentBackdrop = image(root, row.ParentBackdropItemId, 'Backdrop', row.ParentBackdropImageTags?.[0], 1600);
  const wide = parentThumb ?? parentBackdrop
    ?? image(root, row.SeriesId, 'Primary', row.SeriesPrimaryImageTag, 560);
  const own = hide ? undefined : image(root, id, 'Primary', row.ImageTags?.Primary, 560);
  const backdrop = hide ? undefined : image(root, id, 'Backdrop', row.BackdropImageTags?.[0], 1600);
  const thumb = hide ? undefined : image(root, id, 'Thumb', row.ImageTags?.Thumb, 960) ?? backdrop ?? own;
  const video = ['movie', 'episode', 'video', 'trailer', 'recording'].includes(kind);
  const growing = video && isGrowingRecording(row);
  const missing = row.IsMissing === true || row.LocationType === 'Virtual';
  const activity = row.UserData?.LastPlayedDate ?? row.DatePlayed;
  const name = typeof row.Name === 'string' && row.Name.trim() ? row.Name : undefined;
  const episodeNumber = kind === 'season' ? undefined : integer(row.IndexNumber);
  const seasonNumber = integer(kind === 'season' ? row.IndexNumber : row.ParentIndexNumber);
  const childCount = kind === 'folder' ? integer(row.ChildCount) : undefined;
  if (!name && (kind !== 'episode' || episodeNumber === undefined)) return;
  const seriesId = optionalId(row.SeriesId);
  return {
    id, kind, title: name ?? 'S' + String(seasonNumber ?? 0).padStart(2, '0') + 'E' + String(episodeNumber).padStart(2, '0'),
    overview: !hide && typeof row.Overview === 'string' ? row.Overview : '',
    childCount: childCount != null && childCount >= 0 ? childCount : undefined,
    position: growing ? 0 : seconds(row.UserData?.PlaybackPositionTicks), duration: growing ? 0 : seconds(row.RunTimeTicks),
    ...kind === 'recording' && { hasVideoDetails: true, recordingInProgress: growing },
    activityAt: typeof activity === 'string' && Number.isFinite(Date.parse(activity)) ? new Date(activity).toISOString() : undefined,
    communityRating: Number.isFinite(row.CommunityRating) ? row.CommunityRating : undefined,
    dateAdded: typeof row.DateCreated === 'string' && Number.isFinite(Date.parse(row.DateCreated)) ? row.DateCreated : undefined,
    year: integer(row.ProductionYear) ?? (typeof row.PremiereDate === 'string' && /^\d{4}-/.test(row.PremiereDate) ? Number(row.PremiereDate.slice(0, 4)) : undefined),
    premiereDate: typeof row.PremiereDate === 'string' ? row.PremiereDate : undefined,
    endYear: kind === 'series' && typeof row.EndDate === 'string' && /^\d{4}-/.test(row.EndDate) ? Number(row.EndDate.slice(0, 4)) : undefined,
    versionId: optionalId(row.UserData?.MediaSourceId ?? row.MediaSourceId ?? (!video ? row.MediaSources?.[0]?.Id : undefined)),
    parentId: optionalId(row.ParentId), seriesId, seasonId: optionalId(row.SeasonId), channelId: optionalId(row.ChannelId),
    ...(kind === 'program' && typeof row.StartDate === 'string' && typeof row.EndDate === 'string'
      && [row.StartDate, row.EndDate].every(value => /(?:Z|[+-]\d\d:\d\d)$/i.test(value))
      && Date.parse(row.StartDate) < Date.parse(row.EndDate)
      && { broadcast: { startIso: new Date(row.StartDate).toISOString(), endIso: new Date(row.EndDate).toISOString() } }),
    seriesName: typeof row.SeriesName === 'string' ? row.SeriesName : undefined,
    seasonNumber, episodeNumber, episodeNumberEnd: integer(row.IndexNumberEnd),
    unplayedCount: integer(row.UserData?.UnplayedItemCount), played: !growing && typeof played === 'boolean' ? played : undefined,
    favorite: typeof row.UserData?.IsFavorite === 'boolean' ? row.UserData.IsFavorite : undefined,
    posterUrl: own ?? (kind === 'episode' ? thumb : undefined) ?? wide,
    thumbUrl: kind === 'episode' && !options.episodeImages ? wide ?? thumb : thumb ?? wide,
    backdropUrl: backdrop ?? parentBackdrop ?? parentThumb, logoUrl: hide ? undefined : image(root, id, 'Logo', row.ImageTags?.Logo, 800),
    spoilerHidden: hide, missing, providerIds: cardIdentity(kind, row.ProviderIds, options.providerIds?.(row.ProviderIds)),
    episodeOrder: kind === 'series' ? episodeOrder(row) : undefined,
    playable: options.playbackAllowed !== false && !missing && !row.IsFolder && (video || ['track', 'audiobook', 'channel'].includes(kind)),
    canDownload: !!options.canDownload && !missing && !growing && row.CanDownload === true && (video || ['track', 'audiobook', 'book'].includes(kind)),
    canSetPlayed: !missing && !growing && (video || ['series', 'season', 'track', 'audiobook'].includes(kind)), canHideFromResume: options.canHide === true,
  };
}

/** @param {Row} row */
export function isGrowingRecording(row) {
  return row.IsRecording === true || (row.Type === 'Recording' || row.Type === 'LiveTvRecording') && row.Status === 'InProgress';
}

/** @param {unknown} response @param {number} offset @param {number} limit @param {(row: Row) => Card | undefined} map @returns {Page} */
export function cardPage(response, offset, limit, map) {
  const page = record(response);
  if (!Array.isArray(page.Items)) throw new Error('response');
  const reported = integer(page.TotalRecordCount), count = page.Items.length, end = offset + count;
  // Some servers report a zero total even for a full search page. A contradictory
  // total cannot mark the last page, so fall back to the unfiltered page size.
  const total = reported !== undefined && count > 0 && reported < end ? undefined : reported;
  const entries = page.Items.flatMap(row => {
    const item = map(row);
    return item ? [item] : [];
  });
  const more = total !== undefined ? end < total : limit > 0 && count >= limit;
  return { entries, next: count && more ? end : null, total };
}

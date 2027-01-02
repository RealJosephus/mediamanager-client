// @ts-check
import { cardPage, checkedId, episodeOrder, image, isGrowingRecording, key, mediaCard, record, validId } from './presentation-cards.mjs';
import { photoLibrary } from './photos.mjs';
import { musicTrack } from './library-music.mjs';
import { readLibraryJson } from './library-read.mjs';
import { playbackSettings, readActions } from './segment-preferences.mjs';
import { atLeast, presentationMethods } from './presentation.mjs';
import { itemEditor } from './metadata-page.mjs';
import { label, placeholderSource, staticSource, trackSummaries, videoTerms } from './video-metadata.mjs';

/** @typedef {Record<string, any>} Row */
/** @typedef {import('../plugin-sdk/src/index.ts').SourceMediaCard} Card */
/** @typedef {import('../plugin-sdk/src/index.ts').SourceVideoDetail} Detail */
/** @typedef {import('../plugin-sdk/src/index.ts').SourceMediaVersion} Edition */
/** @typedef {import('../plugin-sdk/src/index.ts').SourceEpisodeEntry} Episode */
/** @typedef {import('../plugin-sdk/src/index.ts').SourceSession} Session */
/** @typedef {import('../plugin-sdk/src/index.ts').SourceMediaSegment} Segment */
/** @typedef {import('../plugin-sdk/src/index.ts').SourceTimelinePreview} Preview */

const images = { EnableImages: 'true', EnableImageTypes: 'Primary,Thumb,Backdrop,Logo', ImageTypeLimit: '1', EnableUserData: 'true' };
const pageSize = 40;

export { episodeOrder };

/** @param {unknown} value @returns {Row[]} */
function list(value) {
  if (!Array.isArray(value)) throw new Error('response');
  return value.map(record);
}
/** @param {unknown} value */
function count(value) { return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined; }
/** @param {unknown} value */
function ticks(value) { return count(typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value); }

/** Only the negotiated edition can choose an account default. The container's
 * IsDefault bit is not the viewer's saved selection.
 * @param {Row} source @param {Row[]} streams @param {readonly number[]} indices @param {number | undefined} requested */
export function subtitlePlan(source, streams, indices, requested) {
  const available = new Set(indices);
  const subtitleTracks = streams.flatMap(stream => {
    const index = count(stream.Index);
    if (stream.Type !== 'Subtitle' || index === undefined || !available.delete(index)) return [];
    const title = label(stream.Title) ?? label(stream.DisplayTitle);
    return title ? [{ index, title }] : [];
  });
  const preferred = requested ?? source.DefaultSubtitleStreamIndex ?? (indices.length ? -1 : undefined);
  const selected = preferred === -1 || count(preferred) !== undefined && indices.includes(preferred);
  return { subtitleTracks, ...(selected && { subtitleIndex: /** @type {number} */ (preferred) }) };
}

/** @param {Row} row @returns {Pick<Edition, 'tracks' | 'videoCodec' | 'width' | 'height' | 'dynamicRange'>} */
function summary(row) {
  if (!Array.isArray(row.MediaStreams)) return {};
  const streams = list(row.MediaStreams), video = streams.find(stream => stream.Type === 'Video');
  const tracks = trackSummaries(row, streams);
  return { tracks, videoCodec: label(video?.Codec), width: count(video?.Width), height: count(video?.Height),
    dynamicRange: label(video?.VideoRangeType) ?? label(video?.VideoRange) };
}

/** @param {Row} row @param {Card} card @param {URL | string} root @returns {import('../plugin-sdk/src/index.ts').SourceVideoMetadata} */
function metadata(row, card, root) {
  const people = Array.isArray(row.People) && !card.spoilerHidden ? list(row.People).flatMap(person =>
    validId(person.Id) && label(person.Name) ? [{ id: person.Id, name: String(person.Name), role: label(person.Role) ?? label(person.Type),
      imageUrl: image(root, person.Id, 'Primary', person.PrimaryImageTag ?? person.ImageTags?.Primary, 320) }] : []) : [];
  const remoteTrailers = !card.spoilerHidden && Array.isArray(row.RemoteTrailers) ? list(row.RemoteTrailers).flatMap(entry => {
    try {
      const url = new URL(entry.Url);
      if (url.protocol === 'https:' && !url.username && !url.password) return [{ url: url.href, title: label(entry.Name) }];
    } catch { /* Invalid external trailer. */ }
    return [];
  }) : [];
  const parentLogo = card.kind === 'episode' && !card.spoilerHidden && row.ParentLogoImageTag
    ? image(root, row.ParentLogoItemId ?? card.seriesId, 'Logo', row.ParentLogoImageTag, 800) : undefined;
  return { posterUrl: card.posterUrl, thumbUrl: card.thumbUrl, backdropUrl: card.backdropUrl, logoUrl: card.logoUrl ?? parentLogo,
    spoilerHidden: card.spoilerHidden, missing: card.missing, contentRating: label(row.OfficialRating),
    communityRating: Number.isFinite(row.CommunityRating) ? row.CommunityRating : undefined,
    ...videoTerms(row.GenreItems, row.Studios, validId, row.Genres),
    featureCount: count(row.SpecialFeatureCount), trailerCount: count(row.LocalTrailerCount), people, remoteTrailers };
}

/** Preserve a server's existing placement and add only absent, explicitly scheduled specials.
 * @param {Row[]} episodes @param {Row[]} specials @param {number} season */
export function insertSpecials(episodes, specials, season) {
  const ids = new Set(episodes.map(row => key(row.Id)));
  const ordered = [...episodes];
  if (season <= 0) return ordered;
  for (const row of specials) {
    if (row.ParentIndexNumber !== 0 || ids.has(key(row.Id))) continue;
    if (row.AirsBeforeSeasonNumber === season) {
      const before = count(row.AirsBeforeEpisodeNumber);
      const index = ordered.findIndex(ep => ep.ParentIndexNumber !== 0 && (before === undefined || ep.IndexNumber >= before));
      ordered.splice(index < 0 ? ordered.length : index, 0, row);
    } else if (row.AirsAfterSeasonNumber === season || row.AiredDuringSeason === season) ordered.push(row);
    else continue;
    ids.add(key(row.Id));
  }
  return ordered;
}

/**
 * Keep the selected account's presentation and the old library entry points on one mapping path.
 * @param {Parameters<typeof presentationMethods>[0] & {
 *   loginPolicy?: Row;
 *   token(): string;
 *   isId(id: string): boolean;
 *   isSourceId?(id: string): boolean;
 *   downloadKey?(file: string, source: string): string;
 *   originalDuration?(itemId: string, versionId: string): Promise<number | undefined>;
 *   preferItemSource?: boolean;
 *   chapters(entries: unknown, duration: number): import('../plugin-sdk/src/index.ts').SourceChapter[];
 *   spatial(source?: Row, item?: Row): Pick<Detail, 'spatialVideo' | 'protectedContent'>;
 *   segments(entries: unknown, duration: number): Segment[] | undefined;
 *   preview(data: unknown, id: string, version: string, root: string, token: string): Preview | undefined;
 * }} options
 */
export function videoLibrary(options) {
  const { root, userId, variant, native, request, providerIds, isId } = options;
  const items = 'Users/' + encodeURIComponent(userId) + '/Items';
  /** @type {import('../plugin-sdk/src/index.ts').SourcePresentation | undefined} */
  let model;
  /** @type {Row} */
  let config = {};
  /** @type {Row} */
  let policy = options.loginPolicy ?? {};
  /** @type {string | undefined} */
  let editorLocale;
  /** @type {Map<string, Row[]>} */
  const seasons = new Map();
  /** @type {import('../plugin-sdk/src/index.ts').SourceSeriesDetail['missingEpisodeScope']} */
  let missingEpisodeScope = native ? 'series-and-season' : undefined;
  const presentation = presentationMethods({ ...options, onModel(next, settings, access, locale, version) {
    options.onModel?.(next, settings, access, locale, version);
    missingEpisodeScope = native || (variant ? atLeast(version, '4.8.0.60') : settings.DisplayMissingEpisodes === true)
      ? 'series-and-season' : variant && atLeast(version, '4.8.0.59') ? 'series' : undefined;
    model = next; config = settings; policy = access; editorLocale = locale; seasons.clear();
  } });
  /** @param {string} path @param {AbortSignal} [signal] @param {boolean} [listing] */
  async function get(path, signal, listing = false) {
    const session = model;
    const token = listing ? options.token() : undefined;
    const value = await readLibraryJson(request, path, signal);
    if (listing && token !== options.token()) throw new Error('configuration-changed');
    // The Library button is usable while Home is still loading preferences.
    // If the first model arrived during this independent GET, discard the
    // pre-model page and fetch it once using the now-established policy.
    // Never replay changes, an expired login or a revision-bound read.
    if (listing && !session && model && token && !signal?.aborted) {
      const current = model;
      const refreshed = await readLibraryJson(request, path, signal);
      if (current !== model || token !== options.token()) throw new Error('configuration-changed');
      return refreshed;
    }
    if (model !== session) throw new Error('configuration-changed');
    return value;
  }
  /** @param {string} id */
  function pathId(id) {
    if (!isId(checkedId(id))) throw new Error('response');
    return encodeURIComponent(id);
  }

  /** @param {string} id @param {Row} source @param {Row | undefined} row @param {number} duration */
  async function selectedSegments(id, source, row, duration) {
    if (variant) return options.segments(source.Chapters ?? row?.Chapters, duration);
    if (!isId(id) || !(source.HasSegments === true || source.HasSegments === undefined && row?.HasSegments === true)) return;
    try {
      const response = await get('MediaSegments/' + pathId(id));
      // Some old providers omit ItemId. Explicit ids must match the selected edition.
      if (Array.isArray(response?.Items) && response.Items.some((/** @type {Row} */ item) =>
        item?.ItemId != null && (typeof item.ItemId !== 'string' || key(item.ItemId) !== key(id)))) return;
      return options.segments(response, duration);
    } catch (reason) { optional(reason); }
  }

  /** @param {Row} source @param {number} [trackDurationMs] */
  async function audioTimeline(source, trackDurationMs) {
    if (!isId(source.Id)) return;
    const duration = (ticks(source.RunTimeTicks) || (trackDurationMs ?? 0) * 10000) / 10000000;
    let row;
    if (variant && source.HasSegments === true && !source.Chapters) {
      try {
        row = await get(items + '/' + pathId(source.Id));
        if (typeof row?.Id !== 'string' || key(row.Id) !== key(source.Id)) return;
      } catch (reason) { optional(reason); return; }
    }
    const segments = await selectedSegments(source.Id, source, row, duration);
    if (!segments?.length) return;
    const { introSkip, outroSkip, recapSkip, previewSkip, commercialSkip } =
      model?.settings ?? await readActions(config, variant, options.deviceStorage);
    return { segments, segmentSettings: { introSkip, outroSkip, recapSkip, previewSkip, commercialSkip } };
  }
  /** @param {Row} row @param {boolean} [reveal] @param {boolean} [inResume] */
  function card(row, reveal = false, inResume = false) {
    const value = mediaCard(row, { root, providerIds,
      canDownload: options.loginPolicy?.EnableContentDownloading !== false && policy.EnableContentDownloading !== false,
      playbackAllowed: options.loginPolicy?.EnableMediaPlayback !== false && policy.EnableMediaPlayback !== false,
      canHide: variant && inResume, hideSpoilers: !reveal && model?.settings.hideSpoilers,
      episodeImages: !inResume || model?.settings.useEpisodeImages === true });
    if (!value || value.missing && model?.library.hideMissingEpisodes) return;
    if (model && !value.missing) Object.assign(value, itemEditor(row, policy, variant, editorLocale));
    return value;
  }
  /** @param {Card} value @param {string} [seriesId] @param {string} [seasonId] @returns {Episode} */
  function episode(value, seriesId, seasonId) {
    return { ...value, seriesName: value.seriesName ?? '', seriesId: value.seriesId ?? seriesId, seasonId: value.seasonId ?? seasonId };
  }
  /** @param {number} offset @param {AbortSignal} [signal] */
  async function resume(offset, signal) {
    const query = new URLSearchParams({ UserId: userId, MediaTypes: 'Video', Fields: 'ProviderIds,Overview,CanDownload', ...images,
      EnableTotalRecordCount: 'true', StartIndex: String(offset), Limit: String(pageSize) });
    return cardPage(await get(items + '/Resume?' + query, signal, true), offset, pageSize, row => card(row, false, true));
  }
  /** @param {'Movie' | 'Series'} type @param {string} search @param {number} offset @param {AbortSignal} [signal] */
  async function browse(type, search, offset, signal) {
    const query = new URLSearchParams({
      IncludeItemTypes: type, Recursive: 'true', Fields: 'ProviderIds,Overview,CanDownload,ProductionYear,PremiereDate,EndDate',
      [variant ? 'GroupItemsIntoCollections' : 'CollapseBoxSetItems']: 'false',
      EnableUserData: 'true', EnableImages: 'true', EnableImageTypes: 'Primary', ImageTypeLimit: '1',
      EnableTotalRecordCount: 'true', SortBy: 'PremiereDate,SortName', SortOrder: 'Descending,Ascending',
      StartIndex: String(offset), Limit: String(pageSize),
    });
    if (search.trim()) query.set('SearchTerm', search.trim());
    const result = await get(items + '?' + query, signal, true);
    const count = result?.Items?.length, reported = result?.TotalRecordCount;
    if (!Number.isSafeInteger(reported) || reported < 0 || !Array.isArray(result.Items) || count > pageSize ||
      result.StartIndex != null && result.StartIndex !== offset || !Number.isSafeInteger(offset + count) ||
      (!count && offset < reported) || (count && reported > 0 && offset + count > reported)) throw new Error('response');
    const { entries, next, total } = cardPage(result, offset, pageSize, row => {
      if (!row || !isId(row.Id) || typeof row.Name !== 'string' || (native && row.Type !== type)) throw new Error('response');
      // Some servers include a collection or a virtual item in a typed
      // search. Advance over it without indexing it as a playable edition.
      if (row.Type && row.Type !== type) return;
      const item = card(row.Type ? row : { ...row, Type: type });
      if (!item?.missing) return item;
    });
    // A server reporting zero on every page needs one last empty request
    // after an exact multiple of the page size. Its total is still unknown.
    return { entries, next, ...total !== undefined && (offset === 0 || total > 0) && { total } };
  }
  /** @param {string} search @param {number} offset @param {boolean} [resumeOnly] @param {string} [_locale]
   * @param {import('../plugin-sdk/src/index.ts').SourceDiscoveryOrder} [_order] @param {AbortSignal} [signal] */
  function browseMovies(search, offset, resumeOnly = false, _locale, _order, signal) {
    return resumeOnly ? resume(offset, signal) : browse('Movie', search, offset, signal);
  }
  /** @param {string} search @param {number} offset @param {string} [_locale]
   * @param {import('../plugin-sdk/src/index.ts').SourceDiscoveryOrder} [_order] @param {AbortSignal} [signal] */
  function browseSeries(search, offset, _locale, _order, signal) {
    return browse('Series', search, offset, signal);
  }
  /** @type {NonNullable<Session['searchSyncItems']>} */
  async function searchSyncItems(term, offset, seriesId) {
    if (!Number.isSafeInteger(offset) || offset < 0 || !seriesId && !term.trim()) throw new Error('request');
    const query = new URLSearchParams({ UserId: userId, EnableTotalRecordCount: 'true', EnableUserData: 'true',
      EnableImages: 'false', IsMissing: 'false', StartIndex: String(offset), Limit: String(pageSize) });
    if (!seriesId) {
      query.set('Recursive', 'true');
      query.set('SearchTerm', term.trim());
      query.set('IncludeItemTypes', 'Movie,Series,Episode');
    }
    const path = seriesId ? 'Shows/' + pathId(seriesId) + '/Episodes' : items;
    return cardPage(await get(path + '?' + query), offset, pageSize, row => {
      const value = card(row);
      if (!value || !isId(value.id) || value.missing || row.IsPlaceHolder || row.IsPlaceholder) return;
      if (seriesId && (value.kind !== 'episode' || value.seriesId && key(value.seriesId) !== key(seriesId))) return;
      if (value.kind === 'series' || value.playable && (value.kind === 'movie' || value.kind === 'episode')) return value;
    });
  }
  /** @type {NonNullable<Session['nextUp']>} */
  async function nextUp(offset, signal) {
    const query = new URLSearchParams({ UserId: userId, ...images, Fields: 'Overview,ProviderIds,CanDownload',
      EnableTotalRecordCount: 'true', StartIndex: String(offset), Limit: String(pageSize) });
    // The full library includes older series, even when the home shelf has a date cutoff.
    if (variant) query.set('LegacyNextUp', 'true');
    else if (model?.settings.enableRewatching !== undefined) query.set('EnableRewatching', String(model.settings.enableRewatching));
    const page = cardPage(await get('Shows/NextUp?' + query, signal), offset, pageSize, row => card(row, false, true));
    signal?.throwIfAborted();
    return { ...page, entries: page.entries.map(entry => episode(entry)) };
  }
  /** @type {NonNullable<Session['seriesSeasons']>} */
  async function seriesSeasons(seriesId, signal) {
    const id = pathId(seriesId), query = new URLSearchParams({ UserId: userId, ...images, Fields: 'ChildCount,RecursiveItemCount,Overview,ProductionYear,PremiereDate' });
    const [show, result] = await Promise.all([get(items + '/' + id, signal), get('Shows/' + id + '/Seasons?' + query, signal)]);
    signal?.throwIfAborted();
    const value = card(show);
    if (!value || value.kind !== 'series' || key(value.id) !== key(seriesId)) throw new Error('response');
    const all = list(result.Items);
    seasons.set(seriesId, all);
    return { ...value, ...metadata(show, value, root), display: model?.library.seriesDisplay, episodeOrder: episodeOrder(show),
      missingEpisodeScope, episodeCount: count(show.RecursiveItemCount), seasons: all.flatMap(row => {
        const item = card({ ...row, Type: 'Season' });
        return item ? [{ ...item, name: item.title, number: count(row.IndexNumber),
          canSetPlayed: item.canSetPlayed === true && row.Type === 'Season' && isId(item.id) && key(item.id) !== key(seriesId)
            && (row.SeriesId == null || key(row.SeriesId) === key(seriesId)),
          episodeCount: count(row.RecursiveItemCount) ?? count(row.ChildCount) }] : [];
      }) };
  }
  /** @type {NonNullable<Session['missingEpisodes']>} */
  async function missingEpisodes(seriesId, { seasonId, includeSpecials, includeUnaired, offset }, signal) {
    if (!missingEpisodeScope || seasonId !== undefined && missingEpisodeScope !== 'series-and-season') throw Error('unsupported');
    const id = pathId(seriesId);
    if (seasonId !== undefined) pathId(seasonId);
    if (count(offset) === undefined || typeof includeSpecials !== 'boolean' || typeof includeUnaired !== 'boolean') throw Error('request');
    const report = native || variant;
    const params = new URLSearchParams({ UserId: userId, ...images, Fields: 'Overview',
      EnableTotalRecordCount: 'true', Limit: String(pageSize), StartIndex: String(offset) });
    if (report) {
      params.set('ParentId', seasonId ?? seriesId);
      params.set('IncludeSpecials', String(includeSpecials));
      params.set('IncludeUnaired', String(includeUnaired));
    } else {
      // The recursive series folder query explicitly removes virtual items.
      if (seasonId) params.set('SeasonId', seasonId);
      params.set('IsMissing', 'true');
    }
    const endpoint = native ? 'emby/Shows/Missing' : variant ? 'Shows/Missing' : 'Shows/' + id + '/Episodes';
    const page = await get(endpoint + '?' + params, signal);
    signal?.throwIfAborted();
    const rows = list(page.Items), total = count(page.TotalRecordCount), end = offset + rows.length;
    if (page.StartIndex != null && page.StartIndex !== offset || !Number.isSafeInteger(end) || rows.length > pageSize
      || !rows.length && total !== undefined && offset < total) throw Error('response');
    const entries = rows.flatMap(row => {
      if (row.Type != null && row.Type !== 'Episode' || !report && row.LocationType !== 'Virtual' && row.IsMissing !== true)
        throw Error('response');
      const seasonNumber = count(row.ParentIndexNumber), episodeNumber = count(row.IndexNumber);
      if (seasonNumber === 0 && !includeSpecials) return [];
      const title = typeof row.Name === 'string' && row.Name.trim() ? row.Name : undefined;
      if (!title && episodeNumber === undefined) throw Error('response');
      const premiereDate = typeof row.PremiereDate === 'string' && Number.isFinite(Date.parse(row.PremiereDate)) ? row.PremiereDate : undefined;
      if (!report && !includeUnaired && (row.IsUnaired === true || premiereDate && Date.parse(premiereDate) >= Date.now())) return [];
      const spoilerHidden = !!model?.settings.hideSpoilers && row.UserData?.Played !== true;
      return [{ title: spoilerHidden ? undefined : title, seasonNumber, episodeNumber, episodeNumberEnd: count(row.IndexNumberEnd), premiereDate, spoilerHidden,
        overview: !spoilerHidden && typeof row.Overview === 'string' ? row.Overview : undefined,
        thumbUrl: spoilerHidden ? undefined : image(root, row.Id, 'Primary', row.ImageTags?.Primary, 560) ??
          image(root, row.Id, 'Thumb', row.ImageTags?.Thumb, 560) ?? image(root, row.Id, 'Backdrop', row.BackdropImageTags?.[0], 560) }];
    });
    // The offset belongs to the source page, including any locally hidden specials.
    return { entries, next: (total !== undefined && total >= end ? end < total : rows.length === pageSize) ? end : null };
  }

  /** @type {NonNullable<Session['seasonEpisodes']>} */
  async function seasonEpisodes(seriesId, seasonId, _language, signal) {
    const id = pathId(seriesId), query = new URLSearchParams({ UserId: userId, ...images, Fields: 'Overview,ProviderIds,CanDownload' });
    if (seasonId) { pathId(seasonId); query.set('SeasonId', seasonId); }
    if (model?.library.hideMissingEpisodes) query.set('IsMissing', 'false');
    const url = 'Shows/' + id + '/Episodes?';
    let rows = list((await get(url + query, signal)).Items);
    const all = seasons.get(seriesId) ?? [];
    const number = count(all.find(row => key(row.Id) === key(seasonId))?.IndexNumber) ??
      count(rows.find(row => row.ParentIndexNumber !== 0)?.ParentIndexNumber);
    if (seasonId && number === 0) rows.sort((a, b) => String(a.Name).localeCompare(String(b.Name)));
    const extras = all.find(row => row.IndexNumber === 0);
    if (model?.library.inlineSpecials && seasonId && number && extras) {
      query.set('SeasonId', checkedId(extras.Id));
      try { rows = insertSpecials(rows, list((await get(url + query, signal)).Items), number); }
      catch (reason) { signal?.throwIfAborted(); optional(reason); }
    }
    return rows.flatMap(row => {
      const item = card({ ...row, Type: 'Episode' });
      return item ? [episode(item, seriesId, seasonId)] : [];
    });
  }

  /** @type {NonNullable<Session['details']>} */
  async function details(itemId, selectedVersionId, revealSpoilers = false, signal) {
    const item = record(await get(items + '/' + pathId(itemId), signal));
    return videoDetail(item, itemId, selectedVersionId, revealSpoilers);
  }

  /** @type {NonNullable<Session['receiverPreview']>} */
  async function receiverPreview(itemId, signal) {
    const item = record(await get(items + '/' + pathId(itemId), signal));
    const value = card(item);
    if (!value || key(value.id) !== key(itemId)) throw Error('forbidden');
    return { ...value, id: itemId };
  }

  /** @type {NonNullable<Session['receiverMedia']>} */
  async function receiverMedia(itemId, versionId) {
    const item = record(await get(items + '/' + pathId(itemId)));
    const value = card(item);
    if (!value?.playable || item.PlayAccess === 'None' || key(value.id) !== key(itemId)) throw Error('forbidden');
    if (value.kind !== 'track' && value.kind !== 'audiobook') {
      return { kind: 'video', movie: await videoDetail(item, itemId, versionId) };
    }
    if (versionId !== undefined && (!validId(versionId) || !(options.isSourceId ?? isId)(versionId) ||
      Array.isArray(item.MediaSources) && item.MediaSources.length && !item.MediaSources.some(
        (/** @type {Row} */ row) => validId(row?.Id) && key(row.Id) === key(versionId) && staticSource(row)))) {
      throw Error('version-unavailable');
    }
    const track = musicTrack({ ...item, Id: itemId, Name: value.title, Type: item.Type });
    const book = value.kind === 'audiobook' || (variant && item.SupportsResume === true);
    return { kind: 'audio', versionId, track: { ...track, posterUrl: value.posterUrl,
      ...book && { isAudiobook: true, chapters: options.chapters(item.Chapters, track.duration) } } };
  }

  /** @param {Row} item */
  function editions(item) {
    if (item.MediaSources != null && !Array.isArray(item.MediaSources)) throw Error('response');
    const raw = Array.isArray(item.MediaSources) ? list(item.MediaSources) : [];
    const seen = new Set();
    const listed = new Set(), ambiguous = new Set();
    for (const row of raw) {
      const id = key(row.Id);
      if (listed.has(id)) ambiguous.add(id);
      listed.add(id);
    }
    const isSourceId = options.isSourceId ?? isId;
    const sources = raw.filter(source => {
      if (!validId(source.Id) || !isSourceId(source.Id) || seen.has(key(source.Id)) || placeholderSource(source)) return false;
      seen.add(key(source.Id));
      return true;
    });
    const unlisted = !sources.length;
    if (unlisted) sources.push({ Id: item.Id, Name: item.Name, Container: item.Container });
    const main = sources.find(source => key(source.Id) === key(item.Id))
      ?? sources.find(source => key(source.ItemId) === key(item.Id))
      ?? (sources.length === 1 && !validId(sources[0]?.ItemId) && (variant || !isId(sources[0]?.Id)) ? sources[0] : undefined);
    return { sources, main, ambiguous, unlisted, placeholderOnly: unlisted && raw.length > 0 };
  }

  /** @param {Row} item @param {Row} source */
  function backingId(item, source) {
    return validId(source.ItemId) && isId(source.ItemId) && key(source.ItemId) !== key(item.Id) ? source.ItemId : checkedId(source.Id);
  }

  /** @param {Row} item */
  function stable(item) {
    return !item.IsFolder && !item.IsMissing && item.LocationType !== 'Virtual' && !isGrowingRecording(item) && staticSource(item);
  }

  /** @param {Row} item @param {ReturnType<typeof editions>} inventory @param {Row} source
   * @param {{signal?: AbortSignal}} [transfer] */
  async function editionFile(item, inventory, source, transfer) {
    const own = source === inventory.main, id = checkedId(source.Id);
    const backing = backingId(item, source);
    /** @type {Row | undefined} */
    let row = own ? item : undefined;
    if (!own && key(backing) !== key(item.Id) && isId(backing)) {
      try {
        const result = record(await get(items + '/' + pathId(backing), transfer?.signal));
        if (key(result.Id) === key(backing) && (result.PlayAccess !== 'None' || policy.EnableMediaPlayback === false)) row = result;
        else if (transfer) throw Error('forbidden');
      } catch (reason) {
        if (reason instanceof Error && ['unauthorized', 'configuration-changed'].includes(reason.message)) throw reason;
        // An opaque stream may have no independent catalog item. Only a
        // confirmed absence permits the explicit parent binding below.
        if (transfer && /** @type {{status?: number}} */ (reason)?.status !== 404) throw reason;
      }
    }
    const file = row && (key(row.Id) === key(id) || key(row.Id) === key(source.ItemId)) ? row
      : options.downloadKey && (own || key(source.ItemId) === key(item.Id)) ? item : undefined;
    const spatial = options.spatial(source, row ?? file ?? (inventory.sources.length === 1 ? item : undefined));
    const binding = source.ItemId == null || validId(source.ItemId) && isId(source.ItemId)
      && (key(source.ItemId) === key(item.Id) || key(source.ItemId) === key(file?.Id));
    const original = binding && !inventory.placeholderOnly && !inventory.ambiguous.has(key(id))
      && stable(item) && stable(source) && source.CanDownload !== false;
    const downloadId = original && !spatial.protectedContent && file?.CanDownload === true && stable(file) && isId(file.Id)
      && options.loginPolicy?.EnableContentDownloading !== false && policy.EnableContentDownloading !== false
      ? options.downloadKey?.(file.Id, id) ?? file.Id : undefined;
    return { id, row, spatial, downloadId };
  }

  // Re-read just the selected item and its backing file. A retry must not
  // run media probes, read other editions, or negotiate a playback session.
  /** @param {string} itemId @param {string} file @param {string} versionId
   * @param {string} [mediaSourceId] @param {AbortSignal} [signal] @returns {Promise<void>} */
  async function verifyOriginal(itemId, file, versionId, mediaSourceId, signal) {
    if (mediaSourceId !== undefined && (!validId(mediaSourceId) || !(options.isSourceId ?? isId)(mediaSourceId))) throw Error('forbidden');
    const item = record(await get(items + '/' + pathId(itemId), signal));
    const value = card(item);
    if (!value || key(value.id) !== key(itemId) || !stable(item) ||
        !['movie', 'episode', 'recording', 'video', 'trailer'].includes(value.kind)) throw Error('forbidden');
    const inventory = editions(item);
    const selected = inventory.sources.filter(source => {
      if (mediaSourceId !== undefined && key(source.Id) !== key(mediaSourceId)) return false;
      const backing = source === inventory.main ? item.Id : backingId(item, source);
      return key(backing) === key(file) || !!options.downloadKey && key(source.ItemId) === key(item.Id) && key(file) === key(item.Id);
    });
    const source = selected[0];
    if (!source || selected.length !== 1 || inventory.ambiguous.has(key(source.Id)) || !stable(source)) throw Error('forbidden');
    const { downloadId } = await editionFile(item, inventory, source, { signal });
    if (!downloadId || key(downloadId) !== key(versionId)) throw Error('forbidden');
  }

  /** @param {Row} item @param {string} itemId @param {string} [selectedVersionId]
   * @param {boolean} [revealSpoilers] @returns {Promise<Detail>} */
  async function videoDetail(item, itemId, selectedVersionId, revealSpoilers = false) {
    const value = card(item, revealSpoilers);
    if (!value || key(value.id) !== key(itemId) || !['movie', 'episode', 'recording', 'video', 'trailer'].includes(value.kind))
      throw new Error(item.PlayAccess === 'None' ? 'forbidden' : 'response');
    const growing = isGrowingRecording(item);
    const inventory = editions(item);
    const { sources, main, unlisted } = inventory;
    // Older Emby servers can list an additional file before inspecting it.
    // The read-only media info endpoint can have a duration absent from the
    // catalog. Keep the original edition, permissions and URLs authoritative.
    /** @param {Row} source */
    const needsRuntime = source => !ticks(source.RunTimeTicks) && ticks(source.Size) === 0 && staticSource(source);
    if (variant && !unlisted && !growing && value.playable && !ticks(item.RunTimeTicks) && sources.some(needsRuntime)) {
      try {
        const info = record(await get('Items/' + pathId(itemId) + '/PlaybackInfo?' + new URLSearchParams({ UserId: userId })));
        const probed = !info.ErrorCode && Array.isArray(info.MediaSources) ? list(info.MediaSources) : [];
        for (const source of sources) {
          if (!needsRuntime(source)) continue;
          const matches = probed.filter(candidate => candidate.Id === source.Id);
          const inspected = matches[0];
          if (matches.length !== 1 || !inspected || !staticSource(inspected) ||
            inspected.ItemId && inspected.ItemId !== (source.ItemId || itemId) ||
            source.ETag && inspected.ETag && source.ETag !== inspected.ETag) continue;
          const runtime = ticks(inspected.RunTimeTicks);
          if (runtime) source.RunTimeTicks = runtime;
        }
      } catch (reason) {
        if (reason instanceof Error && reason.message === 'forbidden') throw reason;
        optional(reason);
      }
    }
    const candidates = await Promise.all(sources.map(async source => {
      const { id, row, spatial, downloadId } = await editionFile(item, inventory, source);
      const position = growing ? 0 : ticks(source.UserData?.PlaybackPositionTicks ?? row?.UserData?.PlaybackPositionTicks);
      const partCount = growing ? undefined : count(source.PartCount ?? row?.PartCount);
      // The title can describe an entire stack. Playback, progress and
      // downloads advance by one physical source at a time.
      const fileTicks = ticks(source.RunTimeTicks);
      const duration = growing ? 0 : ((partCount && partCount > 1 && fileTicks) || ticks(row?.RunTimeTicks) || fileTicks || 0) / 10000000;
      const streams = Array.isArray(source.MediaStreams) && source.MediaStreams.length ? source : row ?? source;
      /** @type {Edition} */
      const version = { id, name: value.spoilerHidden ? value.title : label(source.Name) ?? value.title, duration, position: (position ?? 0) / 10000000,
        positionKnown: position !== undefined, downloadable: downloadId !== undefined,
        ...(downloadId !== undefined && downloadId !== id && { downloadId }),
        chapters: growing ? [] : options.chapters(source.Chapters ?? row?.Chapters, duration)
          .map(chapter => value.spoilerHidden ? { start: chapter.start, title: '' } : chapter), container: label(source.Container ?? row?.Container),
        bitrate: count(source.Bitrate), partCount, ...summary(streams) };
      return { source, row, version, spatial };
    }));
    const wanted = selectedVersionId ?? item.UserData?.MediaSourceId ?? item.MediaSourceId;
    const selected = candidates.find(entry => key(entry.version.id) === key(wanted));
    if (selectedVersionId && !selected) throw new Error('version-unavailable');
    const active = selected ?? (options.preferItemSource ? candidates.find(entry => key(entry.version.id) === key(itemId)) : undefined)
      ?? candidates[0];
    if (!active) throw new Error('unsupported');
    const { source, row, version, spatial } = active;
    if (options.originalDuration && value.playable && !spatial.protectedContent && !growing && !version.duration &&
      version.downloadable && needsRuntime(source) && (!source.Protocol || source.Protocol === 'File') && !source.IsRemote) {
      const session = model, token = options.token();
      try {
        const measured = await options.originalDuration(itemId, version.downloadId ?? version.id);
        if (measured) version.duration = measured;
      } catch (reason) {
        if (reason instanceof Error && reason.message === 'forbidden') throw reason;
        optional(reason);
      }
      if (token !== options.token() || session !== model) throw Error('configuration-changed');
    }
    if (value.metadataPage && source !== main) {
      delete value.metadataPage;
      delete value.metadataPageLabel;
      if (row) Object.assign(value, itemEditor(row, policy, variant, editorLocale));
    }
    const { id, position, positionKnown, duration, chapters } = version;
    const segments = growing ? undefined : await selectedSegments(row?.Id ?? id, source, row, duration);
    let timelinePreview;
    if (!growing && !value.spoilerHidden && variant && (source.HasThumbnailSet || row?.HasThumbnailSet)) {
      try {
        const query = new URLSearchParams({ MediaSourceId: id, Width: '320' });
        const data = await get('Items/' + pathId(value.id) + '/ThumbnailSet?' + query);
        timelinePreview = options.preview(data, value.id, id, String(root), options.token());
      } catch (reason) { optional(reason); }
    } else if (!growing && !value.spoilerHidden && !variant) timelinePreview = options.preview(row?.Trickplay ?? item.Trickplay, value.id, id, String(root), options.token());
    return { ...value, ...metadata(item, value, root), ...spatial,
      type: value.kind === 'episode' ? 'episode' : 'movie', versionId: id, duration, position, positionKnown,
      ...((value.kind === 'trailer' || value.kind === 'video' && item.ExtraType != null) && { isSupplement: true }),
      ...(row && (source !== main || key(row.Id) !== key(id)) && { versionItemId: row.Id }),
      ...(growing && { growingRecording: true, played: undefined }),
      ...((growing ? unlisted || selectedVersionId === undefined : unlisted && selectedVersionId === undefined)
        && { versionIdIsPlaceholder: true }),
      chapters, segments, timelinePreview, playbackSettings: playbackSettings(model?.settings), versions: candidates.map(entry => entry === active && segments
        ? { ...entry.version, segments } : entry.version) };
  }

  /** @type {NonNullable<Session['videoExtras']>} */
  async function videoExtras(itemId, kind, offset = 0, filter, signal) {
    const id = pathId(itemId);
    if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('response');
    const params = new URLSearchParams({ UserId: userId, ...images });
    const accountItem = items + '/' + id, path = 'Items/' + id;
    let data;
    switch (kind) {
      case 'parts': {
        const page = await get('Videos/' + id + '/AdditionalParts?' + params, signal);
        data = list(page.Items);
        if (page.StartIndex != null && page.StartIndex !== 0 ||
            new Set(data.map(row => key(row.Id))).size !== data.length ||
            page.TotalRecordCount != null && page.TotalRecordCount !== data.length ||
            data.some(row => !validId(row.Id) || !isId(row.Id) || key(row.Id) === key(itemId) ||
              !['Movie', 'Video', 'Episode'].includes(row.Type))) throw new Error('parts-incomplete');
        break;
      }
      case 'intros': data = list((await get(accountItem + '/Intros?' + params, signal)).Items); break;
      case 'features': data = list(await get(accountItem + '/SpecialFeatures?' + params, signal)); break;
      case 'trailers': data = list(await get(accountItem + '/LocalTrailers?' + params, signal)); break;
      case 'themes': {
        params.set('InheritFromParent', 'true');
        const result = await get(path + '/ThemeMedia?' + params, signal);
        data = [...list(result.ThemeVideosResult?.Items ?? []), ...list(result.ThemeSongsResult?.Items ?? [])];
        break;
      }
      case 'studio':
      case 'genre':
      case 'filmography':
      case 'similar': {
        params.set('Fields', 'ProviderIds,Overview,CanDownload');
        params.set('Limit', String(pageSize));
        if (kind !== 'similar') {
          params.set('Recursive', 'true'); params.set('StartIndex', String(offset));
          params.set('EnableTotalRecordCount', 'true');
          if (kind !== 'filmography') {
            if (!filter || typeof filter !== 'object' || !('name' in filter) || !label(filter.name)) throw new Error('request');
            if (filter.id) params.set(kind === 'studio' ? 'StudioIds' : 'GenreIds', checkedId(filter.id));
            else params.set(kind === 'studio' ? 'Studios' : 'Genres', filter.name);
          } else params.set('PersonIds', itemId);
          if (typeof filter === 'object' && 'seriesId' in filter) {
            const { seriesId } = filter;
            if (!validId(seriesId)) throw new Error('request');
            params.set('ParentId', seriesId);
            params.set('IncludeItemTypes', 'Episode');
            params.set('SortBy', 'ParentIndexNumber,IndexNumber');
            params.set('SortOrder', 'Ascending');
            const credits = await get(items + '?' + params, signal);
            return cardPage(credits, offset, pageSize, row => {
              const value = card(row);
              return value?.kind === 'episode' && (!value.seriesId || key(value.seriesId) === key(seriesId)) ? value : undefined;
            });
          }
          const domain = typeof filter === 'object' ? filter.domain : filter;
          params.set(variant ? 'GroupItemsIntoCollections' : 'CollapseBoxSetItems', 'false');
          params.set('IncludeItemTypes', domain === 'movie' ? 'Movie' : domain === 'series' ? 'Series' : 'Movie,Series');
          params.set('Fields', 'ProductionYear,PremiereDate,EndDate,CanDownload');
          params.set('SortBy', 'PremiereDate,SortName');
          params.set('SortOrder', 'Descending,Ascending');
          const [credits, profile] = await Promise.all([
            get(items + '?' + params, signal),
            kind === 'filmography' && offset === 0 && domain !== 'series' ? get(accountItem, signal).catch(optional) : undefined,
          ]);
          signal?.throwIfAborted();
          const page = cardPage(credits, offset, pageSize, row => {
            const value = card(row);
            if (value?.kind !== 'movie' && value?.kind !== 'series') return undefined;
            return !domain || value.kind === domain ? value : undefined;
          });
          if (profile?.Type !== 'Person' || !validId(profile.Id) || key(profile.Id) !== key(itemId)) return page;
          return { ...page, person: {
            overview: label(profile.Overview), birthDate: label(profile.PremiereDate),
            birthplace: Array.isArray(profile.ProductionLocations) ? label(profile.ProductionLocations[0]) : undefined,
          } };
        }
        if (config.HidePlayedInSuggestions) params.set('IsPlayed', 'false');
        data = list((await get(path + '/Similar?' + params, signal)).Items)
          .filter(row => !(config.HidePlayedInSuggestions && row.UserData?.Played === true));
        break;
      }
      default: throw new Error('unsupported');
    }
    if (offset > 0) throw new Error('unsupported');
    const entries = data.flatMap(row => {
      const value = card(row);
      return value && (kind === 'similar' || value.playable && row.PlayAccess !== 'None') ? [value] : [];
    });
    if (kind === 'parts' && (entries.length !== data.length || !entries.length)) throw new Error('parts-incomplete');
    return { entries, next: null, total: entries.length };
  }
  /** @param {Row} row */
  const editEntry = row => itemEditor(row, model ? policy : options.loginPolicy ?? {}, variant, editorLocale);
  const photos = photoLibrary({ ...options, get, items, editor: editEntry });
  return { ...photos, editEntry, presentation, browse, browseMovies, browseSeries, searchSyncItems, seriesSeasons, seasonEpisodes, missingEpisodes, nextUp,
    details, verifyOriginal, receiverMedia, receiverPreview, videoExtras, audioTimeline };
}

/** @param {unknown} reason */
function optional(reason) {
  if (reason instanceof Error && ['unauthorized', 'configuration-changed'].includes(reason.message)) throw reason;
}

import type { QualityOption, SourceAudioTrack, SourceCatalogDetail, SourceVideoFilter, SourceDisplaySettings, SourceMediaCard, SourceMediaVersion, SourceSeasonEntry, SourceStreamStripStats, SourceTrackSummary, SourceVideoExtra } from '@mediamanager/plugin-sdk';
import { useEffect, useMemo, useRef, useState } from 'react';
import { diagnosticValue, formatDateShort, formatMeasurement, formatPlaybackTime, mediaLanguageName, mediaLanguageTitle, message, orderMediaTracks, type TrackPreferences } from '@mediamanager/i18n';
import { mergeCatalogEntries, normalizeProviderIds, providerIdsCompatible, type ConnectionSlot } from '@mediamanager/host-core';
import { catalogOrder, videoCandidate, videoGroup } from './catalog-merge.ts';
import type { createLibraryHub, LibraryMovie, LibrarySeries, LibraryWatchStates, WatchSyncDestination, LibraryEpisode, MergedCatalogEntry, MergedSourceRef, VideoSelection } from './library.ts';
import { mediaFailureCode } from './playback-recovery.ts';
import { sourceLabels } from './accounts.ts';

export type VideoClient = Pick<ReturnType<typeof createLibraryHub>, 'details' | 'videoExtras'>;
export type Preselection = { audio?: number; subtitle?: number };

/** Source indices, manifest tracks and rendition IDs only describe one
 * edition. An unlisted title can learn that identity on its first open. */
export function acceptsVideoChoices(expected: string | undefined, actual: string | undefined) {
  return expected === undefined || actual === expected;
}

export function trailerLinks(entries: SourceCatalogDetail['remoteTrailers'], untitled: string) {
  const seen = new Set<string>();
  const links: { url: string; title: string }[] = [];
  for (const entry of entries ?? []) {
    try {
      const url = new URL(entry.url);
      if (url.protocol !== 'https:' || url.username || url.password || seen.has(url.href)) continue;
      seen.add(url.href);
      links.push({ url: url.href, title: entry.title?.trim() || '' });
    } catch { /* A malformed reference must not hide the other trailers. */ }
  }
  const numbered = links.filter(link => !link.title).length > 1;
  let index = 0;
  for (const link of links) if (!link.title) link.title = numbered ? `${untitled} ${++index}` : untitled;
  return links;
}

/** Source indices are specific to this negotiated edition. An explicit off
 * choice and a previously selected track both outrank the account default. */
export function initialVideoTracks(stream: Pick<import('@mediamanager/plugin-sdk').SourcePreparedStream,
  'audioIndex' | 'audioIndices' | 'subtitleIndex' | 'subtitleIndices' | 'playMethod'>, explicit?: Preselection): Preselection {
  const audio = stream.playMethod === 'DirectPlay' && stream.audioIndices.length > 1
    && stream.audioIndex !== undefined && stream.audioIndices.includes(stream.audioIndex) ? stream.audioIndex : undefined;
  const subtitle = stream.subtitleIndex === -1
    || stream.subtitleIndex !== undefined && stream.subtitleIndices.includes(stream.subtitleIndex) ? stream.subtitleIndex : undefined;
  return { audio: explicit?.audio ?? audio, subtitle: explicit?.subtitle ?? subtitle };
}

// An editor can separate the selected edition from its original group. Only
// follow the source's verified record, keeping the same account and stream.
export async function refreshEditedVideo(movie: LibraryMovie, read: VideoClient['details']) {
  const { id, versionId, versionItemId, slotId } = movie;
  if (!slotId) throw new Error('forbidden');
  try { return await read(id, versionId, slotId); }
  catch (error) {
    if (!versionItemId || versionItemId === id ||
      (error instanceof Error ? error.message : error) !== 'version-unavailable') throw error;
    const result = await read(versionItemId, versionId, slotId);
    if (result.slotId !== slotId || result.id !== versionItemId || result.versionId !== versionId) throw error;
    return result;
  }
}

export function serverStreamFallback(): SourceStreamStripStats {
  return { deliveryMode: 'server', fallbackReason: 'Preferred stream route unavailable at startup' };
}

// A source can use a URL or an opaque signed locator as its item identity.
// Diagnostics only accept short plain identifiers and numeric bitrate keys.
export function diagnosticId(value: unknown) {
  return typeof value === 'string' && /^(?:[A-Za-z0-9_-]{1,128}|bitrate:[1-9]\d{0,9})$/.test(value) ? value : undefined;
}

export function retryTranscode(stream: { playMethod: string; qualities: readonly QualityOption[]; protectedContent?: boolean; isLive?: boolean }, failure: PlaybackFailure) {
  if (stream.playMethod === 'Transcode' || stream.isLive || stream.protectedContent) return;
  if (failure !== 'library:playError' && failure !== 'library:unsupported' &&
      failure !== 'player:decoderFailed' && failure !== 'diagnostics:networkFailed') return;
  return stream.qualities.find(option => option.deliveryKind === 'transcode' && option.auto && !option.original);
}

export function streamMetrics(stats?: SourceStreamStripStats, locale?: string): [string, string][] {
  if (!stats) return [];
  const rows: [string, string][] = [];
  const mode = diagnosticValue('delivery', stats.deliveryMode);
  const reason = diagnosticValue('fallback', stats.fallbackReason);
  if (mode) rows.push([message('player:delivery'), mode]);
  if (reason) rows.push([message('player:fallback'), reason]);
  const { strippedBytes, retainedBytes, strippedTracks } = stats;
  const count = (value?: number): value is number => value !== undefined && Number.isSafeInteger(value) && value >= 0;
  if (count(strippedBytes)) rows.push([message('player:strippedBytes'), formatMeasurement(strippedBytes, locale)]);
  if (count(retainedBytes)) rows.push([message('player:receivedBytes'), formatMeasurement(retainedBytes, locale)]);
  if (count(strippedTracks)) rows.push([message('player:strippedTracks'), formatMeasurement(strippedTracks, locale)]);
  if (count(retainedBytes) && count(strippedBytes) && retainedBytes + strippedBytes > 0) {
    rows.push([message('player:savedBandwidth'), formatMeasurement(strippedBytes / (retainedBytes + strippedBytes), locale, 1, 'percent')]);
  }
  return rows;
}

export { mediaFailureCode } from './playback-recovery.ts';

export type PlaybackFailure = 'library:expired' | 'library:forbidden' | 'library:playbackLimit' | 'library:tunerBusy'
  | 'library:unsupported' | 'diagnostics:streamExpired' | 'diagnostics:networkFailed' | 'diagnostics:audioFailed'
  | 'diagnostics:videoFailed' | 'player:decoderFailed' | 'player:memoryUnavailable' | 'player:decoderUnavailable'
  | 'library:livePlaybackError' | 'library:playError' | { status: string };
export function playbackFailure(reason: unknown, live = false): PlaybackFailure {
  const code = mediaFailureCode(reason) ?? (reason instanceof Error ? reason.message : reason);
  if (typeof code === 'string' && /^media-http-[45]\d\d$/.test(code)) return { status: code.slice(-3) };
  switch (code) {
    case 'unauthorized': return 'library:expired';
    case 'forbidden': return 'library:forbidden';
    case 'playback-limit': return 'library:playbackLimit';
    case 'tuner-busy': return 'library:tunerBusy';
    case 'unsupported': case 'media-format': return 'library:unsupported';
    case 'expired': return 'diagnostics:streamExpired';
    case 'media-open': case 'request': return 'diagnostics:networkFailed';
    case 'media-audio-output': return 'diagnostics:audioFailed';
    case 'media-video-output': return 'diagnostics:videoFailed';
    case 'media-memory': return 'player:memoryUnavailable';
    case 'media-decoder-load': return 'player:decoderUnavailable';
    case 'media-decoder': return 'player:decoderFailed';
    default: return live ? 'library:livePlaybackError' : 'library:playError';
  }
}

export function directPlaybackFailure(reason: unknown, network: boolean) {
  const code = mediaFailureCode(reason);
  if (!code) return 'player:playbackFailed' as const;
  if (!network && code === 'media-open') return 'diagnostics:documentUnavailable' as const;
  return playbackFailure(code);
}

export function playbackFailureText(reason: unknown, network: boolean) {
  const failure = directPlaybackFailure(reason, network);
  return typeof failure === 'string' ? message(failure) : message('diagnostics:mediaHttp', failure);
}

type EpisodeNumbers = Pick<SourceMediaCard, 'seasonNumber' | 'episodeNumber' | 'episodeNumberEnd'>;

export function formatEpisodeTag(item: EpisodeNumbers, includeSeason = true) {
  const { seasonNumber: season, episodeNumber: episode, episodeNumberEnd: end } = item;
  if (episode == null) return '';
  const range = end != null && end > episode;
  if (includeSeason && season != null) return range
    ? message('library:episodeRange', { season, episode, end }) : message('library:episodeCode', { season, episode });
  return message('library:episodeNumber', { episode: range ? episode + '–' + end : episode });
}

type EpisodeInfo = EpisodeNumbers & Pick<SourceMediaCard, 'title' | 'spoilerHidden' | 'seriesName'>;

export function episodeLabels(item: EpisodeInfo) {
  const number = formatEpisodeTag(item, false);
  const tag = item.seasonNumber == null ? number : formatEpisodeTag(item);
  return { number, tag, title: item.spoilerHidden ? '' : episodeTitle(item, number, tag) };
}

export function playbackLogo(movie: Pick<LibraryMovie, 'logoUrl' | 'spoilerHidden'> & {
  type: LibraryMovie['type'] | 'recording';
} | { type: 'channel' }, seriesLogo?: string) {
  if (movie.type === 'channel' || movie.spoilerHidden) return;
  return movie.logoUrl || (movie.type === 'episode' ? seriesLogo : undefined);
}

/** Use the same reading order for two-line cards, compact lists and playback overlays. */
export function episodeHeading(item: EpisodeInfo) {
  const { tag, title } = episodeLabels(item);
  const heading = item.seriesName?.trim() || title || tag || message('home:details');
  const code = tag === heading ? '' : tag;
  const name = title === heading ? '' : title;
  const subtitle = [code, name].filter(Boolean).join(' ');
  return { heading, code, name, subtitle, text: [heading, subtitle].filter(Boolean).join(' · ') };
}

/** Cards and detail views use different discriminators for the same episode. */
export function mediaHeading(item: SourceMediaCard | LibraryMovie | LibrarySeries) {
  if ('kind' in item ? item.kind === 'episode' : 'type' in item && item.type === 'episode') return episodeHeading(item);
  return { heading: item.title, text: item.title, subtitle: undefined, code: undefined, name: undefined };
}

export function opensGuide(card: Pick<SourceMediaCard, 'kind' | 'hasVideoDetails'>) {
  return card.kind === 'program' || card.kind === 'channel' || card.kind === 'recording' && !card.hasVideoDetails;
}

/** A recording can finish while its guide row is visible. Use only the freshly authorized edition. */
export async function recordingVideo(slotId: string, id: string, read: (id: string, slotId: string) => Promise<LibraryMovie>) {
  const video = await read(id, slotId);
  if (video.slotId !== slotId || video.id !== id || video.missing) throw Error('unavailable');
  if (!video.versionId || !video.versions.some(edition => edition.id === video.versionId)) throw Error('version-unavailable');
  return video.growingRecording ? { ...video, position: 0, duration: 0 } : video;
}

export function receiverPreviewLayout(card: SourceMediaCard) {
  const shape = ['track', 'album', 'artist', 'audiobook', 'playlist'].includes(card.kind) ? 'square' as const
    : ['episode', 'photo', 'photo-album', 'channel', 'program', 'video', 'trailer', 'recording', 'library'].includes(card.kind)
      ? 'landscape' as const : 'poster' as const;
  const years = card.year && card.endYear && card.endYear > card.year ? card.year + '–' + card.endYear : card.year;
  const facts = [years, card.duration > 0 && formatPlaybackTime(card.duration)].filter(Boolean).join(' · ');
  return { ...mediaHeading(card), facts, shape, ratio: shape === 'square' ? 1 : shape === 'landscape' ? 16 / 9 : 2 / 3 };
}

// Some sources substitute a padded SxxExx identifier when a title is missing.
export function episodeTitle(item: Pick<SourceMediaCard, 'title' | 'seasonNumber' | 'episodeNumber'>, ...labels: string[]) {
  const title = item.title.trim();
  if (item.episodeNumber === undefined) return title;
  const compact = title.replace(/\s/g, '');
  const tag = /^S(\d+)E(\d+)$/i.exec(compact);
  if (tag && Number(tag[1]) === (item.seasonNumber ?? 0) && Number(tag[2]) === item.episodeNumber) return '';
  return labels.some(label => label.replace(/\s/g, '') === compact) ? '' : title;
}

export function remainingTime({ duration, position }: Pick<SourceMediaCard, 'duration' | 'position'>) {
  if (!Number.isFinite(duration) || !Number.isFinite(position) || position <= 0 || position >= duration) return;
  // Match the whole seconds shown by the duration and resume controls.
  return message('library:remaining', { time: formatPlaybackTime(Math.floor(duration) - Math.floor(position)) });
}

export function finishTime(
  duration: number,
  position: number,
  locale: string,
  now: number,
  hourCycle: 'auto' | 'h23' | 'h12' = 'auto',
) {
  if (!Number.isFinite(duration) || !Number.isFinite(position) || duration <= position || position < 0) return;
  const end = new Date(now + (duration - position) * 1000);
  if (!Number.isFinite(end.getTime())) return;
  return end.toLocaleTimeString(locale, {
    hour: '2-digit',
    minute: '2-digit',
    ...(hourCycle === 'auto' ? {} : { hourCycle, hour12: hourCycle === 'h12' }),
  });
}

export function editionFor(movie: Pick<LibraryMovie, 'versions' | 'versionId'>) {
  return movie.versions.find(version => version.id === movie.versionId);
}

export function videoParts(item: VideoItem) {
  if (!('versions' in item)) return;
  const count = editionFor(item)?.partCount;
  if (count !== undefined && count > 1) return { id: item.versionItemId ?? item.versionId, count };
}

export interface TrackLabel {
  label: string;
  subtitle?: string;
  /** Present the common detail once and keep per-track flags in the row. */
  shared?: string;
  note?: string;
  language?: string;
  title?: string;
}

/** Only reuse details for indices offered by this edition. The decoder assigns its own IDs. */
export function subtitleTrackLabels(movie: Pick<LibraryMovie, 'versions' | 'versionId'>,
  stream: Pick<import('./library.ts').LibraryStream, 'mediaSourceId' | 'subtitleTracks' | 'subtitleIndices'>) {
  const available = new Set(stream.subtitleIndices);
  const tracks = new Map<number, SourceTrackSummary>();
  for (const track of stream.subtitleTracks ?? []) {
    if (available.has(track.index)) tracks.set(track.index, { ...track, kind: 'subtitle' });
  }
  if (stream.mediaSourceId === movie.versionId) {
    for (const track of editionFor(movie)?.tracks ?? []) {
      if (track.kind !== 'subtitle' || !available.has(track.index)) continue;
      const title = track.title || tracks.get(track.index)?.title;
      // Preserve decoder names when the server only reports a codec or language.
      if (title || track.hearingImpaired || track.forced) tracks.set(track.index, { ...track, title });
    }
  }
  const labels = new Map<number, TrackLabel>();
  for (const { value, label, subtitle, title, language, shared, note } of mediaTrackGroups([...tracks.values()])[0]?.rows ?? []) {
    labels.set(value, { label, subtitle, language, title, ...(shared && { shared, note }) });
  }
  return labels;
}

function trackCodec(codec?: string) {
  const name = codec?.toUpperCase();
  return name === 'SUBRIP' ? 'SRT' : name;
}

// Servers often repeat the language, codec or flags in DisplayTitle. Only collapse
// complete matches so a translator, edition or commentary name stays intact.
function trackParts(track: SourceTrackSummary) {
  const tag = track.language?.trim(), codec = trackCodec(track.codec);
  let language = mediaLanguageName(tag), title = track.title?.trim();
  if (title) {
    const suffix = /\s+\(([^()]+)\)$/.exec(title);
    const bare = suffix && trackCodec(suffix[1]) === codec ? title.slice(0, suffix.index) : title;
    const localized = mediaLanguageTitle(tag, bare);
    if (localized || language && (track.forced && /^forced$/i.test(bare) || track.hearingImpaired && /^sdh$/i.test(bare))) {
      language = localized ?? language;
      title = undefined;
    }
  }
  const channels = track.channelLayout?.trim().toLowerCase();
  const count = channels === 'stereo' ? 2 : channels === 'mono' ? 1 : channels ? undefined : track.channels;
  let layout = count ? message('diagnostics:channels', { count }) : track.channelLayout;
  if (track.kind === 'audio' && layout && title) {
    const reported = /^(\d+\.\d+)ch Audio$/i.exec(title)?.[1];
    if (reported && reported === (count ? count + '.0' : channels)) {
      title = layout;
      layout = undefined;
    }
  }
  const named = track.kind === 'subtitle' && title;
  const format = [codec, layout].filter(Boolean).join(' · ');
  const byFormat = track.kind === 'audio' && !language && !title;
  const main = named || language || title || (byFormat && format) || message('player:numberedTrack', { number: track.index });
  const label = [main, track.kind === 'audio' && title !== main && title, track.forced && message('library:forcedTrack'),
    track.hearingImpaired && 'SDH'].filter(Boolean).join(' · ');
  const languageNote = named && language && !main.toLowerCase().includes(language.toLowerCase()) ? language : undefined;
  const detail = [languageNote, !byFormat && format].filter(Boolean).join(' · ');
  const shareable = !byFormat && codec && (track.kind === 'subtitle' || layout) ? format : undefined;
  return { label, detail, languageNote, shareable };
}

export function describeTrack(track: SourceTrackSummary) {
  const { label, detail } = trackParts(track);
  return { label, detail };
}

export function displayTrack(track: SourceTrackSummary | { label: string; subtitle?: string }) {
  const { label, detail } = 'label' in track ? { label: track.label, detail: track.subtitle } : describeTrack(track);
  return [label, detail].filter(Boolean).join(' · ');
}

type LiveInput = import('@mediamanager/plugin-sdk').SourceLiveMedia;

/** Source diagnostics have no bearing on the tracks a decoder can select.
 * Keep the ten-minute input probe independent of fast frame sampling. */
export function useLiveMedia(id?: string, read?: (id: string) => Promise<LiveInput | undefined>) {
  const [sample, save] = useState<{ id: string; data?: LiveInput }>();
  const reader = useRef(read);
  reader.current = read;
  const sessionId = read && id;
  useEffect(() => {
    if (!sessionId) { save(undefined); return; }
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function refresh(key: string) {
      let data: LiveInput | undefined;
      try { data = await reader.current?.(key); }
      catch { /* Input inspection must not interrupt playback or decoder statistics. */ }
      if (!active) return;
      save({ id: key, data });
      timer = setTimeout(() => { void refresh(key); }, 600000);
    }
    void refresh(sessionId);
    return () => { active = false; clearTimeout(timer); };
  }, [sessionId]);
  return sessionId && sample?.id === sessionId ? sample.data : undefined;
}

export function liveMediaMetrics(media?: LiveInput, locale?: string): [string, string][] {
  if (!media) return [];
  const input = message('player:channelInput');
  const size = media.width && media.height && formatMeasurement(media.width, locale) + ' × ' + formatMeasurement(media.height, locale);
  const video = [media.videoCodec?.toUpperCase(), size].filter(Boolean).join(' · ');
  const rows: [string, string][] = [];
  if (video) rows.push([input, video]);
  for (const track of media.tracks) {
    const type = message(track.kind === 'audio' ? 'player:audioTrack' : 'player:subtitleTrack');
    rows.push([input + ' · ' + type + ' ' + formatMeasurement(track.index, locale), displayTrack(track)]);
  }
  return rows;
}

export function mediaFacts(edition: SourceMediaVersion | undefined, locale?: string) {
  if (!edition) return [];
  return [
    [edition.container, edition.videoCodec].filter(Boolean).join(' · ').toUpperCase(),
    edition.width && edition.height && formatMeasurement(edition.width, locale) + ' × ' + formatMeasurement(edition.height, locale),
    edition.bitrate && formatMeasurement(edition.bitrate / 1000000, locale, 1) + ' Mbps',
    diagnosticValue('color', edition.dynamicRange),
  ].filter((part): part is string => !!part);
}

/** Keep track names and indexes identical in the picker and media information. */
export function mediaTrackGroups(tracks: readonly SourceTrackSummary[] = [], preferences?: TrackPreferences) {
  return (['audio', 'subtitle'] as const).flatMap(kind => {
    const items = tracks.filter(track => track.kind === kind).map(track => ({ track, ...trackParts(track) }));
    if (!items.length) return [];
    const counts = new Map<string, number>();
    for (const { label } of items) counts.set(label, (counts.get(label) ?? 0) + 1);
    const mixed = items.some(item => item.track.external) && items.some(item => !item.track.external);
    const shared = items.length > 1 && items.every(item => item.shareable === items[0]!.shareable)
      ? items[0]!.shareable : undefined;
    const rows = items.map(({ track, label: name, detail, languageNote }) => {
      const label = counts.get(name)! > 1 ? name + ' · ' + message('player:numberedTrack', { number: track.index }) : name;
      const flags = [mixed && track.external && message('library:externalTrack'), track.default && message('home:default')]
        .filter(Boolean).join(' · ');
      const subtitle = [detail, flags].filter(Boolean).join(' · ');
      const note = shared ? [languageNote, flags].filter(Boolean).join(' · ') : subtitle;
      return { value: track.index, label, subtitle, shared, note, preferred: track.default,
        language: track.language, title: track.title };
    });
    // A server's default subtitle is not necessarily enabled by the player.
    const fallback = kind === 'audio' ? rows.find(row => row.preferred) ?? rows[0] : undefined;
    const choices = [
      { value: -2, label: message('common:automatic'), subtitle: fallback?.label, triggerLabel: fallback?.label },
      ...(kind === 'subtitle' ? [{ value: -1, label: message('common:off') }] : []),
      ...orderMediaTracks(rows, kind, preferences),
    ];
    return [{ kind, title: message(kind === 'audio' ? 'library:techAudio' : 'library:techSubtitle'), shared, rows, choices }];
  });
}

/** Only the negotiated audio streams are selectable. Enrich them with details from the same edition. */
export function audioTrackLabels(tracks: readonly SourceAudioTrack[], edition?: SourceMediaVersion) {
  const details = new Map(edition?.tracks?.filter(track => track.kind === 'audio').map(track => [track.index, track]));
  const audio = tracks.map(track => ({ kind: 'audio' as const, ...track, ...details.get(track.index) }));
  const labels = new Map<number, TrackLabel>();
  const rows = mediaTrackGroups(audio)[0]?.rows ?? [];
  for (const [ordinal, { value, label, subtitle, shared, note }] of rows.entries()) {
    // Let the decoder supply its own title when the server only knows the codec.
    const track = audio[ordinal]!;
    if (track.language) labels.set(value, { label, subtitle, ...(shared && { shared, note }) });
    else if (track.title) labels.set(value, { label });
  }
  return labels;
}

export function mediaBadges(edition?: SourceMediaVersion, audioIndex?: number) {
  if (!edition) return [];
  const definition = edition.width && edition.width >= 7600 ? '8K' : edition.width && edition.width >= 3800 ? '4K'
    : edition.height ? edition.height + 'p' : undefined;
  const tracks = edition.tracks?.filter(track => track.kind === 'audio');
  const audio = tracks?.find(track => track.index === audioIndex) ?? tracks?.find(track => track.default) ?? tracks?.[0];
  const sound = /atmos/i.test(audio?.title ?? '') ? 'Atmos' : audio?.codec?.toUpperCase();
  return [definition, edition.dynamicRange, sound].filter((value): value is string => !!value);
}

export function seasonLabel(number?: number, fallback?: string) {
  return number === 0 ? message('library:special') : number !== undefined ?
    message('library:seasonNumber', { number }) : fallback || message('library:episodes');
}

export function seasonHeading(season: SourceSeasonEntry, series: string) {
  const { number } = season;
  const show = series.trim();
  const separator = /^[-–—:：·]\s*/;
  let rest = season.name.trim();
  // A shared word or stem is not a repeated series title.
  if (show && rest.startsWith(show)) {
    const tail = rest.slice(show.length).trim();
    if (!tail || separator.test(tail) || /^(?:season\s*\d|第\s*\d+\s*季|[（(【\[])/i.test(tail)) rest = tail.replace(separator, '');
  }
  if (rest === season.id) rest = '';
  const label = seasonLabel(number, rest);
  if (number === undefined) return { label, caption: '', text: label };
  const localized = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s*');
  const numbered = 'season\\s*0*' + number + '(?!\\d)|第\\s*0*' + number + '\\s*季';
  // “Special Ops” is a title. Only strip a standalone or delimited Specials label.
  const prefix = number === 0 ? '(?:specials?|特[別别]篇|' + localized + ')(?=$|\\s*[-–—:：·（(【\\[])' : localized + '(?!\\d)';
  const marker = new RegExp('^(?:' + numbered + '|' + prefix + ')', 'i');
  rest = rest.replace(marker, '').trim().replace(separator, '');
  rest = rest.match(/^[（(【\[](.+)[）)】\]]$/)?.[1]?.trim() ?? rest;
  const caption = rest === show || rest === season.id || !rest.replace(marker, '').trim() ? '' : rest;
  return { label, caption, text: caption ? label + ' · ' + caption : label };
}

export function seasonFacts(season: SourceSeasonEntry, count = season.episodeCount) {
  return [season.year, count !== undefined && message('library:episodeCount', { count })].filter(Boolean).join(' · ');
}

export function firstSeasonId(show: LibrarySeries) {
  return show.display === 'episodes' ? undefined : (show.seasons.find(season => season.number !== 0) ?? show.seasons[0])?.id;
}

export function flatSeries(show: LibrarySeries) {
  return show.display === 'episodes' || !show.seasons.length;
}

// Some servers send one ordered queue. Group it for browsing only, preserving the queue for playback.
export function detailSeasons(show: LibrarySeries, episodes: readonly LibraryEpisode[] = [], flat = flatSeries(show)) {
  type Season = LibrarySeries['seasons'][number] & { rows?: LibraryEpisode[] };
  if (!flat) return show.seasons as readonly Season[];
  const byId = new Map(show.seasons.map(item => [item.id, item]));
  const byNumber = new Map(show.seasons.map(item => [item.number, item]));
  const pages = new Map<string, Season>(show.seasons.map(item => [item.id, { ...item, rows: [] }]));
  for (const row of episodes) {
    const season = (row.seasonId ? byId.get(row.seasonId) : undefined) ?? byNumber.get(row.seasonNumber) ??
      (row.seasonNumber === undefined && show.seasons.length === 1 ? show.seasons[0] : undefined);
    const id = season?.id ?? String(row.seasonNumber ?? 'other');
    let page = pages.get(id);
    if (!page) {
      page = { id, number: row.seasonNumber, name: '', rows: [] };
      pages.set(id, page);
    }
    page.rows!.push(row);
  }
  return [...pages.values()].map(item => ({ ...item, episodeCount: item.rows!.length }));
}

export type DiscoveryVideo = SourceCatalogDetail & { slotId?: string; discovery: MergedCatalogEntry['domain'] };

export function discoveryVideo(entry: MergedCatalogEntry): DiscoveryVideo {
  return { id: entry.targetItemId, duration: 0, position: 0, ...entry.discoveryDetail,
    discovery: entry.domain, slotId: entry.metadataOnlyFallback ? entry.targetSlotId : undefined,
    title: entry.title, titleLanguage: entry.titleLanguage, year: entry.year, posterUrl: entry.posterUrl,
    overview: entry.overview, overviewLanguage: entry.overviewLanguage };
}

export function discoveryWork(entry: MergedCatalogEntry, card: SourceMediaCard): MergedCatalogEntry | undefined {
  const provider = entry.allSources.find(row => row.slotId === entry.targetSlotId && !row.playable && !row.restricted);
  if (!provider || (card.kind !== 'movie' && card.kind !== 'series')) return;
  const [group] = mergeCatalogEntries([videoCandidate(card, card.kind, provider)]).groups;
  return group && videoGroup(group, [provider.slotId], () => provider, () => provider.catalogScope);
}

export function useDiscoverySeasons(entry: MergedCatalogEntry, read: ReturnType<typeof createLibraryHub>['discoveryEpisodes'], initial?: string) {
  const seasons = entry.discoveryDetail?.seasons ?? [];
  const [season, select] = useState(() => initial ?? (seasons.find(row => row.number !== 0) ?? seasons[0])?.id);
  const [episodes, show] = useState<readonly LibraryEpisode[]>();
  const [attempt, retry] = useState(0), [error, fail] = useState(false);
  useEffect(() => {
    if (!season) return;
    const controller = new AbortController();
    fail(false);
    show(undefined);
    void read(entry.targetSlotId, entry.targetItemId, season, controller.signal).then(
      rows => { if (!controller.signal.aborted) show(rows); }, () => { if (!controller.signal.aborted) fail(true); });
    return () => controller.abort();
  }, [read, entry.targetSlotId, entry.targetItemId, season, attempt]);
  const choices = seasons.map(row => ({ value: row.id, label: seasonHeading(row, entry.title).text }));
  return { choices, season, episodes, error, retry: () => retry(value => value + 1),
    select(id: string) { if (id !== season) { show(undefined); select(id); } } };
}

function orderLabel(order: LibrarySeries['episodeOrder']) {
  if (!order) return;
  if (order.kind === 'group') return message('library:orderGroup') + ' · ' + order.id;
  const keys = { aired: 'library:orderAired', absolute: 'library:orderAbsolute', dvd: 'library:orderDvd',
    digital: 'library:orderDigital', storyArc: 'library:orderStory', production: 'library:orderProduction', tv: 'library:orderTv' } as const;
  const key = keys[order.kind];
  return key && message(key);
}
export function canPlayVideo(accessible: readonly ConnectionSlot[], slotId?: string) {
  return !slotId || accessible.some(slot => slot.slotId === slotId && slot.playbackAllowed !== false);
}

// An open detail outlives policy changes. Re-evaluate the exact sources that
// matched the item without treating a discovery account as a media server.
/** Send only the selected binding across the worker boundary, never the full gallery card. */
export function videoSelection(entry?: MergedCatalogEntry, slotId = entry?.targetSlotId, itemId = entry?.targetItemId): VideoSelection | undefined {
  if (!entry) return;
  const source = entry.allSources.find(row => row.slotId === slotId && row.itemId === itemId && (row.playable || row.restricted));
  if (!source) throw new Error('configuration-changed');
  return { domain: entry.domain, providerIds: normalizeProviderIds(entry.providerIds),
    slotId: source.slotId, itemId: source.itemId, pluginId: source.pluginId,
    ...source.catalogScope !== undefined && { catalogScope: source.catalogScope } };
}

export function currentVideoSources(entry: MergedCatalogEntry, accessible: readonly ConnectionSlot[]): MergedSourceRef[] {
  return accessible.flatMap(slot => slot.playbackAllowed === false ? [] : entry.allSources
    .filter(row => row.slotId === slot.slotId && (row.playable || row.restricted))
    .map(({ restricted: _, ...row }) => ({ ...row, serverName: slot.serverName, username: slot.username, playable: true })));
}

// One account may have several items with the same external ID, each with its own versions.
export function playbackSourceChoices(sources: readonly MergedSourceRef[], item: LibraryMovie | LibrarySeries, locale?: string) {
  const itemId = 'type' in item && item.type === 'episode' ? item.seriesId ?? item.id : item.id;
  const labels = sourceLabels(sources, locale);
  const choices = sources.map((source, index) => ({
    label: [labels[index], orderLabel(source.episodeOrder)].filter(Boolean).join(' · '),
    value: JSON.stringify([source.slotId, source.itemId]), source,
  }));
  const active = choices.filter(choice => choice.source.slotId === item.slotId);
  const selected = (active.find(choice => choice.source.itemId === itemId) ?? (active.length === 1 ? active[0] : undefined))?.value;
  return { choices, selected, target(value: string) {
    return value !== selected ? choices.find(choice => choice.value === value)?.source : undefined;
  } };
}
export function resumeAt(movie: LibraryMovie, settings?: SourceDisplaySettings) {
  if (movie.growingRecording) return 0;
  return Math.max(0, movie.position - (settings?.resumeRewindSeconds ?? 0));
}

export type VideoItem = LibraryMovie | LibrarySeries | DiscoveryVideo;

export type VideoActions = { add?(): void; collect?(): void; edit?(): void; favorite(): void; played(): void };

/** A synthetic season assembled from episode numbers has no write target. */
export function seasonPlayedAction(show: LibrarySeries, seasonId?: string) {
  if (!show.slotId || show.missing || show.canSetPlayed === false || !seasonId) return;
  const season = show.seasons.find(row => row.id === seasonId);
  if (season?.canSetPlayed !== true || typeof season.played !== 'boolean') return;
  const label = message(season.played ? 'home:markUnplayed' : 'home:markPlayed');
  return { slotId: show.slotId, id: season.id, played: season.played, label,
    title: seasonHeading(season, show.title).label + ' · ' + label };
}

/** The same action order, availability and toggle states for series, movies and episodes. */
export function videoActions(item: LibraryMovie | LibrarySeries, actions: VideoActions, playing = false) {
  const result: { key: keyof VideoActions; icon: import('@mediamanager/design-tokens').IconName;
    label: string; pressed?: boolean; press(): void }[] = [];
  if (!item.slotId || item.missing) return result;
  if (actions.add && !playing) result.push({ key: 'add', icon: 'queue-add', label: message('catalog:addToPlaylist'), press: actions.add });
  if (actions.collect && !playing) result.push({ key: 'collect', icon: 'layers', label: message('catalog:addToCollection'), press: actions.collect });
  if (item.favorite !== undefined) result.push({ key: 'favorite', icon: item.favorite ? 'heart-filled' : 'heart',
    label: message(item.favorite ? 'library:unfavorite' : 'library:favorite'), pressed: item.favorite, press: actions.favorite });
  if (!playing && item.canSetPlayed !== false && ('type' in item || item.played !== undefined)) result.push({ key: 'played', icon: 'check',
    label: message(item.played ? 'home:markUnplayed' : 'home:markPlayed'), pressed: !!item.played, press: actions.played });
  if (actions.edit && !playing) result.push({ key: 'edit', icon: 'edit', label: item.metadataPageLabel || message('catalog:editMetadata'), press: actions.edit });
  return result;
}

type WorkTerm = import('@mediamanager/plugin-sdk').SourceVideoTerm & { kind: 'genre' | 'studio' };
type ExtraSnapshot = import('@mediamanager/plugin-sdk').SourceVideoExtraPage & { key: string; failed?: boolean; busy?: boolean };
export type WorkSelection = ({ person: NonNullable<VideoItem['people']>[number]; term?: never } | { term: WorkTerm; person?: never }) & {
  movies?: ExtraSnapshot; series?: ExtraSnapshot; biographyExpanded?: boolean;
};

export function workTerms(item: VideoItem) {
  const groups = [
    { kind: 'genre', label: 'catalog:genres', values: item.genres?.map(name => item.genreItems?.find(row => row.name === name) ?? { name }) },
    { kind: 'studio', label: 'catalog:studios', values: item.studios },
  ] as const;
  return groups.flatMap(({ kind, label, values }) => !values?.length ? [] : [{
    kind, label, terms: values.map(value => {
      const term: WorkTerm = { ...value, kind };
      return { term, available: !!item.slotId && (!('discovery' in item) || !!term.id) };
    }),
  }]);
}

function useWorks(client: VideoClient, slotId: string, id: string, domain: 'movie' | 'series', term?: WorkTerm, restore?: ExtraSnapshot) {
  const filter = useMemo(() => term ? { name: term.name, id: term.id, domain } : domain, [domain, term]);
  return useExtra(client, slotId, id, term?.kind ?? 'filmography', true, filter, restore);
}

export function useCredits(client: VideoClient, slotId: string, itemId: string, visit: WorkSelection) {
  const id = visit.person?.id ?? itemId;
  const biography = useState(visit.biographyExpanded ?? false);
  const movies = useWorks(client, slotId, id, 'movie', visit.term, visit.movies);
  const series = useWorks(client, slotId, id, 'series', visit.term, visit.series);
  const loading = [movies, series].every(page => page.busy && !page.entries.length);
  const empty = [movies, series].every(page => !page.busy && !page.entries.length && !page.failed && !page.more);
  const profileOnly = empty && !!visit.person && !!movies.person?.overview;
  const snapshot = { ...visit, biographyExpanded: biography[0], movies: movies.snapshot, series: series.snapshot };
  return { id, movies, series, loading, empty, profileOnly, name: (visit.person ?? visit.term).name, biography, snapshot };
}

export function useExtra(client: VideoClient, slotId: string | undefined, id: string | undefined, kind: SourceVideoExtra,
  enabled = true, filter?: SourceVideoFilter, restore?: ExtraSnapshot) {
  const key = JSON.stringify([slotId, id, kind, filter]);
  const [snapshot, set] = useState<ExtraSnapshot | undefined>(restore);
  const initial = useRef(restore);
  const [request, load] = useState({ offset: 0, attempt: 0, key });
  const sequence = useRef(0);
  useEffect(() => {
    const current = ++sequence.current;
    if (!enabled || !id || !slotId || (!request.attempt && initial.current?.key === key)) return;
    initial.current = undefined;
    const offset = request.key === key ? request.offset : 0;
    set(old => ({ ...(old?.key === key && offset ? old : { entries: [] }), key, next: null, busy: true, failed: false }));
    const controller = new AbortController();
    void client.videoExtras(slotId, id, kind, offset, filter, controller.signal).then(result => {
      if (sequence.current === current) set(old => ({ ...result, key, person: result.person ?? old?.person,
        entries: [...(old?.entries ?? []), ...result.entries] }));
    }, () => {
      if (sequence.current === current) set(old => ({ ...old, key, entries: old?.entries ?? [], next: offset, failed: true, busy: false }));
    });
    return () => { ++sequence.current; controller.abort(); };
  }, [client, slotId, id, kind, enabled, filter, key, request]);
  const state = snapshot?.key === key && enabled ? snapshot : undefined;
  return { entries: state?.entries ?? [], person: state?.person, total: state?.total,
    snapshot: state && !state.busy && !state.failed ? state : undefined,
    failed: state?.failed, busy: state ? !!state.busy : !!(enabled && slotId && id), more: state?.next != null,
    load: () => load(old => ({ key, offset: state?.next ?? 0, attempt: old.attempt + 1 })) };
}

type MissingEpisodeClient = Pick<ReturnType<typeof createLibraryHub>, 'missingEpisodes'>;

export function missingEpisodeLabel(row: import('@mediamanager/plugin-sdk').SourceMissingEpisode, locale?: string) {
  const { tag, title } = episodeLabels({ ...row, title: row.title ?? '' });
  // Premiere dates are catalog days. A UTC midnight must keep its date west of Greenwich.
  const day = row.premiereDate?.match(/^\d{4}-\d{2}-\d{2}/)?.[0];
  return [[tag, title].filter(Boolean).join(' · ') || message('library:missing'),
    day && formatDateShort(day + 'T12:00:00', locale)].filter(Boolean).join(' · ');
}

/** Separate pages keep a collection of unavailable episodes out of the playable season and autoplay. */
export function useMissingEpisodes(client: MissingEpisodeClient, series: LibrarySeries, season?: SourceSeasonEntry) {
  const [expanded, expand] = useState(false);
  const canSelectSeason = !!season && series.missingEpisodeScope === 'series-and-season';
  const [seasonOnly, selectSeason] = useState(true);
  const [specials, includeSpecials] = useState(false);
  const [upcoming, includeUpcoming] = useState(false);
  const [attempt, retry] = useState(0);
  const slot = series.slotId, id = series.id;
  const scope = canSelectSeason && seasonOnly ? season?.id : undefined;
  const specialsOnly = !!scope && season?.number === 0;
  const key = JSON.stringify([slot, id, scope, specialsOnly || specials, upcoming]);
  const [navigation, move] = useState<{ key: string; offsets: number[] }>({ key, offsets: [0] });
  const offsets = key === navigation.key ? navigation.offsets : [0];
  const offset = offsets.at(-1)!;
  const revision = JSON.stringify([key, offset, attempt]);
  type Page = Awaited<ReturnType<MissingEpisodeClient['missingEpisodes']>>;
  const [result, receive] = useState<{ revision: string; page?: Page }>();
  const visible = expanded && !!series.missingEpisodeScope && !!slot;
  useEffect(() => {
    if (!visible || !slot) return;
    const owner = new AbortController();
    const { signal } = owner;
    const read = async () => {
      let start = offset;
      while (!signal.aborted) {
        const page = await client.missingEpisodes(slot, id, {
          seasonId: scope, includeSpecials: specialsOnly || specials, includeUnaired: upcoming, offset: start,
        }, signal);
        if (signal.aborted) return;
        if (page.entries.length || page.next == null) {
          receive({ revision, page });
          return;
        }
        if (page.next <= start) throw Error('response');
        start = page.next;
      }
    };
    void read().catch(() => { if (!signal.aborted) receive({ revision }); });
    return () => owner.abort();
  }, [client, slot, id, visible, revision, scope, specialsOnly, specials, upcoming, offset]);
  const current = visible && result?.revision === revision ? result : undefined;
  const page = current?.page, next = page?.next;
  const reset = () => { receive(undefined); move({ key, offsets: [0] }); };
  return {
    visible, toggle() { reset(); expand(!expanded); },
    canSelectSeason, seasonOnly, toggleSeason() { reset(); selectSeason(!seasonOnly); },
    specialsOnly, specials, toggleSpecials() { reset(); includeSpecials(!specials); },
    upcoming, toggleUpcoming() { reset(); includeUpcoming(!upcoming); },
    entries: page?.entries ?? [], busy: visible && !current, failed: !!current && !page,
    retry: () => retry(value => value + 1),
    previous: offsets.length > 1 ? () => move({ key, offsets: offsets.slice(0, -1) }) : undefined,
    next: next != null ? () => move({ key, offsets: [...offsets, next] }) : undefined,
  };
}

export interface VideoStep {
  role: 'intro' | 'main' | 'part';
  id: string;
  version?: string;
  position: number;
}

/** A missing part list can be bypassed before playback. Once a later file
 * fails to open, retry only that step, never restart an already played film. */
export function videoStartFailure(reason: unknown, step?: VideoStep):
  | { stage: 'parts'; fallback: 'main'; problem?: never }
  | { stage: 'intros'; fallback: 'skip'; problem?: never }
  | { stage: 'playback'; problem: PlaybackFailure; fallback?: never } {
  const code = reason instanceof Error ? reason.message : reason;
  if (code !== 'forbidden' && code !== 'unauthorized' && code !== 'configuration-changed') {
    if (step?.role === 'intro' || (!step && code === 'intros')) return { stage: 'intros', fallback: 'skip' };
    if (!step && code === 'parts') return { stage: 'parts', fallback: 'main' };
  }
  return { stage: 'playback', problem: playbackFailure(reason) };
}

async function sequenceEntries(client: VideoClient, slot: string, id: string, kind: 'intros' | 'parts',
  active: () => boolean, expected?: number) {
  const entries: SourceMediaCard[] = [];
  let total = expected;
  for (;;) {
    if (!active()) throw Error('cancelled');
    const offset = entries.length;
    const page = await (offset ? client.videoExtras(slot, id, kind, offset) : client.videoExtras(slot, id, kind))
      .catch(rethrow(kind));
    if (!active()) throw Error('cancelled');
    if (!page || !Array.isArray(page.entries) || page.start !== undefined && page.start !== offset
      || page.total !== undefined && (!Number.isSafeInteger(page.total) || page.total < 0 || total !== undefined && total !== page.total)) throw Error(kind);
    total ??= page.total;
    const end = offset + page.entries.length;
    if (page.next == null ? total !== undefined && end !== total
      : page.next !== end || end <= offset || total !== undefined && end >= total) throw Error(kind);
    for (const row of page.entries) {
      if (!row || typeof row.id !== 'string' || !row.id.trim()) throw Error(kind);
      entries.push(row);
    }
    if (page.next == null) return entries;
  }
}

export async function videoPlan(client: VideoClient, movie: LibraryMovie, position: number, cinema: boolean,
  onlyCurrent = false, active: () => boolean = () => true): Promise<VideoStep[]> {
  const main: VideoStep = { role: 'main', id: movie.id, version: movie.versionId, position };
  if (movie.growingRecording) return [{ ...main, position: 0 }];
  if (onlyCurrent || !movie.slotId) return [main];
  const parts = videoParts(movie);
  const plan: VideoStep[] = [];
  if (parts) {
    if (!Number.isSafeInteger(parts.count)) throw Error('parts');
    const entries = await sequenceEntries(client, movie.slotId, parts.id, 'parts', active, parts.count - 1);
    if (new Set(entries.map(row => row.id)).size !== entries.length ||
        entries.some(row => !row.playable || row.missing || row.id === movie.id || row.id === parts.id))
      throw Error('parts');
    plan.push(...entries.map(row => ({ role: 'part' as const, id: row.id, version: row.versionId, position: 0 })));
  }
  plan.unshift(main);
  if (cinema && position === 0 && !movie.isSupplement) {
    const entries = await sequenceEntries(client, movie.slotId, movie.id, 'intros', active);
    plan.unshift(...entries.filter(row => row.playable && !row.missing && row.id !== movie.id && row.id !== movie.versionItemId).map(row =>
      ({ role: 'intro' as const, id: row.id, version: row.versionId, position: 0 })));
  }
  return plan;
}

function rethrow(stage: string) {
  return (reason: unknown): never => {
    if (reason instanceof Error && ['unauthorized', 'forbidden', 'configuration-changed'].includes(reason.message)) throw reason;
    throw new Error(stage);
  };
}

export async function resolveVideoStep(client: VideoClient, main: LibraryMovie, step: VideoStep) {
  const movie = step.role === 'main' ? main : await client.details(step.id, step.version, main.slotId);
  if (movie.missing || movie.slotId !== main.slotId || movie.id !== step.id ||
      step.version !== undefined && movie.versionId !== step.version) throw new Error('unsupported');
  return { ...movie, position: step.position };
}

export function watchHistoryTarget(movie: LibraryMovie, slots: readonly { slotId: string; capabilities: readonly string[] }[],
  destinations: readonly WatchSyncDestination[]) {
  if (movie.growingRecording) return;
  const ids = movie.providerIds;
  if (!(ids?.imdb?.trim() || ids?.tmdb?.trim() || ids?.tvdb?.trim())) return;
  const origin = slots.find(slot => slot.slotId === movie.slotId);
  if (!origin) return;
  if (origin.capabilities.includes('crossSourceSyncHub')) return origin.slotId;
  const route = destinations.find(row => row.originSlotId === origin.slotId);
  if (!route?.targetSlotId || !route.candidates.some(candidate => candidate.slotId === route.targetSlotId && !candidate.unavailable)) return;
  return slots.find(slot => slot.slotId === route.targetSlotId && slot.capabilities.includes('crossSourceSyncHub'))?.slotId;
}

export function useWatchHistory(read: (offset: number) => Promise<LibraryWatchStates>) {
  const [page, setPage] = useState<LibraryWatchStates>();
  const [loading, pending] = useState(false), [failed, fail] = useState(false), [expanded, expand] = useState(false);
  const token = useRef(0);
  useEffect(() => () => { ++token.current; }, []);
  async function load() {
    const current = ++token.current, offset = page?.next ?? 0;
    pending(true); fail(false);
    try {
      const result = await read(offset);
      if (current !== token.current) return;
      const entries = [...(page?.entries ?? []), ...result.entries];
      const unique = new Map(entries.map(row => [JSON.stringify([row.originServerId, row.originProfileId, row.originItemId, row.editionKey]), row]));
      setPage({ next: result.next, entries: [...unique.values()] });
    } catch (reason) {
      if (current !== token.current) return;
      if (reason instanceof Error && ['configuration-changed', 'forbidden', 'unauthorized'].includes(reason.message)) setPage(undefined);
      fail(true);
    }
    finally { if (current === token.current) pending(false); }
  }
  function toggle() {
    if (!expanded && !page && !loading) void load();
    expand(!expanded);
  }
  return { page, loading, failed, expanded, toggle, load };
}

export interface EpisodeContext {
  detail: LibrarySeries;
  episodes: readonly LibraryEpisode[];
  seasonId?: string;
}

/** Scope the menu to the active season without changing the order used by autoplay. */
export function episodeSeasons(context: EpisodeContext, item: Pick<LibraryMovie, 'id' | 'seasonId' | 'seasonNumber'>) {
  const seasons = detailSeasons(context.detail, context.episodes, context.seasonId === undefined);
  const current = seasons.find(row => row.id === context.seasonId) ??
    seasons.find(row => row.rows?.some(ep => ep.id === item.id)) ??
    seasons.find(row => row.id === item.seasonId) ??
    seasons.find(row => row.number !== undefined && row.number === item.seasonNumber) ??
    (seasons.length === 1 ? seasons[0] : undefined);
  return { seasons, current };
}

function correspondingEpisode(movie: LibraryMovie, entries: readonly LibraryEpisode[], sameOrder: boolean) {
  const ids = normalizeProviderIds(movie.providerIds);
  const available = entries.filter(entry => !entry.missing);
  const identified = available.filter(entry => providerIdsCompatible(ids, normalizeProviderIds(entry.providerIds)));
  if (identified.length) return identified.length === 1 ? identified[0] : undefined;
  if (!sameOrder) return;

  // Numbering is local to the series. Never override a contradictory external ID.
  const candidates = available.filter(entry => {
    if (movie.seasonNumber !== undefined && movie.seasonNumber !== entry.seasonNumber) return false;
    const other = normalizeProviderIds(entry.providerIds);
    return !Object.keys(ids).some(key => other[key as keyof typeof ids]);
  });
  const start = movie.episodeNumber;
  if (start === undefined) {
    const title = movie.title.trim().toLowerCase();
    const named = candidates.filter(entry => title && entry.title.trim().toLowerCase() === title);
    return named.length === 1 ? named[0] : undefined;
  }
  const end = movie.episodeNumberEnd ?? start;
  const exact = candidates.filter(entry => entry.episodeNumber === start && (entry.episodeNumberEnd ?? start) === end);
  if (exact.length) return exact.length === 1 ? exact[0] : undefined;
  // A split file opens at its first episode. A combined file uses the target
  // server's own bookmark, never a proportion of the other server's duration.
  const containing = candidates.filter(entry => entry.episodeNumber !== undefined &&
    entry.episodeNumber <= start && (entry.episodeNumberEnd ?? entry.episodeNumber) >= start);
  return containing.length === 1 ? containing[0] : undefined;
}

export async function resolveEpisodeSource(client: Pick<ReturnType<typeof createLibraryHub>, 'seriesSeasons' | 'seasonEpisodes' | 'details'>,
  movie: LibraryMovie, target: MergedSourceRef, originOrder?: LibrarySeries['episodeOrder'],
  sources: readonly MergedSourceRef[] = [], entry?: MergedCatalogEntry,
  signal?: AbortSignal): Promise<EpisodeContext & { movie?: LibraryMovie }> {
  signal?.throwIfAborted();
  const detail = await client.seriesSeasons(target.itemId, target.slotId, videoSelection(entry, target.slotId, target.itemId), signal);
  signal?.throwIfAborted();
  if (detail.id !== target.itemId || detail.slotId && detail.slotId !== target.slotId) throw new Error('response');
  // The detail endpoint can omit a layout supplied on the original catalog card.
  const origin = catalogOrder(originOrder) ?? catalogOrder(sources.find(source =>
    source.slotId === movie.slotId && source.itemId === movie.seriesId)?.episodeOrder);
  const order = catalogOrder(detail.episodeOrder) ?? catalogOrder(target.episodeOrder);
  const sameOrder = origin?.kind === order?.kind &&
    (origin?.kind !== 'group' || order?.kind === 'group' && origin.id === order.id);
  const seasonFor = (number?: number) => number === undefined ? undefined : detail.seasons.find(item => item.number === number)?.id;
  const flat = detail.display === 'episodes';
  // Episode groups and absolute order may put the same episode in another season.
  const requested = flat || Object.keys(normalizeProviderIds(movie.providerIds)).length ? undefined :
    sameOrder ? seasonFor(movie.seasonNumber) : firstSeasonId(detail);
  const rows = await client.seasonEpisodes(detail.id, requested, target.slotId, signal);
  signal?.throwIfAborted();
  const match = correspondingEpisode(movie, rows, sameOrder);
  const seasonId = flat ? undefined : detail.seasons.find(row => row.id === match?.seasonId)?.id ??
    seasonFor(match?.seasonNumber) ?? requested ?? firstSeasonId(detail);
  const episodes = seasonId === requested ? rows : await client.seasonEpisodes(detail.id, seasonId, target.slotId, signal);
  signal?.throwIfAborted();
  const context = { detail, episodes, seasonId };
  // Ambiguous or missing files still allow the viewer to choose from the target server's real list.
  if (!match) return context;
  const current = episodes === rows ? match : correspondingEpisode(movie, episodes, sameOrder);
  if (!current || current.id !== match.id || current.seriesId && current.seriesId !== detail.id ||
    match.seriesId && match.seriesId !== detail.id) return context;
  const next = await client.details(match.id, undefined, target.slotId, false, undefined, signal);
  signal?.throwIfAborted();
  if (next.type !== 'episode' || next.id !== match.id || next.slotId && next.slotId !== target.slotId) throw new Error('response');
  if (next.seriesId && next.seriesId !== detail.id) return context;
  // A refresh between the series, season and detail requests can reassign an item.
  const expected = normalizeProviderIds(movie.providerIds);
  for (const candidate of [match, current, next]) {
    const actual = normalizeProviderIds(candidate.providerIds);
    if (Object.keys(expected).some(key => actual[key as keyof typeof expected]) && !providerIdsCompatible(expected, actual)) return context;
    Object.assign(expected, actual);
  }
  return { ...context, movie: next };
}

type EpisodeSource = Pick<ReturnType<typeof createLibraryHub>, 'seriesSeasons' | 'seasonEpisodes'>;

export async function playbackEpisodes(client: EpisodeSource,
  current: Pick<LibraryMovie, 'type' | 'slotId' | 'seriesId' | 'seasonId' | 'seasonNumber'>, context?: EpisodeContext,
  signal?: AbortSignal) {
  signal?.throwIfAborted();
  // Two accounts can use the same episode and season IDs for different queues.
  if (context?.detail.slotId && context.detail.slotId !== current.slotId) context = undefined;
  if (current.type !== 'episode' || !current.slotId || !current.seriesId && !context) return;
  if (context) return context;
  const detail = await client.seriesSeasons(current.seriesId!, current.slotId, undefined, signal);
  signal?.throwIfAborted();
  if (detail.id !== current.seriesId || detail.slotId && detail.slotId !== current.slotId) throw Error('response');
  const seasonId = flatSeries(detail) ? undefined : detail.seasons.find(season => season.id === current.seasonId)?.id ??
    detail.seasons.find(season => current.seasonNumber !== undefined && season.number === current.seasonNumber)?.id;
  const episodes = await client.seasonEpisodes(detail.id, seasonId, current.slotId, signal);
  signal?.throwIfAborted();
  return { detail, episodes, seasonId };
}

export async function followingEpisode(client: EpisodeSource, current: LibraryMovie, context?: EpisodeContext, signal?: AbortSignal) {
  const list = await playbackEpisodes(client, current, context, signal);
  signal?.throwIfAborted();
  if (!list) return;
  const { detail, episodes, seasonId } = list;
  const index = episodes.findIndex(ep => ep.id === current.id);
  if (index < 0) return;
  const next = episodes.slice(index + 1).find(ep => !ep.missing);
  if (next) return { detail, episodes, seasonId, next };
  if (!seasonId || current.seasonNumber === 0) return;
  const seasonIndex = detail.seasons.findIndex(season => season.id === seasonId);
  if (seasonIndex < 0) return;
  for (const season of detail.seasons.slice(seasonIndex + 1)) {
    if (season.number === 0) continue;
    const entries = await client.seasonEpisodes(detail.id, season.id, current.slotId, signal);
    signal?.throwIfAborted();
    const first = entries.find(ep => !ep.missing && ep.id !== current.id);
    if (first) return { detail, episodes: entries, seasonId: season.id, next: first };
  }
}

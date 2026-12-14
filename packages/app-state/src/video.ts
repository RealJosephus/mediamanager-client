import type { SourceDisplaySettings, SourceMediaCard, SourceMediaVersion, SourceTrackSummary, SourceVideoExtra } from '@mediamanager/plugin-sdk';
import { useEffect, useRef, useState } from 'react';
import { formatMeasurement, mediaLanguageName, message } from '@mediamanager/i18n';
import type { createLibraryHub, LibraryMovie, LibrarySeries, LibraryWatchStates, WatchSyncDestination, LibraryEpisode, MergedSourceRef } from './library.ts';
import { usePreference, type PreferenceStore } from './preferences.ts';

export type VideoClient = Pick<ReturnType<typeof createLibraryHub>, 'details' | 'videoExtras'>;
export type Preselection = { audio?: number; subtitle?: number };
export function useVideoPreferences(store: PreferenceStore | null | undefined, television: boolean) {
  const cinema = usePreference(store, 'cinema_mode', 'false');
  const poster = usePreference(store, television ? 'detail_poster_tv' : 'detail_poster', television ? 'false' : 'true');
  const showFinish = usePreference(store, 'detail_end_time', 'true');
  const showMedia = usePreference(store, 'detail_media_info', 'true');
  const spoilerBlur = usePreference(store, 'spoiler_blur_synopsis', 'true');
  return { cinema, poster, showFinish, showMedia, spoilerBlur };
}
export const deviceVideoOptions = ['cinema', 'poster', 'showFinish', 'showMedia'] as const;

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

export function editionFor(movie: LibraryMovie) {
  return movie.versions.find(version => version.id === movie.versionId);
}
export function displayTrack(track: SourceTrackSummary) {
  const language = mediaLanguageName(track.language);
  const title = track.title?.trim();
  if (title && title.toLowerCase() !== track.language?.trim().toLowerCase()) {
    return !language || title.toLowerCase().includes(language.toLowerCase()) ? title : title + ' · ' + language;
  }
  return [language, track.codec?.toUpperCase(), track.channels && message('diagnostics:channels', { count: track.channels })]
    .filter(Boolean).join(' · ') || message('player:numberedTrack', { number: track.index });
}
export function mediaBadges(edition?: SourceMediaVersion) {
  if (!edition) return [];
  const definition = edition.width && edition.width >= 7600 ? '8K' : edition.width && edition.width >= 3800 ? '4K'
    : edition.height ? edition.height + 'p' : undefined;
  const audio = edition.tracks?.find(track => track.kind === 'audio' && track.default) ?? edition.tracks?.find(track => track.kind === 'audio');
  const sound = /atmos/i.test(audio?.title ?? '') ? 'Atmos' : audio?.codec?.toUpperCase();
  return [definition, edition.dynamicRange, sound].filter((value): value is string => !!value);
}
export function firstSeasonId(show: LibrarySeries) {
  return show.display === 'episodes' ? undefined : (show.seasons.find(season => season.number !== 0) ?? show.seasons[0])?.id;
}

// Separate item identity from the named media versions inside that item.
// One account may have several records with the same external provider ID.
export function playbackSourceChoices(sources: readonly MergedSourceRef[], item: LibraryMovie | LibrarySeries, locale?: string) {
  const itemId = 'type' in item && item.type === 'episode' ? item.seriesId ?? item.id : item.id;
  const labels = sources.map(source => {
    const sameName = sources.filter(other => other.serverName === source.serverName);
    if (sameName.length < 2) return source.serverName;
    const repeated = sameName.filter(other => other.username === source.username).length > 1;
    return [source.serverName, source.username, repeated && source.title].filter(Boolean).join(' · ');
  });
  const choices = sources.map((source, index) => {
    const name = labels[index]!;
    const label = labels.indexOf(name) === labels.lastIndexOf(name) ? name :
      name + ' · ' + formatMeasurement(labels.slice(0, index + 1).filter(value => value === name).length, locale);
    return { label, value: JSON.stringify([source.slotId, source.itemId]), source };
  });
  const active = choices.filter(choice => choice.source.slotId === item.slotId);
  const selected = (active.find(choice => choice.source.itemId === itemId) ?? (active.length === 1 ? active[0] : undefined))?.value;
  return { choices, selected, target(value: string) {
    return value !== selected ? choices.find(choice => choice.value === value)?.source : undefined;
  } };
}
export function resumeAt(movie: LibraryMovie, settings?: SourceDisplaySettings) {
  return Math.max(0, movie.position - (settings?.resumeRewindSeconds ?? 0));
}

export function useExtra(client: VideoClient, slotId: string | undefined, id: string | undefined, kind: SourceVideoExtra, enabled = true) {
  const key = JSON.stringify([slotId, id, kind]);
  const [snapshot, set] = useState<{ key: string; entries: readonly SourceMediaCard[]; next: number | null; failed?: boolean; busy?: boolean }>();
  const [request, load] = useState({ offset: 0, attempt: 0, key });
  const sequence = useRef(0);
  useEffect(() => {
    const current = ++sequence.current;
    if (!enabled || !id || !slotId) return;
    const offset = request.key === key ? request.offset : 0;
    set(old => ({ key, entries: old?.key === key && offset ? old.entries : [], next: null, busy: true }));
    void client.videoExtras(slotId, id, kind, offset).then(result => {
      if (sequence.current === current) set(old => ({ key, entries: [...(old?.entries ?? []), ...result.entries], next: result.next }));
    }, () => {
      if (sequence.current === current) set(old => ({ key, entries: old?.entries ?? [], next: offset, failed: true }));
    });
    return () => { ++sequence.current; };
  }, [client, slotId, id, kind, enabled, key, request]);
  const state = snapshot?.key === key && enabled ? snapshot : undefined;
  return { entries: state?.entries ?? [], failed: state?.failed, busy: state?.busy, more: state?.next != null,
    load: () => load(old => ({ key, offset: state?.next ?? 0, attempt: old.attempt + 1 })) };
}

export interface VideoStep {
  role: 'intro' | 'main' | 'part';
  id: string;
  version?: string;
  position: number;
}
export async function videoPlan(client: VideoClient, movie: LibraryMovie, position: number, cinema: boolean,
  onlyCurrent = false): Promise<VideoStep[]> {
  const main: VideoStep = { role: 'main', id: movie.id, version: movie.versionId, position };
  if (onlyCurrent || !movie.slotId) return [main];
  const count = editionFor(movie)?.partCount ?? 1;
  const plan: VideoStep[] = [];
  if (count > 1) {
    const { entries } = await client.videoExtras(movie.slotId, movie.versionId, 'parts').catch(rethrow('parts'));
    if (entries.length !== count - 1 || entries.some(row => !row.playable || row.id === movie.id || row.id === movie.versionId))
      throw Error('parts');
    plan.push(...entries.map(row => ({ role: 'part' as const, id: row.id, version: row.versionId, position: 0 })));
  }
  plan.unshift(main);
  if (cinema && position === 0) {
    const { entries } = await client.videoExtras(movie.slotId, movie.id, 'intros').catch(rethrow('intros'));
    plan.unshift(...entries.filter(row => row.playable && row.id !== movie.id).map(row =>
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
  if (movie.missing || movie.slotId !== main.slotId || movie.id !== step.id) throw new Error('unsupported');
  return { ...movie, position: step.position };
}

export function hasWatchHistory(movie: LibraryMovie, slots: readonly { slotId: string; capabilities: readonly string[] }[],
  destinations: readonly WatchSyncDestination[]) {
  const ids = movie.providerIds;
  return !!(ids?.imdb?.trim() || ids?.tmdb?.trim() || ids?.tvdb?.trim()) &&
    (slots.some(slot => slot.slotId === movie.slotId && slot.capabilities.includes('crossSourceSyncHub')) ||
      destinations.some(destination => destination.originSlotId === movie.slotId && destination.targetSlotId));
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
    } catch { if (current === token.current) fail(true); }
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
export async function resolveEpisodeSource(client: Pick<ReturnType<typeof createLibraryHub>, 'seriesSeasons' | 'seasonEpisodes' | 'details'>,
  movie: LibraryMovie, target: MergedSourceRef) {
  const detail = await client.seriesSeasons(target.itemId, target.slotId);
  const season = movie.seasonNumber === undefined ? undefined : detail.seasons.find(item => item.number === movie.seasonNumber);
  const seasonId = detail.display === 'episodes' ? undefined : season?.id;
  const episodes = await client.seasonEpisodes(target.itemId, seasonId, target.slotId);
  const candidates = episodes.filter(ep => !ep.missing && (movie.seasonNumber === undefined || ep.seasonNumber === movie.seasonNumber));
  const matched = movie.episodeNumber === undefined ? candidates.filter(ep => ep.title.trim().toLowerCase() === movie.title.trim().toLowerCase())
    : candidates.filter(ep => ep.episodeNumber === movie.episodeNumber && ep.episodeNumberEnd === movie.episodeNumberEnd);
  if (matched.length !== 1) throw new Error('response');
  const next = await client.details(matched[0]!.id, undefined, target.slotId);
  return { detail, episodes, seasonId, movie: next };
}

export async function followingEpisode(client: Pick<ReturnType<typeof createLibraryHub>, 'seriesSeasons' | 'seasonEpisodes'>,
  current: LibraryMovie, context?: EpisodeContext) {
  if (current.type !== 'episode' || !current.slotId || !current.seriesId && !context) return;
  const detail = context?.detail ?? await client.seriesSeasons(current.seriesId!, current.slotId);
  const seasonId = context ? context.seasonId : detail.display === 'episodes' ? undefined :
    detail.seasons.find(season => season.number === current.seasonNumber)?.id;
  const episodes = context?.episodes ?? await client.seasonEpisodes(detail.id, seasonId, current.slotId);
  const index = episodes.findIndex(ep => ep.id === current.id);
  if (index < 0) return;
  const next = episodes.slice(index + 1).find(ep => !ep.missing);
  if (next) return { detail, episodes, seasonId, next };
  if (!seasonId || current.seasonNumber === 0) return;
  const seasonIndex = detail.seasons.findIndex(season => season.id === seasonId);
  if (seasonIndex < 0) return;
  for (const season of detail.seasons.slice(seasonIndex + 1)) {
    if (season.number === 0) continue;
    const entries = await client.seasonEpisodes(detail.id, season.id, current.slotId);
    const first = entries.find(ep => !ep.missing && ep.id !== current.id);
    if (first) return { detail, episodes: entries, seasonId: season.id, next: first };
  }
}

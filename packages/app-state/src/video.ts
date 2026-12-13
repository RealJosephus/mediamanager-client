import type { SourceDisplaySettings, SourceMediaCard, SourceMediaVersion, SourceTrackSummary, SourceVideoExtra } from '@mediamanager/plugin-sdk';
import { useEffect, useRef, useState } from 'react';
import type { createLibraryHub, LibraryMovie, LibrarySeries } from './library.ts';
import { usePreference, type PreferenceStore } from './preferences.ts';

export type VideoClient = Pick<ReturnType<typeof createLibraryHub>, 'details' | 'videoExtras'>;
export type Preselection = { audio?: number; subtitle?: number };
export function useVideoPreferences(store: PreferenceStore, television: boolean) {
  const cinema = usePreference(store, 'cinema_mode', 'false');
  const poster = usePreference(store, television ? 'detail_poster_tv' : 'detail_poster', television ? 'false' : 'true');
  const showFinish = usePreference(store, 'detail_end_time', 'true');
  const showMedia = usePreference(store, 'detail_media_info', 'true');
  return { cinema, poster, showFinish, showMedia };
}
export const deviceVideoOptions = ['cinema', 'poster', 'showFinish', 'showMedia'] as const;

export function editionFor(movie: LibraryMovie) {
  return movie.versions.find(version => version.id === movie.versionId);
}
export function displayTrack(track: SourceTrackSummary) {
  return track.title || [track.language, track.codec?.toUpperCase(), track.channels && track.channels + 'ch'].filter(Boolean).join(' · ')
    || '#' + String(track.index);
}
export function mediaBadges(edition?: SourceMediaVersion) {
  if (!edition) return [];
  const definition = edition.width && edition.width >= 7600 ? '8K' : edition.width && edition.width >= 3800 ? '4K'
    : edition.height ? edition.height + 'p' : undefined;
  const audio = edition.tracks?.find(track => track.kind === 'audio' && track.default) ?? edition.tracks?.find(track => track.kind === 'audio');
  const sound = /atmos/i.test(audio?.title ?? '') ? 'Atmos' : audio?.codec?.toUpperCase();
  return [definition, edition.dynamicRange, sound].filter((value): value is string => !!value);
}
export function finishTime(duration: number, position: number, locale: string, now: number) {
  if (!Number.isFinite(duration) || !Number.isFinite(position) || duration <= position || position < 0) return;
  const end = new Date(now + (duration - position) * 1000);
  if (!Number.isFinite(end.getTime())) return;
  return end.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' });
}
export function firstSeasonId(show: LibrarySeries) {
  return show.display === 'episodes' ? undefined : (show.seasons.find(season => season.number !== 0) ?? show.seasons[0])?.id;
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

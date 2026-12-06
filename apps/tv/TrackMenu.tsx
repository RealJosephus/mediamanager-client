import { i18n, mediaLanguageName, mediaTrackLabel } from '@mediamanager/i18n';
import { useMessages } from '@mediamanager/i18n/react';
import { requireOptionalNativeModule } from 'expo';
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { Modal, ScrollView, Text, View, type PressableInstance } from 'react-native';
import type { PlaybackTrack, PlaybackTracks, TrackKind } from '../tauri/playback/tracks';
import { Action } from './Action';

const systemNames = requireOptionalNativeModule<{ displayLanguage(tag: string, locale: string): string | null }>('TVPlayback');

export interface TrackControls {
  playbackTracks(): Promise<string>;
  selectPlaybackTrack(revision: number, subtitle: boolean, id: number): Promise<void>;
}

export function TrackMenu({ surface, revision, insets }: {
  surface: RefObject<TrackControls | null>; revision: number;
  insets: { paddingHorizontal: number; paddingVertical: number };
}) {
  const t = useMessages();
  const [tracks, setTracks] = useState<PlaybackTrack[]>([]);
  const [error, setError] = useState('');
  const [open, setOpen] = useState(false);
  const trigger = useRef<PressableInstance & { requestTVFocus?(): void }>(null);
  const mounted = useRef(false), pending = useRef(false);
  const load = useCallback(async (choice?: { kind: TrackKind; id: number }) => {
    const handle = surface.current;
    if (!handle || pending.current) return;
    pending.current = true;
    try {
      if (choice) await handle.selectPlaybackTrack(revision, choice.kind === 'subtitle', choice.id);
      const list: PlaybackTracks = JSON.parse(await handle.playbackTracks());
      if (mounted.current && list.revision === revision) {
        setTracks(list.tracks);
        setError('');
      }
    } catch (reason) { if (mounted.current) setError(String(reason)); }
    finally { pending.current = false; }
  }, [revision, surface]);
  useEffect(() => {
    mounted.current = true;
    void load();
    return () => { mounted.current = false; };
  }, [load]);

  const locale = i18n.resolvedLanguage ?? i18n.language;
  const labelled = useMemo(() => tracks.map(track => {
    let language = mediaLanguageName(track.language);
    if (language && language === track.language?.trim()) language = systemNames?.displayLanguage(language, locale) || language;
    return { ...track, label: mediaTrackLabel(track, track.id, language) };
  }), [tracks, locale]);
  const audio = labelled.filter(track => track.kind === 'audio');
  const subtitles = labelled.filter(track => track.kind === 'subtitle');
  if (audio.length < 2 && !subtitles.length && !error) return null;
  const option = (track: PlaybackTrack & { label: string }) => <Action key={track.kind + track.id} overlay
    label={track.label} checked={track.selected} press={() => void load(track)} />;
  return <>
    <Action ref={trigger} overlay label={t('player:audioAndSubtitles')} press={() => setOpen(true)} />
    <Modal visible={open} transparent onRequestClose={() => setOpen(false)} onDismiss={() => trigger.current?.requestTVFocus?.()}>
      <View className="flex-1 items-end">
        <View className="h-full w-1/2 gap-3 bg-canvas" style={insets}>
          <View className="flex-row items-center justify-between gap-2">
            <Text accessibilityRole="header" className="flex-1 text-osd text-xl font-semibold">{t('player:audioAndSubtitles')}</Text>
            <Action overlay preferred label={t('common:close')} press={() => setOpen(false)} />
          </View>
          <ScrollView contentContainerStyle={{ gap: 8, padding: 2 }}>
            {error ? <>
              <Text accessibilityRole="alert" className="text-osd text-lg">{error}</Text>
              <Action overlay label={t('common:retry')} press={() => void load()} />
            </> : null}
            {audio.length > 1 && <>
              <Text accessibilityRole="header" className="text-osd text-lg">{t('player:audioTrack')}</Text>
              {audio.map(option)}
            </>}
            {subtitles.length > 0 && <>
              <Text accessibilityRole="header" className="text-osd text-lg">{t('player:subtitleTrack')}</Text>
              <Action overlay label={t('common:off')} checked={!subtitles.some(track => track.selected)}
                press={() => void load({ kind: 'subtitle', id: 0 })} />
              {subtitles.map(option)}
            </>}
          </ScrollView>
        </View>
      </View>
    </Modal>
  </>;
}

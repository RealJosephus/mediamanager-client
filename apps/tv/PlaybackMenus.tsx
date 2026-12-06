import { formatPlaybackTime, i18n, mediaLanguageName, mediaTrackLabel } from '@mediamanager/i18n';
import { useMessages } from '@mediamanager/i18n/react';
import { requireOptionalNativeModule } from 'expo';
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { FlatList, Modal, ScrollView, Text, View, type PressableInstance } from 'react-native';
import type { PlaybackTrack, PlaybackTracks, TrackKind } from '../tauri/playback/tracks';
import { Action } from './Action';

const systemNames = requireOptionalNativeModule<{ displayLanguage(tag: string, locale: string): string | null }>('TVPlayback');

export interface TrackControls {
  playbackTracks(): Promise<string>;
  selectPlaybackTrack(revision: number, subtitle: boolean, id: number): Promise<void>;
}

export function PlaybackMenus({ surface, revision, insets, chapterTime, seek }: {
  surface: RefObject<TrackControls | null>; revision: number;
  insets: { paddingHorizontal: number; paddingVertical: number };
  chapterTime?: number; seek: (seconds: number) => void;
}) {
  const t = useMessages();
  const [list, setList] = useState<PlaybackTracks>();
  const [error, setError] = useState('');
  const [open, setOpen] = useState<'tracks' | 'chapters' | null>(null);
  type FocusButton = PressableInstance & { requestTVFocus?(): void };
  const tracksButton = useRef<FocusButton>(null), chaptersButton = useRef<FocusButton>(null);
  const returnFocus = useRef<FocusButton | null>(null);
  const pending = useRef<symbol | null>(null);
  const load = useCallback(async (choice?: { kind: TrackKind; id: number }) => {
    const handle = surface.current;
    if (!handle || !revision || pending.current) return;
    const request = Symbol();
    pending.current = request;
    try {
      if (choice) await handle.selectPlaybackTrack(revision, choice.kind === 'subtitle', choice.id);
      const result: PlaybackTracks = JSON.parse(await handle.playbackTracks());
      if (pending.current === request && result.revision === revision) {
        setList(result);
        setError('');
      }
    } catch (reason) { if (pending.current === request) setError(String(reason)); }
    finally { if (pending.current === request) pending.current = null; }
  }, [revision, surface]);
  useEffect(() => {
    setError('');
    void load();
    return () => { pending.current = null; };
  }, [load]);

  const locale = i18n.resolvedLanguage ?? i18n.language;
  const labelled = useMemo(() => (list?.tracks ?? []).map(track => {
    let language = mediaLanguageName(track.language);
    if (language && language === track.language?.trim()) language = systemNames?.displayLanguage(language, locale) || language;
    return { ...track, label: mediaTrackLabel(track, track.id, language) };
  }), [list, locale]);
  const audio = labelled.filter(track => track.kind === 'audio');
  const subtitles = labelled.filter(track => track.kind === 'subtitle');
  // Keep the focusable trigger when the decoder reopens this title. Only the new track IDs can be selected.
  const current = list?.revision === revision;
  const showTracks = audio.length > 1 || subtitles.length > 0 || Boolean(error);
  const chapters = list?.chapters ?? [];
  const showChapters = chapterTime !== undefined && chapters.length > 0;
  if (!showTracks && !showChapters && !open) return null;
  const next = open === 'chapters' && chapterTime !== undefined ? chapters.findIndex(c => c.start > chapterTime) : -1;
  const active = (next < 0 ? chapters.length : next) - 1;
  const menuTitle = t(open === 'chapters' ? 'player:chapters' : 'player:audioAndSubtitles');
  const option = (track: PlaybackTrack & { label: string }) => <Action key={track.kind + track.id} overlay
    label={track.label} checked={track.selected} press={() => void load(track)} />;
  return <View className="flex-row gap-3">
    {showTracks && <Action ref={tracksButton} overlay label={t('player:audioAndSubtitles')} press={() => {
      returnFocus.current = tracksButton.current; setOpen('tracks');
    }} />}
    {showChapters && <Action ref={chaptersButton} overlay label={t('player:chapters')} press={() => {
      returnFocus.current = chaptersButton.current; setOpen('chapters');
    }} />}
    <Modal visible={open !== null} transparent onRequestClose={() => setOpen(null)} onDismiss={() => returnFocus.current?.requestTVFocus?.()}>
      <View className="flex-1 items-end">
        <View className="h-full w-1/2 gap-3 bg-canvas" style={insets}>
          <View className="flex-row items-center justify-between gap-2">
            <Text accessibilityRole="header" className="flex-1 text-osd text-xl font-semibold">{menuTitle}</Text>
            <Action overlay preferred label={t('common:close')} press={() => setOpen(null)} />
          </View>
          {!current && !error && <Text className="text-osd text-lg">{t('player:opening')}</Text>}
          {open === 'chapters' && current && showChapters && <FlatList data={chapters} extraData={active}
            contentContainerStyle={{ gap: 8, padding: 2 }} keyExtractor={(_, index) => String(index)}
            renderItem={({ item, index }) => <Action overlay checked={index === active}
              label={formatPlaybackTime(item.start) + ' · ' + (item.title.trim() || t('player:numberedChapter', { number: index + 1 }))}
              press={() => { seek(item.start); setOpen(null); }} />} />}
          {open === 'tracks' && <ScrollView contentContainerStyle={{ gap: 8, padding: 2 }}>
            {error ? <>
              <Text accessibilityRole="alert" className="text-osd text-lg">{error}</Text>
              <Action overlay label={t('common:retry')} press={() => void load()} />
            </> : null}
            {current && audio.length > 1 && <>
              <Text accessibilityRole="header" className="text-osd text-lg">{t('player:audioTrack')}</Text>
              {audio.map(option)}
            </>}
            {current && subtitles.length > 0 && <>
              <Text accessibilityRole="header" className="text-osd text-lg">{t('player:subtitleTrack')}</Text>
              <Action overlay label={t('common:off')} checked={!subtitles.some(track => track.selected)}
                press={() => void load({ kind: 'subtitle', id: 0 })} />
              {subtitles.map(option)}
            </>}
          </ScrollView>}
        </View>
      </View>
    </Modal>
  </View>;
}

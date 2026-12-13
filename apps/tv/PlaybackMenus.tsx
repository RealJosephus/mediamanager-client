import { formatPlaybackTime, i18n, mediaLanguageName, mediaTrackLabel } from '@mediamanager/i18n';
import { useMessages } from '@mediamanager/i18n/react';
import { requireOptionalNativeModule } from 'expo';
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { findNodeHandle, FlatList, Modal, ScrollView, StyleSheet, Text, View, type PressableInstance } from 'react-native';
import type { PlaybackTrack, PlaybackTracks, TrackKind } from '../tauri/playback/tracks';
import { sleepLabel, sleepPresets, type SleepPreset } from '@mediamanager/app-state/music';
import type { SourceChapter, QualityOption, SourceAudioTrack, SourceExternalSubtitle } from '@mediamanager/plugin-sdk';
import { Action } from './Action';

const systemNames = requireOptionalNativeModule<{ displayLanguage(tag: string, locale: string): string | null }>('TVPlayback');
const styles = StyleSheet.create({
  backdrop: { flex: 1, alignItems: 'flex-end', backgroundColor: 'rgba(0, 0, 0, 0.55)' },
  panel: { backgroundColor: 'rgba(18, 18, 20, 0.94)' },
  errorBox: { backgroundColor: '#3a1212', borderRadius: 8, paddingHorizontal: 12, paddingVertical: 8 },
  errorText: { color: '#ffd2cf' },
});

export interface TrackControls {
  playbackTracks(): Promise<string>;
  selectPlaybackTrack(revision: number, subtitle: boolean, id: number): Promise<void>;
}

export interface LibraryAudioControls {
  tracks: readonly SourceAudioTrack[];
  selected(list: PlaybackTracks): number | undefined;
  select(index: number, list: PlaybackTracks): Promise<void>;
  delay(milliseconds: number, revision: number): Promise<void>;
  milliseconds(): number;
}

export type SleepMenu = { selected: SleepPreset; select(value: SleepPreset): void };

export function PlaybackMenus({ quality, sleep, bookChapters, onChapters, onAnchor, hideChapters, libraryAudio, surface, revision, insets, chapterTime, seek, onOpenChange, onInteract, external, loadExternal, attachedSubtitles }: {
  sleep?: SleepMenu;
  bookChapters?: readonly SourceChapter[];
  onChapters?: (chapters: readonly SourceChapter[] | undefined) => void;
  onAnchor?: (tag: number | undefined) => void;
  hideChapters?: boolean;
  quality?: { options: readonly QualityOption[]; selected: string; select(id: string): void };
  libraryAudio?: LibraryAudioControls;
  surface: RefObject<TrackControls | null>; revision: number;
  insets: { paddingHorizontal: number; paddingVertical: number };
  chapterTime?: number; seek: (seconds: number) => void;
  onOpenChange?: (isOpen: boolean) => void;
  onInteract?: () => void;
  external?: readonly SourceExternalSubtitle[];
  attachedSubtitles?: ReadonlyMap<number, number>;
  loadExternal?: (revision: number, entry: SourceExternalSubtitle) => Promise<number>;
}) {
  const t = useMessages();
  const [list, setList] = useState<PlaybackTracks>();
  const [error, setError] = useState('');
  const [open, setOpen] = useState<'tracks' | 'chapters' | 'quality' | 'sleep' | null>(null);
  type FocusButton = PressableInstance & { requestTVFocus?(): void };
  const tracksButton = useRef<FocusButton>(null), chaptersButton = useRef<FocusButton>(null);
  const sleepButton = useRef<FocusButton>(null);
  const qualityButton = useRef<FocusButton>(null);
  const returnFocus = useRef<FocusButton | null>(null);
  const pending = useRef<symbol | null>(null);
  type TrackChoice = { kind: TrackKind; id: number } | SourceExternalSubtitle | { audioIndex: number } | { delay: number };
  const queuedChoice = useRef<TrackChoice | null>(null);
  const loadedExternal = useRef(new Map<number, number>());
  const wasOpen = useRef(false);

  const load = useCallback(async (choice?: TrackChoice) => {
    const handle = surface.current;
    if (!handle || !revision) return;
    if (pending.current) {
      if (choice) queuedChoice.current = choice;
      return;
    }
    const request = Symbol();
    pending.current = request;
    let currentChoice = choice;
    try {
      while (pending.current === request) {
        if (currentChoice && 'audioIndex' in currentChoice) {
          const tracks: PlaybackTracks = JSON.parse(await handle.playbackTracks());
          if (tracks.revision !== revision) throw new Error(t('player:stateUnavailable'));
          await libraryAudio?.select(currentChoice.audioIndex, tracks);
        } else if (currentChoice && 'delay' in currentChoice) {
          await libraryAudio?.delay(currentChoice.delay, revision);
        } else if (currentChoice && 'kind' in currentChoice) {
          await handle.selectPlaybackTrack(revision, currentChoice.kind === 'subtitle', currentChoice.id);
        } else if (currentChoice && loadExternal) {
          const id = await loadExternal(revision, currentChoice);
          if (pending.current === request) loadedExternal.current.set(currentChoice.index, id);
        }
        const result: PlaybackTracks = JSON.parse(await handle.playbackTracks());
        if (pending.current === request && result.revision === revision) {
          setList(result);
          setError('');
        }
        const nextChoice = queuedChoice.current;
        queuedChoice.current = null;
        if (!nextChoice) break;
        currentChoice = nextChoice;
      }
    } catch (reason) {
      queuedChoice.current = null;
      if (pending.current === request) setError(reason instanceof Error && reason.message ? reason.message : t('player:stateUnavailable'));
    } finally {
      if (pending.current === request) pending.current = null;
    }
  }, [revision, surface, t, loadExternal, libraryAudio]);

  useEffect(() => {
    setError('');
    queuedChoice.current = null;
    loadedExternal.current.clear();
    void load();
    return () => { pending.current = null; queuedChoice.current = null; };
  }, [load]);

  useEffect(() => {
    const isOpen = open !== null;
    onOpenChange?.(isOpen);
    if (wasOpen.current && !isOpen) {
      // Android Modal does not emit onDismiss; restore focus explicitly after close.
      const frame = requestAnimationFrame(() => returnFocus.current?.requestTVFocus?.());
      wasOpen.current = false;
      return () => cancelAnimationFrame(frame);
    }
    wasOpen.current = isOpen;
  }, [open, onOpenChange]);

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
  const showTracks = !!libraryAudio || audio.length > 1 || subtitles.length > 0 || !!external?.length || Boolean(error);
  const chapters = hideChapters ? [] : bookChapters?.length ? bookChapters : list?.chapters ?? [];
  useEffect(() => onChapters?.(current && !hideChapters ? list?.chapters : undefined), [onChapters, current, list, hideChapters]);
  const showChapters = chapterTime !== undefined && chapters.length > 0;
  const selectedQuality = quality?.options.find(entry => entry.id === quality.selected);
  const qualityLabel = (entry: QualityOption) => entry.original ? t('library:originalQuality')
    : entry.auto && entry.deliveryKind !== 'rendition' ? t('common:automatic') : entry.label;
  useEffect(() => {
    const first = tracksButton.current ?? chaptersButton.current ?? qualityButton.current ?? sleepButton.current;
    onAnchor?.(first ? findNodeHandle(first) ?? undefined : undefined);
  }, [showTracks, showChapters, !!selectedQuality, quality?.options.length, !!sleep, onAnchor]);
  if (!showTracks && !showChapters && !selectedQuality && !sleep && !open) return null;
  const next = open === 'chapters' && chapterTime !== undefined ? chapters.findIndex(c => c.start > chapterTime) : -1;
  const active = (next < 0 ? chapters.length : next) - 1;
  const menuTitle = open === 'sleep' ? 'Sleep timer' : t(open === 'chapters' ? 'player:chapters' : open === 'quality' ? 'library:quality' : 'player:audioAndSubtitles');
  const option = (track: PlaybackTrack & { label: string }) => <Action key={track.kind + track.id} overlay
    label={track.label} checked={track.selected} press={() => { onInteract?.(); void load(track); }} />;
  return <View className="flex-row flex-wrap gap-3">
    {showTracks && <Action ref={tracksButton} overlay onFocus={onInteract} label={t('player:audioAndSubtitles')} press={() => {
      onInteract?.(); returnFocus.current = tracksButton.current; setOpen('tracks');
    }} />}
    {showChapters && <Action ref={chaptersButton} overlay onFocus={onInteract} label={t('player:chapters')} press={() => {
      onInteract?.(); returnFocus.current = chaptersButton.current; setOpen('chapters');
    }} />}
    {quality && selectedQuality && (quality.options.length > 1 ?
      <Action ref={qualityButton} overlay onFocus={onInteract} label={t('library:quality')} press={() => {
        onInteract?.(); returnFocus.current = qualityButton.current; setOpen('quality');
      }} /> :
      <Text className="self-center text-osd text-lg px-3 py-1 rounded-xl" style={styles.panel}>{qualityLabel(selectedQuality)}</Text>)}
    {sleep && <Action ref={sleepButton} overlay onFocus={onInteract}
      label={'Sleep timer' + (sleep.selected ? ' · ' + sleepLabel(sleep.selected) : '')} press={() => {
        onInteract?.(); returnFocus.current = sleepButton.current; setOpen('sleep');
      }} />}
    <Modal visible={open !== null} transparent onRequestClose={() => setOpen(null)} onDismiss={() => returnFocus.current?.requestTVFocus?.()}>
      <View style={styles.backdrop}>
        <View className="h-full w-1/2 gap-3" style={[styles.panel, insets]}>
          <View className="flex-row items-center justify-between gap-2">
            <Text accessibilityRole="header" className="flex-1 text-osd text-xl font-semibold">{menuTitle}</Text>
            <Action overlay preferred label={t('common:close')} press={() => setOpen(null)} />
          </View>
          {open === 'sleep' && sleep && <ScrollView contentContainerStyle={{ gap: 8, padding: 2 }}>
            {sleepPresets.map(value => <Action key={value} overlay label={sleepLabel(value)} checked={sleep.selected === value}
              press={() => { onInteract?.(); sleep.select(value); setOpen(null); }} />)}
          </ScrollView>}
          {open !== 'sleep' && open !== 'quality' && !current && !error && <Text className="text-osd text-lg">{t('player:opening')}</Text>}
          {open === 'quality' && quality && <ScrollView contentContainerStyle={{ gap: 8, padding: 2 }}>
            {quality.options.map(entry => <Action key={entry.id} overlay label={qualityLabel(entry)} checked={entry.id === quality.selected}
              press={() => {
                onInteract?.();
                setOpen(null);
                if (entry.id !== quality.selected) quality.select(entry.id);
              }} />)}
          </ScrollView>}
          {open === 'chapters' && current && showChapters && <FlatList data={chapters} extraData={active}
            contentContainerStyle={{ gap: 8, padding: 2 }} keyExtractor={(_, index) => String(index)}
            renderItem={({ item, index }) => <Action overlay tabularNums checked={index === active}
              label={formatPlaybackTime(item.start) + ' · ' + (item.title.trim() || t('player:numberedChapter', { number: index + 1 }))}
              press={() => { seek(item.start); setOpen(null); }} />} />}
          {open === 'tracks' && <ScrollView contentContainerStyle={{ gap: 8, padding: 2 }}>
            {error ? <View style={styles.errorBox} className="gap-2">
              <Text accessibilityRole="alert" style={styles.errorText} className="text-lg">{error}</Text>
              <Action overlay label={t('common:retry')} press={() => void load()} />
            </View> : null}
            {current && libraryAudio && list && <>
              <Text accessibilityRole="header" className="text-osd text-lg">{t('player:audioTrack')}</Text>
              {libraryAudio.tracks.map((track, ordinal) => <Action key={track.index} overlay
                label={mediaTrackLabel(track, ordinal + 1)} checked={libraryAudio.selected(list) === track.index}
                press={() => { onInteract?.(); void load({ audioIndex: track.index }); }} />)}
              <Text className="text-osd">{t('player:audioDelay')} · {libraryAudio.milliseconds()}</Text>
              <View className="flex-row gap-2">{[-10, 10].map(delta => <Action key={delta} overlay
                label={t('player:milliseconds', { value: delta > 0 ? '+' + delta : String(delta) })}
                press={() => { onInteract?.(); void load({ delay: libraryAudio.milliseconds() + delta }); }} />)}</View>
            </>}
            {current && !libraryAudio && audio.length > 1 && <>
              <Text accessibilityRole="header" className="text-osd text-lg">{t('player:audioTrack')}</Text>
              {audio.map(option)}
            </>}
            {current && (subtitles.length > 0 || !!external?.length) && <>
              <Text accessibilityRole="header" className="text-osd text-lg">{t('player:subtitleTrack')}</Text>
              <Action overlay label={t('common:off')} checked={!subtitles.some(track => track.selected)}
                press={() => { onInteract?.(); void load({ kind: 'subtitle', id: 0 }); }} />
              {subtitles.map(option)}
              {external?.filter(track => !subtitles.some(subtitle => subtitle.id ===
                (attachedSubtitles?.get(track.index) ?? loadedExternal.current.get(track.index)))).map(track =>
                <Action key={`external-${track.index}`} overlay label={mediaTrackLabel(track, track.index)} checked={false}
                  press={() => { onInteract?.(); void load(track); }} />)}
            </>}
          </ScrollView>}
        </View>
      </View>
    </Modal>
  </View>;
}

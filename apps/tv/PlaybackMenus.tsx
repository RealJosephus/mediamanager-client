import { rateSteps, usePlaybackLevels, type LevelController } from '@mediamanager/app-state/playback-levels';
import { audioPanels, OsdMenuButtons, playerPanels, type OsdActions } from '@mediamanager/app-state/player-controls';
import { qualityLabel } from '@mediamanager/app-state/renditions';
import { audioTrackLabels, displayTrack, type TrackLabel } from '@mediamanager/app-state/video';
import { delayLimitMs, useTrackDelay, type TrackDelays } from '@mediamanager/app-state/track-delay';
import { formatPlaybackTime, i18n, mediaLanguageName, mediaTrackLabel, orderMediaTracks } from '@mediamanager/i18n';
import { deviceTrackPreferences, useMessages } from '@mediamanager/i18n/react';
import { requireOptionalNativeModule } from 'expo';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { Text } from './LocalizedText';
import { FlatList, ScrollView, StyleSheet, TextInput, View } from 'react-native';
import { Modal, type FocusButton } from './LocalizedModal';
import type { PlaybackTrack, PlaybackTracks, TrackKind } from '../tauri/playback/tracks';
import { sleepLabel, sleepPresets, type SleepPreset } from '@mediamanager/app-state/music';
import type { SourceChapter, QualityOption, SourceAudioTrack, SourceExternalSubtitle } from '@mediamanager/plugin-sdk';
import { Action, PanelHeading, actionListContent } from './Action';
import { sourceTracks } from './source-tracks';

const systemNames = requireOptionalNativeModule<{ displayLanguage(tag: string, locale: string): string | null }>('TVPlayback');
const styles = StyleSheet.create({
  backdrop: { flex: 1, alignItems: 'flex-end', backgroundColor: 'rgba(0, 0, 0, 0.55)' },
  panel: { backgroundColor: 'rgba(18, 18, 20, 0.94)' },
  errorBox: { backgroundColor: '#3a1212', borderRadius: 8, paddingHorizontal: 12, paddingVertical: 8 },
  errorText: { color: '#ffd2cf' },
});

export interface TrackControls {
  playbackTracks(): Promise<string>;
  trackDelay(revision: number, subtitle: boolean, milliseconds: number): Promise<void>;
  selectPlaybackTrack(revision: number, subtitle: boolean, id: number): Promise<void>;
}

export interface LibraryAudioControls {
  tracks: readonly SourceAudioTrack[];
  selected(list: PlaybackTracks): number | undefined;
  select(index: number, list: PlaybackTracks): Promise<void>;
}

export type SleepMenu = { selected: SleepPreset; select(value: SleepPreset): void };

function TrackDelay({ kind, revision, surface, delays }: {
  kind: TrackKind; revision: number; surface: RefObject<TrackControls | null>; delays: TrackDelays;
}) {
  const t = useMessages(), label = t(kind === 'audio' ? 'player:audioDelay' : 'player:subtitleDelay');
  const input = useTrackDelay(delays[kind], async ms => {
    const handle = surface.current;
    if (!handle) throw new Error(t('player:stateUnavailable'));
    await handle.trackDelay(revision, kind === 'subtitle', ms);
    if (surface.current === handle) delays[kind] = ms;
  });
  const units = (amount: number) => t('player:milliseconds', { value: amount > 0 ? '+' + amount : String(amount) });
  return <View className="gap-2 py-2">
    <Text accessibilityRole="header" className="text-osd text-lg">{label}</Text>
    <View className="flex-row items-center gap-3">
      <TextInput accessibilityLabel={label} value={input.text} onChangeText={value => input.edit(value)}
        onSubmitEditing={() => input.submit()} autoCorrect={false} selectTextOnFocus returnKeyType="done"
        style={{ minWidth: 140, fontVariant: ['tabular-nums'] }}
        className="bg-stage text-ink border-2 border-secondary focus:border-white rounded-lg px-4 py-2 text-xl" />
      <Action overlay label={t('common:apply')} disabled={input.value === undefined} press={() => input.submit()} />
    </View>
    <View className="flex-row flex-wrap items-center gap-3">
      <Action overlay label={units(-10)} accessibilityLabel={label + ' · ' + units(-10)} disabled={input.value === -delayLimitMs} press={() => input.step(-10)} />
      <Action overlay label={units(10)} accessibilityLabel={label + ' · ' + units(10)} disabled={input.value === delayLimitMs} press={() => input.step(10)} />
      <Action overlay label={t('player:resetDelay')} accessibilityLabel={label + ' · ' + t('player:resetDelay')} press={() => input.submit(0)} />
    </View>
    {input.error && <Text accessibilityRole="alert" style={styles.errorText} className="text-lg">{t(input.error)}</Text>}
  </View>;
}

type Menu = 'tracks' | 'chapters' | 'quality' | 'sleep' | 'levels';

export function PlaybackMenus({ children, quality, audioOnly, sleep, levels, delays, expectTracks, temporary, manualSubtitle, bookChapters, onChapters, timeline, hideChapters, libraryAudio, surface, revision, insets, chapterTime, seek, onOpenChange, onInteract, external, loadExternal, attachedSubtitles, stream, subtitleLabels }: {
  children?(actions: OsdActions): ReactNode;
  audioOnly?: boolean;
  sleep?: SleepMenu;
  levels?: LevelController;
  expectTracks?: boolean;
  temporary?: boolean;
  manualSubtitle?(): void;
  delays?: TrackDelays;
  bookChapters?: readonly SourceChapter[];
  onChapters?: (chapters: readonly SourceChapter[] | undefined) => void;
  timeline?: number;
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
  stream?: import('@mediamanager/plugin-sdk').SourcePreparedStream;
  subtitleLabels?: ReadonlyMap<number, TrackLabel>;
  loadExternal?: (revision: number, entry: SourceExternalSubtitle) => Promise<number>;
}) {
  const t = useMessages();
  const values = usePlaybackLevels(levels);
  const showLevels = levels && (values.rate !== undefined || values.volume !== undefined || values.muted !== undefined);
  const [list, setList] = useState<PlaybackTracks>();
  const [error, setError] = useState('');
  const [open, setOpen] = useState<Menu | null>(null);
  const tracksButton = useRef<FocusButton>(null), chaptersButton = useRef<FocusButton>(null);
  const levelButton = useRef<FocusButton>(null);
  const sleepButton = useRef<FocusButton>(null);
  const qualityButton = useRef<FocusButton>(null);
  const returnFocus = useRef<FocusButton | null>(null);
  const pending = useRef<symbol | null>(null);
  type TrackChoice = { kind: TrackKind; id: number } | SourceExternalSubtitle | { audioIndex: number };
  const queuedChoice = useRef<TrackChoice | null>(null);
  const loadedExternal = useRef(new Map<number, number>());

  const load = useCallback(async (choice?: TrackChoice) => {
    if (choice && !('audioIndex' in choice) && (!('kind' in choice) || choice.kind === 'subtitle')) manualSubtitle?.();
    let received = false;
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
        } else if (currentChoice && 'kind' in currentChoice) {
          await handle.selectPlaybackTrack(revision, currentChoice.kind === 'subtitle', currentChoice.id);
        } else if (currentChoice && loadExternal) {
          const id = await loadExternal(revision, currentChoice);
          if (pending.current === request) loadedExternal.current.set(currentChoice.index, id);
        }
        const result: PlaybackTracks = JSON.parse(await handle.playbackTracks());
        if (pending.current === request && result.revision === revision && (!expectTracks || result.tracks.length)) {
          received = true;
          setList(result);
          setError('');
        }
        const nextChoice = queuedChoice.current;
        queuedChoice.current = null;
        if (!nextChoice) break;
        currentChoice = nextChoice;
      }
    } catch {
      queuedChoice.current = null;
      if (pending.current === request) setError(currentChoice ? t('library:trackError') : t('player:stateUnavailable'));
    } finally {
      if (pending.current === request) pending.current = null;
    }
    return received;
  }, [revision, surface, t, loadExternal, libraryAudio, expectTracks, manualSubtitle]);

  useEffect(() => {
    setError('');
    queuedChoice.current = null;
    loadedExternal.current.clear();
    if (!revision) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    // Fabric can detach and reattach the surface between the first clock sample
    // and the menu effect. Never keep a list from a different decoder revision.
    async function read(remaining: number) {
      const current = await load();
      if (!active || current) return;
      if (remaining > 0) timer = setTimeout(() => void read(remaining - 1), 250);
      else if (!pending.current) setError(value => value || t('player:stateUnavailable'));
    }
    void read(8);
    return () => { active = false; clearTimeout(timer); pending.current = null; queuedChoice.current = null; };
  }, [load, revision, t, temporary]);

  useLayoutEffect(() => { onOpenChange?.(open !== null); }, [open, onOpenChange]);

  const locale = i18n.resolvedLanguage ?? i18n.language;
  const audioLabels = useMemo(() => audioTrackLabels(stream?.audioTracks ?? []), [stream, locale]);
  const labelled = useMemo(() => {
    const captions = new Map<number, TrackLabel>();
    const names = new Map<number, string>();
    if (stream && list) {
      const { audio, subtitle } = sourceTracks(list, stream, attachedSubtitles ?? new Map());
      for (const [index, row] of audioLabels) {
        const id = audio.id(index);
        if (id !== undefined) names.set(id, row.label);
      }
      for (const [index, row] of subtitleLabels ?? []) {
        const id = subtitle.id(index);
        if (id !== undefined) captions.set(id, row);
      }
    }
    return (list?.tracks ?? []).map(track => {
      const name = track.kind === 'audio' && names.get(track.id);
      if (name) return { ...track, label: name };
      let language = mediaLanguageName(track.language);
      if (language && language === track.language?.trim()) language = systemNames?.displayLanguage(language, locale) || language;
      const row = track.kind === 'subtitle' && captions.get(track.id);
      if (row) return { ...track, language: row.language ?? track.language, title: row.title ?? track.title, label: displayTrack(row) };
      return { ...track, label: mediaTrackLabel(track, track.id, language) };
    });
  }, [list, locale, audioLabels, subtitleLabels, stream, attachedSubtitles]);
  const audio = labelled.filter(track => track.kind === 'audio');
  const subtitles = labelled.filter(track => track.kind === 'subtitle');
  // Keep the focusable trigger when the decoder reopens this title. Only the new track IDs can be selected.
  const current = list?.revision === revision;
  const showTracks = !!expectTracks || !!libraryAudio || audio.length > 1 || !!delays && audio.length > 0 || subtitles.length > 0 || !!external?.length || Boolean(error);
  const chapters = hideChapters ? [] : bookChapters?.length ? bookChapters : list?.chapters ?? [];
  useEffect(() => onChapters?.(current && !hideChapters ? list?.chapters : undefined), [onChapters, current, list, hideChapters]);
  const showChapters = chapterTime !== undefined && chapters.length > 0;
  const selectedQuality = quality?.options.find(entry => entry.id === quality.selected);
  const buttons = { tracks: tracksButton, chapters: chaptersButton, quality: qualityButton, levels: levelButton, sleep: sleepButton };
  const visible = { tracks: showTracks, chapters: showChapters, quality: selectedQuality && quality && quality.options.length > 1,
    levels: showLevels, sleep };
  const panels = {
    tracks: playerPanels.tracks, chapters: playerPanels.chapterList, levels: playerPanels.settings,
    quality: audioOnly ? audioPanels.quality : playerPanels.quality,
    sleep: audioPanels.sleep,
  } as const;
  function trigger(key: Menu) {
    return {
      ref: buttons[key], iconOnly: true, icon: panels[key].icon, overlay: true, onFocus: onInteract,
      label: t(panels[key].label) + (key === 'sleep' && sleep?.selected ? ' · ' + sleepLabel(sleep.selected, t) : ''),
      press() {
        onInteract?.();
        returnFocus.current = buttons[key].current;
        setOpen(key);
        if (key === 'tracks') void load();
      },
      nextFocusUp: timeline,
    };
  }
  if (!children && !Object.values(visible).some(Boolean) && !open) return null;
  const next = open === 'chapters' && chapterTime !== undefined ? chapters.findIndex(c => c.start > chapterTime) : -1;
  const active = (next < 0 ? chapters.length : next) - 1;
  const menuTitle = open ? t(panels[open].label) : '';
  const option = (track: PlaybackTrack & { label: string }) => <Action key={track.kind + track.id} overlay
    label={temporary && track.kind === 'subtitle' && track.selected ? t('player:rewoundSubtitle', { track: track.label }) : track.label} checked={track.selected} press={() => { onInteract?.(); void load(track); }} />;
  const rewindTrack = temporary && current && subtitles.find(track => track.selected);
  function subtitleOptions() {
    const sidecars = (external ?? []).filter(track => !subtitles.some(subtitle => subtitle.id ===
      (attachedSubtitles?.get(track.index) ?? loadedExternal.current.get(track.index))))
      .map(track => {
        const row = subtitleLabels?.get(track.index);
        return { ...track, title: track.title ?? row?.title, language: track.language ?? row?.language,
          label: row ? displayTrack(row) : mediaTrackLabel(track, track.index) };
      });
    return orderMediaTracks([...subtitles, ...sidecars], 'subtitle', deviceTrackPreferences()).map(track =>
      'kind' in track ? option(track) :
        <Action key={`external-${track.index}`} overlay label={track.label} checked={false}
          press={() => { onInteract?.(); void load(track); }} />);
  }
  const button = (key: Menu) => visible[key] ? <Action {...trigger(key)} /> : null;
  const actions: OsdActions = {
    chapterList: button('chapters'), quality: button('quality'), tracks: button('tracks'),
    settings: button('levels'), sleep: button('sleep'),
    rewind: rewindTrack && <Text numberOfLines={1} className="self-center text-osd text-lg px-3 py-1 rounded-xl" style={styles.panel}>
      {t('player:rewoundSubtitle', { track: rewindTrack.label })}
    </Text>,
  };
  return <>
    {children ? children(actions) : <View className="flex-row flex-wrap gap-3">
      <OsdMenuButtons actions={actions} layout="wide" />
    </View>}
    <Modal visible={open !== null} transparent onRequestClose={() => setOpen(null)} returnFocus={returnFocus}>
      <View style={styles.backdrop}>
        <View className="h-full w-1/2 gap-3" style={[styles.panel, insets]}>
          <PanelHeading title={menuTitle} overlay preferred close={() => setOpen(null)} />
          {open === 'levels' && levels && <ScrollView contentContainerStyle={actionListContent}>
            {values.failed && <Text accessibilityRole="alert" style={styles.errorText} className="text-lg">{t('player:levelFailed')}</Text>}
            {values.volume !== undefined && <View className="flex-row items-center gap-3">
              <Text className="text-lg text-osd">{t('player:volume')}</Text>
              <Text className="text-lg text-osd">{Math.round(values.volume)}%</Text>
            </View>}
            <View className="flex-row flex-wrap gap-3">
              {values.volume !== undefined && [-5, 5].map(delta => {
                const label = delta < 0 ? '−5%' : '+5%';
                return <Action key={label} overlay label={label} accessibilityLabel={t('player:volume') + ' ' + label}
                  disabled={delta < 0 ? values.volume === 0 : values.volume === 100}
                  press={() => { void levels.volume((levels.read().volume ?? 0) + delta); }} />;
              })}
              {values.muted !== undefined && <Action overlay label={t(values.muted || values.volume === 0 ? 'player:unmute' : 'player:mute')}
                press={() => { void levels.toggleMute(); }} />}
            </View>
            {values.rate !== undefined && <>
              <Text className="text-lg text-osd">{t('player:playbackSpeed')}</Text>
              <View className="flex-row flex-wrap gap-3">
                {rateSteps(levels.maximum).reverse().map(rate => <Action key={rate} overlay label={rate.toFixed(1) + '×'}
                  checked={values.rate === rate} press={() => { void levels.update({ rate }); }} />)}
              </View>
            </>}
          </ScrollView>}
          {open === 'sleep' && sleep && <ScrollView contentContainerStyle={actionListContent}>
            {sleepPresets.map(value => <Action key={value} overlay label={sleepLabel(value, t)} checked={sleep.selected === value}
              press={() => { onInteract?.(); sleep.select(value); setOpen(null); }} />)}
          </ScrollView>}
          {(open === 'tracks' || open === 'chapters') && !current && !error && <Text className="text-osd text-lg">{t('player:opening')}</Text>}
          {open === 'quality' && quality && <ScrollView contentContainerStyle={actionListContent}>
            {quality.options.map(entry => <Action key={entry.id} overlay label={qualityLabel(entry, t)} checked={entry.id === quality.selected}
              press={() => {
                onInteract?.();
                setOpen(null);
                if (entry.id !== quality.selected) quality.select(entry.id);
              }} />)}
          </ScrollView>}
          {open === 'chapters' && current && showChapters && <FlatList data={chapters} extraData={active}
            contentContainerStyle={actionListContent} keyExtractor={(_, index) => String(index)}
            renderItem={({ item, index }) => <Action overlay tabularNums checked={index === active}
              label={formatPlaybackTime(item.start) + ' · ' + (item.title.trim() || t('player:numberedChapter', { number: index + 1 }))}
              press={() => { seek(item.start); setOpen(null); }} />} />}
          {open === 'tracks' && <ScrollView contentContainerStyle={actionListContent}>
            {error ? <View style={styles.errorBox} className="gap-2">
              <Text accessibilityRole="alert" style={styles.errorText} className="text-lg">{error}</Text>
              <Action overlay label={t('common:retry')} press={() => void load()} />
            </View> : null}
            {current && libraryAudio && list && <>
              <Text accessibilityRole="header" className="text-osd text-lg">{t('player:audioTrack')}</Text>
              {orderMediaTracks(libraryAudio.tracks.map((track, ordinal) => ({ ...track,
                label: audioLabels.get(track.index)?.label ?? mediaTrackLabel(track, ordinal + 1),
              })), 'audio', deviceTrackPreferences()).map(track => <Action key={track.index} overlay
                label={track.label} checked={libraryAudio.selected(list) === track.index}
                press={() => { onInteract?.(); void load({ audioIndex: track.index }); }} />)}
            </>}
            {current && !libraryAudio && audio.length > 0 && <>
              <Text accessibilityRole="header" className="text-osd text-lg">{t('player:audioTrack')}</Text>
              {orderMediaTracks(audio, 'audio', deviceTrackPreferences()).map(option)}
            </>}
            {current && (subtitles.length > 0 || !!external?.length) && <>
              <Text accessibilityRole="header" className="text-osd text-lg">{t('player:subtitleTrack')}</Text>
              <Action overlay label={t('common:off')} checked={!subtitles.some(track => track.selected)}
                press={() => { onInteract?.(); void load({ kind: 'subtitle', id: 0 }); }} />
              {subtitleOptions()}
            </>}
            {current && delays && (audio.length > 0 || !!libraryAudio) &&
              <TrackDelay key={'audio-' + revision} surface={surface} revision={revision} delays={delays} kind="audio" />}
            {current && delays && (subtitles.length > 0 || !!external?.length) &&
              <TrackDelay key={'sub-' + revision} surface={surface} revision={revision} delays={delays} kind="subtitle" />}
          </ScrollView>}
        </View>
      </View>
    </Modal>
  </>;
}

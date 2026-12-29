import { rateSteps, usePlaybackLevels, type LevelController } from '@mediamanager/app-state/playback-levels';
import { audioPanels, OsdMenuButtons, playerPanels, type OsdActions } from '@mediamanager/app-state/player-controls';
import { qualityLabel } from '@mediamanager/app-state/renditions';
import { audioTrackLabels, displayTrack, type TrackLabel } from '@mediamanager/app-state/video';
import { trackMenuOptions } from '@mediamanager/app-state/choice-search';
import { ChoiceResults } from './ChoiceResults';
import { delayLimitMs, useTrackDelay, type TrackDelays } from '@mediamanager/app-state/track-delay';
import { defaultSubtitleLayout, type SubtitleLayout } from '@mediamanager/app-state/subtitle-layout';
import { i18n, mediaLanguageName, mediaTrackLabel, orderMediaTracks } from '@mediamanager/i18n';
import { chapterIndexAt, chapterOption } from '@mediamanager/app-state/timeline';
import { deviceTrackPreferences, useMessages } from '@mediamanager/i18n/react';
import { requireOptionalNativeModule } from 'expo';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { Text } from './LocalizedText';
import { FlatList, ScrollView, StyleSheet, View } from 'react-native';
import { PlaybackDelay } from './PlaybackDelay';
import { Modal, type FocusButton } from './LocalizedModal';
import type { PlaybackTracks, SubtitleCommand, TrackKind } from '../tauri/playback/tracks';
import { sleepLabel, sleepPresets, type SleepPreset } from '@mediamanager/app-state/music';
import type { SourceChapter, QualityOption, SourceAudioTrack, SourceExternalSubtitle } from '@mediamanager/plugin-sdk';
import { Action, PanelHeading, actionListContent } from './Action';
import { confirmedAudio, sourceTracks } from './source-tracks';

const systemNames = requireOptionalNativeModule<{ displayLanguage(tag: string, locale: string): string | null }>('TVPlayback');
const styles = StyleSheet.create({
  backdrop: { flex: 1, alignItems: 'flex-end', backgroundColor: 'rgba(0, 0, 0, 0.55)' },
  panel: { backgroundColor: 'rgba(18, 18, 20, 0.94)' },
  errorBox: { backgroundColor: '#3a1212', borderRadius: 8, paddingHorizontal: 12, paddingVertical: 8 },
  errorText: { color: '#ffd2cf' },
});

export interface TrackControls {
  playbackTracks(): Promise<string>;
  subtitleControl(revision: number, request: string): Promise<number>;
  trackDelay(revision: number, subtitle: boolean, milliseconds: number): Promise<void>;
  selectPlaybackTrack(revision: number, subtitle: boolean, id: number): Promise<void>;
}

export function controlSubtitles(handle: TrackControls, revision: number, command: SubtitleCommand) {
  return handle.subtitleControl(revision, JSON.stringify(command));
}

export interface LibraryAudioControls {
  rows(list: PlaybackTracks): readonly SourceAudioTrack[];
  selected(list: PlaybackTracks): number | undefined;
  select(index: number, list: PlaybackTracks): Promise<void>;
}

export type SleepMenu = { selected: SleepPreset; select(value: SleepPreset): void };

function TrackDelay({ kind, revision, surface, delays, saved }: {
  kind: TrackKind | 'secondary'; revision: number; surface: RefObject<TrackControls | null>; delays: TrackDelays;
  saved?(): void;
}) {
  const t = useMessages(), label = t(kind === 'audio' ? 'player:audioDelay' : kind === 'secondary' ? 'player:secondarySubtitleDelay' : 'player:subtitleDelay');
  const input = useTrackDelay(delays[kind] ?? 0, async ms => {
    const handle = surface.current;
    if (!handle) throw new Error(t('player:stateUnavailable'));
    if (kind === 'secondary') await controlSubtitles(handle, revision, { action: 'delay', milliseconds: ms });
    else await handle.trackDelay(revision, kind === 'subtitle', ms);
    if (surface.current === handle) {
      delays[kind] = ms;
      saved?.();
    }
  });
  const units = (amount: number) => t('player:milliseconds', { value: amount > 0 ? '+' + amount : String(amount) });
  return <PlaybackDelay label={label} value={input.text} change={value => input.edit(value)}
    apply={{ submit: () => input.submit(), disabled: input.value === undefined }}
    decrease={{ label: units(-10), press: input.value === -delayLimitMs ? undefined : () => input.step(-10) }}
    increase={{ label: units(10), press: input.value === delayLimitMs ? undefined : () => input.step(10) }}
    reset={() => input.submit(0)} error={input.error && t(input.error)} />;
}

function SubtitleOffset({ value, label, apply }: { value: number; label: string; apply(value: number): void }) {
  const [text, setText] = useState(String(value));
  useEffect(() => { setText(String(value)); }, [value]);
  const number = /^[+-]?\d+$/.test(text.trim()) ? Number(text) : NaN;
  const valid = Number.isInteger(number) && Math.abs(number) <= 90;
  const change = (next: number) => { setText(String(next)); apply(next); };
  return <PlaybackDelay label={label + ' (−90% … +90%)'} value={text} change={setText}
    apply={{ submit: () => { if (valid) change(number); }, disabled: !valid }}
    decrease={{ label: '−1%', press: valid && number > -90 ? () => change(number - 1) : undefined }}
    increase={{ label: '+1%', press: valid && number < 90 ? () => change(number + 1) : undefined }}
    reset={() => change(0)} />;
}

function SubtitleSettings({ layout, change, swap }: { layout: SubtitleLayout; change(value: SubtitleLayout): void; swap(): void }) {
  const t = useMessages();
  return <>
    <Action overlay label={t('player:swapSubtitles')} press={swap} />
    <Text accessibilityRole="header" className="text-osd text-lg">{t('player:subtitleLayout')}</Text>
    <View className="flex-row flex-wrap gap-3">
      {([['auto', 'player:layoutAuto'], ['original', 'player:layoutOriginal'], ['split', 'player:layoutSplit'],
        ['bar', 'player:layoutBar']] as const).map(([mode, label]) => <Action key={mode} overlay label={t(label)}
        checked={layout.mode === mode} press={() => change({ ...layout, mode })} />)}
    </View>
    <Text accessibilityRole="header" className="text-osd text-lg">{t('player:subtitleLock')}</Text>
    <View className="flex-row flex-wrap gap-3">
      {([['none', 'player:lockNone'], ['primary', 'player:lockPrimary'], ['secondary', 'player:lockSecondary']] as const)
        .map(([lock, label]) => <Action key={lock} overlay label={t(label)}
          checked={layout.lock === lock} press={() => change({ ...layout, lock })} />)}
    </View>
    <SubtitleOffset label={t('player:primaryMargin')} value={layout.primaryMargin} apply={primaryMargin => change({ ...layout, primaryMargin })} />
    <SubtitleOffset label={t('player:secondaryMargin')} value={layout.secondaryMargin} apply={secondaryMargin => change({ ...layout, secondaryMargin })} />
  </>;
}

type Menu = 'tracks' | 'chapters' | 'quality' | 'sleep' | 'levels';

type TrackRow = Omit<TrackLabel, 'title' | 'language'> & {
  title?: string | null; language?: string | null; key: string; selected: boolean; press(): void;
};

function TrackRows({ kind, rows, off }: { kind: TrackKind | 'secondary'; rows: TrackRow[]; off?: TrackRow }) {
  const t = useMessages(), label = t(kind === 'audio' ? 'player:audioTrack' : kind === 'secondary' ? 'player:secondarySubtitleTrack' : 'player:subtitleTrack');
  const sorted = orderMediaTracks(rows, kind === 'secondary' ? 'subtitle' : kind, deviceTrackPreferences());
  const menu = trackMenuOptions(off ? [off, ...sorted] : sorted, rows);
  return <>
    <Text accessibilityRole="header" className="text-osd text-lg">{label}</Text>
    <ChoiceResults<TrackRow> overlay label={label} {...menu}>
      {(items, first) => items.map((item, index) => <Action key={item.key} overlay ref={index === 0 ? first : undefined}
        label={displayTrack(item)} checked={item.selected} press={item.press} />)}
    </ChoiceResults>
  </>;
}

export function PlaybackMenus({ children, quality, audioOnly, sleep, levels, delays, expectTracks, remoteTracks, temporary, manualSubtitle, onSelection, onSubtitleTiming, bookChapters, onChapters, timeline, hideChapters, libraryAudio, surface, revision, insets, chapterTime, seek, onOpenChange, onInteract, external, loadExternal, attachedSubtitles, stream, edition, subtitleLabels, collision }: {
  children?(actions: OsdActions): ReactNode;
  audioOnly?: boolean;
  sleep?: SleepMenu;
  levels?: LevelController;
  expectTracks?: boolean;
  remoteTracks?: PlaybackTracks;
  temporary?: boolean;
  manualSubtitle?(): void;
  onSelection?(list: PlaybackTracks, kind: TrackKind, confirmedSecondary: boolean): void;
  onSubtitleTiming?(revision: number): void;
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
  edition?: import('@mediamanager/plugin-sdk').SourceMediaVersion;
  subtitleLabels?: ReadonlyMap<number, TrackLabel>;
  loadExternal?: (revision: number, entry: SourceExternalSubtitle, secondary?: boolean) => Promise<number>;
  collision?: boolean;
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
  type TrackChoice = { kind: TrackKind; id: number } | { entry: SourceExternalSubtitle; secondary: boolean }
    | { control: SubtitleCommand } | { audioIndex: number };
  const queuedChoice = useRef<TrackChoice | null>(null);
  const loadedExternal = useRef(new Map<number, number>());

  const load = useCallback(async (choice?: TrackChoice) => {
    if (choice && !('audioIndex' in choice) && (!('kind' in choice) || choice.kind === 'subtitle') &&
        (!('control' in choice) || choice.control.action !== 'layout')) manualSubtitle?.();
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
    const read = async () => JSON.parse(await handle.playbackTracks()) as PlaybackTracks;
    try {
      while (pending.current === request) {
        let confirmedAudioList: PlaybackTracks | undefined;
        if (currentChoice && 'audioIndex' in currentChoice) {
          const tracks = await read();
          if (tracks.revision !== revision || pending.current !== request || handle !== surface.current)
            throw new Error(t('player:stateUnavailable'));
          await libraryAudio?.select(currentChoice.audioIndex, tracks);
        } else if (currentChoice && 'kind' in currentChoice) {
          const { kind, id } = currentChoice;
          await handle.selectPlaybackTrack(revision, kind === 'subtitle', id);
          if (kind === 'audio') confirmedAudioList = await confirmedAudio(revision,
            () => pending.current === request && handle === surface.current, read,
            list => list.tracks.some(track => track.kind === 'audio' && track.id === id && track.selected));
        } else if (currentChoice && 'control' in currentChoice) {
          await controlSubtitles(handle, revision, currentChoice.control);
        } else if (currentChoice && loadExternal) {
          const id = await loadExternal(revision, currentChoice.entry, currentChoice.secondary);
          if (pending.current === request) loadedExternal.current.set(currentChoice.entry.index, id);
        }
        if (pending.current !== request || handle !== surface.current) break;
        const result = confirmedAudioList ?? await read();
        if (pending.current !== request || handle !== surface.current) break;
        if (result.revision === revision && (!expectTracks || result.tracks.length)) {
          received = true;
          if (currentChoice && !('audioIndex' in currentChoice)) {
            const confirmed = 'control' in currentChoice ? currentChoice.control.action === 'select' || currentChoice.control.action === 'swap'
              : 'entry' in currentChoice && currentChoice.secondary;
            onSelection?.(result, 'kind' in currentChoice ? currentChoice.kind : 'subtitle', confirmed);
          }
          setList(result);
          setError('');
        }
        const nextChoice = queuedChoice.current;
        queuedChoice.current = null;
        if (!nextChoice) break;
        currentChoice = nextChoice;
      }
    } catch {
      if (pending.current === request) {
        queuedChoice.current = null;
        setError(currentChoice ? t('library:trackError') : t('player:stateUnavailable'));
      }
    } finally {
      if (pending.current === request) pending.current = null;
    }
    return received;
  }, [revision, surface, t, loadExternal, libraryAudio, expectTracks, manualSubtitle, onSelection]);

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

  useEffect(() => {
    if (remoteTracks?.revision !== revision || pending.current) return;
    setList(remoteTracks);
    setError('');
  }, [remoteTracks, revision]);

  useLayoutEffect(() => { onOpenChange?.(open !== null); }, [open, onOpenChange]);

  const locale = i18n.resolvedLanguage ?? i18n.language;
  const audioLabels = useMemo(() => audioTrackLabels(stream?.audioTracks ?? [],
    edition?.id === stream?.mediaSourceId ? edition : undefined), [stream, edition, locale]);
  const labelled = useMemo(() => {
    const captions = new Map<number, TrackLabel>();
    const names = new Map<number, TrackLabel>();
    if (stream && list) {
      const { audio, subtitle } = sourceTracks(list, stream, attachedSubtitles ?? new Map());
      for (const [index, row] of audioLabels) {
        const id = audio.id(index);
        if (id !== undefined) names.set(id, row);
      }
      for (const [index, row] of subtitleLabels ?? []) {
        const id = subtitle.id(index);
        if (id !== undefined) captions.set(id, row);
      }
    }
    return (list?.tracks ?? []).map(track => {
      const row = (track.kind === 'audio' ? names : captions).get(track.id);
      if (row && !track.sami) return { ...track, ...row, language: row.language ?? track.language, title: row.title ?? track.title };
      let language = mediaLanguageName(track.language);
      if (language && language === track.language?.trim()) language = systemNames?.displayLanguage(language, locale) || language;
      return { ...track, label: mediaTrackLabel(track, track.id, language) };
    });
  }, [list, locale, audioLabels, subtitleLabels, stream, attachedSubtitles]);
  const audio = labelled.filter(track => track.kind === 'audio');
  // Loading one multilingual pair can expose all its mpv siblings at once.
  // Keep the source labels until each selected track has a native binding.
  const attached = new Set(attachedSubtitles?.values());
  const subtitles = labelled.filter(track => track.kind === 'subtitle' &&
    (!stream?.decoderTracks || track.sourceIndex !== undefined || track.sami || attached.has(track.id)));
  // Keep the focusable trigger when the decoder reopens this title. Only the new track IDs can be selected.
  const current = list?.revision === revision;
  const showTracks = !!expectTracks || !!libraryAudio || audio.length > 1 || !!delays && audio.length > 0 || subtitles.length > 0 || !!external?.length || !!stream?.subtitlePairLimit || Boolean(error);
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
  const active = open === 'chapters' && chapterTime !== undefined ? chapterIndexAt(chapters, chapterTime) : -1;
  const menuTitle = open ? t(panels[open].label) : '';
  const option = (track: typeof labelled[number]): TrackRow => ({
    ...track, key: track.kind + track.id,
    label: temporary && track.kind === 'subtitle' && track.selected ? t('player:rewoundSubtitle', { track: track.label }) : track.label,
    press() { onInteract?.(); void load(track); },
  });
  const rewindTrack = temporary && current && subtitles.find(track => track.selected);
  function audioOptions(): TrackRow[] {
    if (!libraryAudio || !list) return audio.map(option);
    const selected = libraryAudio.selected(list);
    return libraryAudio.rows(list).map((track, ordinal) => ({
      ...track, ...audioLabels.get(track.index), key: 'library-' + track.index, selected: selected === track.index,
      label: audioLabels.get(track.index)?.label ?? mediaTrackLabel(track, ordinal + 1),
      press() { onInteract?.(); void load({ audioIndex: track.index }); },
    }));
  }
  function subtitleOptions(secondary = false) {
    const sidecars = (external ?? []).filter(track => !subtitles.some(subtitle => subtitle.id ===
      (attachedSubtitles?.get(track.index) ?? loadedExternal.current.get(track.index))))
      .map(track => {
        const row = subtitleLabels?.get(track.index);
        return { ...track, ...row, key: 'external-' + track.index, selected: false,
          title: track.title ?? row?.title, language: track.language ?? row?.language,
          label: row?.label ?? mediaTrackLabel(track, track.index),
          press() { onInteract?.(); void load({ entry: track, secondary }); } };
      });
    return [...subtitles.map(track => !secondary ? option(track) : {
      ...track, key: 'secondary-' + track.id, selected: !!track.selectedSecondary,
      press() { onInteract?.(); void load({ control: { action: 'select', id: track.id } }); },
    }), ...sidecars];
  }
  const first = subtitles.find(track => track.selected)?.id;
  const second = subtitles.find(track => track.selectedSecondary)?.id;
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
              label={chapterOption(item, index, t)}
              press={() => { seek(item.start); setOpen(null); }} />} />}
          {open === 'tracks' && <ScrollView contentContainerStyle={actionListContent}>
            {error ? <View style={styles.errorBox} className="gap-2">
              <Text accessibilityRole="alert" style={styles.errorText} className="text-lg">{error}</Text>
              <Action overlay label={t('common:retry')} press={() => void load()} />
            </View> : null}
            {current && (libraryAudio && list || audio.length > 0) &&
              <TrackRows key={'audio-options-' + revision} kind="audio" rows={audioOptions()} />}
            {stream?.subtitlePairLimit && <Text accessibilityRole="alert" style={styles.errorText} className="text-lg">
              {t(stream.subtitlePairLimit === 'burned' ? 'player:subtitleBurned' : 'player:subtitlePairUnavailable')}
            </Text>}
            {current && (subtitles.length > 0 || !!external?.length) &&
              <TrackRows key={'subtitle-options-' + revision} kind="subtitle" rows={subtitleOptions()} off={{
                key: 'off', label: t('common:off'), selected: !subtitles.some(track => track.selected),
                press() { onInteract?.(); void load({ kind: 'subtitle', id: 0 }); },
              }} />}
            {current && subtitleOptions().length > 1 && <TrackRows key={'second-options-' + revision}
              kind="secondary" rows={subtitleOptions(true)} off={{ key: 'off', label: t('common:off'), selected: !second,
                press() { onInteract?.(); void load({ control: { action: 'select', id: 0 } }); } }} />}
            {current && second !== undefined && <>
              {collision && <Text accessibilityRole="alert" style={styles.errorText} className="text-lg">{t('player:subtitleCollision')}</Text>}
              <SubtitleSettings layout={list?.subtitleLayout ?? defaultSubtitleLayout}
                swap={() => { onInteract?.(); void load({ control: { action: 'swap' } }); }}
                change={layout => { onInteract?.(); void load({ control: { action: 'layout', layout } }); }} />
            </>}
            {current && delays && (audio.length > 0 || !!libraryAudio) &&
              <TrackDelay key={'audio-' + revision} surface={surface} revision={revision} delays={delays} kind="audio" />}
            {current && delays && (subtitles.length > 0 || !!external?.length) &&
              <TrackDelay key={'sub-' + revision + '-' + first} surface={surface} revision={revision} delays={delays} kind="subtitle"
                saved={() => onSubtitleTiming?.(revision)} />}
            {current && delays && second !== undefined &&
              <TrackDelay key={'second-' + revision + '-' + second} surface={surface} revision={revision} delays={delays} kind="secondary"
                saved={() => onSubtitleTiming?.(revision)} />}
          </ScrollView>}
        </View>
      </View>
    </Modal>
  </>;
}

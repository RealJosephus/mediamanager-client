import { accountChoices } from '@mediamanager/app-state/accounts';
import { PlaybackRecovery } from '@mediamanager/app-state/playback-recovery';
import { useForegroundPlayback } from '@mediamanager/app-state/music-playback';
import { playbackFailure } from '@mediamanager/app-state/video';
import { channelLabel, guideSections, programTags, programTime, useLiveGuide, type LiveGuide } from '@mediamanager/app-state/live-tv';
import type { ConnectionSlot } from '@mediamanager/host-core';
import { i18n } from '@mediamanager/i18n';
import { useMessages } from '@mediamanager/i18n/react';
import type { SourceMediaCard, SourceChannelEntry, SourceRecordingEntry } from '@mediamanager/plugin-sdk';
import { FlashList } from '@shopify/flash-list';
import { useEffect, useRef, useState } from 'react';
import { Text } from './LocalizedText';
import { AppState, BackHandler, ScrollView, TextInput, TVFocusGuideView, View } from 'react-native';
import { Modal } from './LocalizedModal';
import { ProgramGrid } from './ProgramGrid';
import { Action, ConfirmationActions } from './Action';
import type { openLibrary } from './library';
import { supportsVideo, VideoPlayer, type NetworkPlayback, type PlaybackState } from './VideoPlayer';

type Hub = Awaited<ReturnType<typeof openLibrary>>;
type Insets = { paddingHorizontal: number; paddingVertical: number };
type Props = { target?: SourceMediaCard; hub: Hub; slots: readonly ConnectionSlot[]; currentSlot?: string; insets: Insets; close(): void };

export function LiveTv(props: Props) {
  const [chosen, choose] = useState(props.currentSlot);
  const slot = props.slots.find(row => row.slotId === chosen) ?? props.slots[0];
  if (!slot) return null;
  return <Guide key={slot.slotId} {...props} slot={slot} choose={choose} />;
}

function Guide({ hub, target, slots, slot, insets, choose, close }: Props & { slot: ConnectionSlot; choose(id: string): void }) {
  const t = useMessages(), guide = useLiveGuide(hub, slot.slotId, i18n.resolvedLanguage ?? 'en-US');
  const [watching, watch] = useState<SourceChannelEntry | SourceRecordingEntry | undefined>(() => {
    if (target?.kind === 'recording') return { ...target, inProgress: true, canPlay: target.playable };
    if (target?.kind === 'channel' || target?.channelId) return { id: target.channelId ?? target.id, name: target.title };
    return undefined;
  });
  const [confirm, setConfirm] = useState(false);
  const { channel, program, timer } = guide;
  const canRecord = slot.capabilities.includes('manageRecordings');
  const selectedChannel = program && guide.channels.find(row => row.id === program.channelId);
  const back = () => {
    if (watching && target) { close(); return; }
    if (watching) { if ('inProgress' in watching) guide.refresh(); watch(undefined); }
    else if (confirm) setConfirm(false);
    else if (!guide.back()) close();
  };
  const onBack = useRef(back);
  onBack.current = back;
  useEffect(() => {
    const handler = BackHandler.addEventListener('hardwareBackPress', () => { onBack.current(); return true; });
    return () => handler.remove();
  }, []);
  if (watching) return <LiveChannel key={watching.id} hub={hub} slotId={slot.slotId} channel={watching} insets={insets} close={back} />;
  const title = program?.title ?? timer?.title ?? (channel ? channelLabel(channel) : t(guide.sectionTitle));
  const detail = program ?? timer;
  return <View style={insets} className="flex-1 bg-canvas gap-3">
    <TVFocusGuideView autoFocus style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
      <Text accessibilityRole="header" className="flex-1 text-ink text-4xl font-semibold" numberOfLines={1}>{title}</Text>
      <Action label={t(detail || channel || guide.timersOpen || guide.isRecordings ? 'library:guideBack' : 'common:close')} press={back} preferred />
    </TVFocusGuideView>
    {!detail && !channel && slots.length > 1 && <View className="flex-row flex-wrap gap-2">{accountChoices(slots).map(({ value, label }) =>
      <Action key={value} checked={slot.slotId === value} label={label}
        press={() => choose(value)} />)}</View>}
    {!detail && !channel && <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ flexGrow: 0 }}
      contentContainerStyle={{ alignItems: 'center', gap: 12, padding: 8 }}>
      {guide.sections.map(name => <Action key={name} label={t(guideSections[name])}
        checked={guide.section === name} press={() => guide.setSection(name)} />)}
    </ScrollView>}
    {guide.error && <View className="flex-row gap-2"><Text accessibilityRole="alert" className="text-ink text-lg">{t(guide.error)}</Text>
      <Action label={t('common:retry')} press={guide.refresh} /></View>}
    {guide.notice && <Text accessibilityLiveRegion="polite" className="text-ink text-lg">{t(guide.notice)}</Text>}
    {detail ? <ScrollView contentContainerStyle={{ gap: 12, padding: 4 }}>
      <Text className="text-secondary text-xl">{[selectedChannel && channelLabel(selectedChannel), timer?.channelName,
        detail.startIso && guide.formats.date.format(new Date(detail.startIso)), programTime(guide, detail)].filter(Boolean).join(' · ')}</Text>
      {!!program?.overview && <Text className="text-ink text-lg">{program.overview}</Text>}
      {!!timer?.status && <Text className="text-ink text-lg">{timer.status}</Text>}
      {timer?.series && <Text className="text-ink text-lg">{[t('library:seriesTimer'), timer.days?.join(', ')].filter(Boolean).join(' · ')}</Text>}
      {selectedChannel && program && supportsVideo && Date.parse(program.startIso) <= Date.now() && Date.parse(program.endIso) > Date.now() &&
        <Action label={t('library:watchChannel')} primary press={() => watch(selectedChannel)} />}
      {!!program?.timerId && <Text className="text-ink text-lg">{t('library:recordingScheduled')}</Text>}
      {canRecord && !guide.saving && program && Date.parse(program.endIso) > Date.now() && <>
        {!program.timerId && <Action label={t('library:recordProgram')} press={() => void guide.schedule(false)} />}
        {program.isSeries && !program.seriesTimerId && <>
          <Airtime guide={guide} start={program.startIso} />
          <Action label={t('library:recordSeries')} press={() => void guide.schedule(true)} />
        </>}
      </>}
      {canRecord && !guide.saving && timer && <>
        {timer.series && <Airtime guide={guide} start={timer.startIso} />}
        {guide.fields.map(field => {
          const label = t(field.label);
          const step = (direction: 1 | -1) => field.set(String(Math.min(2147483647,
            Math.max(field.min, (field.valid ? Number(field.value) : 0) + direction * field.step))));
          return <View key={field.label} className="gap-1">
            <View className="flex-row gap-3 items-center">
              <Text className="text-ink text-lg flex-1">{label}</Text>
              <TextInput className="text-ink text-xl bg-stage border-2 border-secondary focus:border-white rounded-lg px-4 py-2"
                accessibilityLabel={label} value={field.value} onChangeText={field.set} keyboardType={field.min < 0 ? 'default' : 'number-pad'} />
              <Action label={'−' + field.step} description={t('admin:decrease', { name: label })} press={() => step(-1)} />
              <Action label={'+' + field.step} description={t('admin:increase', { name: label })} press={() => step(1)} />
            </View>
            {!field.valid && <Text accessibilityRole="alert" className="text-ink text-lg">{t('library:timerRange', { min: field.min })}</Text>}
          </View>;
        })}
        <Action label={t('library:saveTimer')} disabled={!guide.valid} press={() => void guide.save()} />
        <Action label={t(timer.series ? 'library:cancelSeriesTimer' : 'library:cancelTimer')} press={() => setConfirm(true)} />
        {confirm && <Modal visible transparent onRequestClose={() => setConfirm(false)}>
          <TVFocusGuideView autoFocus trapFocusUp trapFocusDown trapFocusLeft trapFocusRight
            style={{ flex: 1, backgroundColor: '#0A0A0AF5', gap: 20, justifyContent: 'center', alignItems: 'center' }}>
            <Text className="text-ink text-3xl">{timer.title}</Text>
            <Text className="text-ink text-xl">{t(timer.series ? 'library:cancelSeriesNotice' : 'library:cancelOneNotice')}</Text>
            <ConfirmationActions label={t('library:confirmCancelTimer')} cancel={() => setConfirm(false)}
              confirm={() => { setConfirm(false); void guide.cancel(); }} />
          </TVFocusGuideView>
        </Modal>}
      </>}
      {guide.saving && <Text className="text-secondary text-lg">{t('library:loading')}</Text>}
    </ScrollView> : guide.isRecordings ? <>
      <View className="flex-row gap-2">
        <Action label={t('library:guideRefresh')} press={guide.refresh} />
        {guide.hasPrevious && <Action label={t('library:previousRecordings')} disabled={guide.loading} press={guide.previousPage} />}
        {guide.next !== null && <Action label={t('library:nextRecordings')} disabled={guide.loading} press={guide.nextPage} />}
      </View>
      {guide.loading ? <Text className="text-secondary text-lg">{t('library:loading')}</Text> : !guide.error && <FlashList
        data={guide.recordings} keyExtractor={row => row.id}
        ListEmptyComponent={<Text className="text-secondary text-lg">{t('library:noRecordings')}</Text>}
        renderItem={({ item }) => <View className="p-2"><Action label={[item.title,
          t(item.inProgress ? 'library:recordingActive' : 'library:recorded'), item.channelName,
          item.recordedAt && guide.formats.date.format(new Date(item.recordedAt))].filter(Boolean).join(' · ')}
          disabled={!supportsVideo || !item.canPlay} press={() => watch(item)} /></View>} />}
    </> : guide.timersOpen ? <>
      <Action label={t('library:guideRefresh')} press={guide.refresh} />
      {guide.loading ? <Text className="text-secondary text-lg">{t('library:loading')}</Text> : !guide.error && <FlashList
        data={guide.timers} keyExtractor={row => String(row.series) + row.id}
        ListEmptyComponent={<Text className="text-secondary text-lg">{t(guide.section === 'series' ? 'library:noSeriesTimers' : 'library:noRecordingTimers')}</Text>}
        renderItem={({ item }) => <View className="p-1"><Action label={[item.title, item.series ? t('library:seriesTimer') : item.status,
          item.channelName, item.startIso && guide.formats.date.format(new Date(item.startIso)), programTime(guide, item)].filter(Boolean).join(' · ')}
          press={() => { setConfirm(false); guide.chooseTimer(item); }} /></View>} />}
    </> : <>
      <TVFocusGuideView autoFocus style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
        {(channel || guide.section === 'grid') && <>
        <Action label={t(channel ? 'library:guidePreviousDay' : 'library:guideEarlier')} press={() => guide.move(-1)} />
        <Action label={t('library:guideNow')} press={guide.now} />
        <Action label={t(channel ? 'library:guideNextDay' : 'library:guideLater')} press={() => guide.move(1)} />
        </>}
        <Action label={t('library:guideRefresh')} press={guide.refresh} />
        {channel && supportsVideo && <Action label={t('library:watchChannel')} primary press={() => watch(channel)} />}
      </TVFocusGuideView>
      <Text className="text-ink text-xl">{guide.formats.date.format(new Date(guide.startIso))} · {channel
        ? t('library:channelSchedule') : programTime(guide, guide)}</Text>
      {guide.loading && <Text className="text-secondary text-lg">{t('library:loading')}</Text>}
      {(!guide.loading && !guide.error || guide.channels.length > 0) && (channel
        ? <FlashList data={guide.byChannel.get(channel.id) ?? []} keyExtractor={row => row.id}
          ListEmptyComponent={guide.loading || guide.error ? undefined : <Text className="text-secondary text-lg">{t('library:noGuidePrograms')}</Text>}
          renderItem={({ item }) => <View className="p-1"><Action label={programTime(guide, item) + ' · ' + item.title}
            press={() => guide.chooseProgram(item)} /></View>} />
        : guide.section === 'grid' ? <ProgramGrid guide={guide} />
        : <FlashList data={guide.channels} keyExtractor={row => row.id}
          ListEmptyComponent={<Text className="text-secondary text-lg">{t('library:noLiveChannels')}</Text>}
          renderItem={({ item }) => {
            const airing = guide.section === 'onNow' ? guide.airing(item.id) : [];
            return <View className="p-2 gap-3">
              <View className="flex-row gap-3 items-center">
                <Action label={channelLabel(item)} press={() => guide.setChannel(item)} />
                {supportsVideo && <Action label={t('library:watchChannel')} press={() => watch(item)} />}
                {guide.section === 'channels' && <Text className="text-ink text-lg">{item.currentProgramTitle}</Text>}
              </View>
              {!airing.length && guide.section === 'onNow' && !guide.loading && <Text className="text-secondary text-lg">{t('library:noGuidePrograms')}</Text>}
              {airing.map(row => <Action key={row.id} label={[programTime(guide, row), ...programTags(row).map(id => t(id)), row.title].join(' · ')}
                press={() => guide.chooseProgram(row)} />)}
            </View>;
          }} />)}
      {!channel && !guide.loading && <View className="flex-row gap-2">
        {guide.hasPrevious && <Action label={t('library:previousChannels')} press={guide.previousPage} />}
        {guide.next !== null && <Action label={t('library:nextChannels')} press={guide.nextPage} />}
      </View>}
    </>}
  </View>;
}

function Airtime({ guide, start }: { guide: LiveGuide; start?: string }) {
  const t = useMessages(), utc = guide.basis === 'utc';
  return <>
    <View className="flex-row gap-2">
      <Action label={t('library:anyAirtime')} checked={guide.anyTime} press={() => guide.setAnyTime(true)} />
      <Action label={t(utc ? 'library:originalUtcAirtime' : 'library:originalAirtime')} checked={!guide.anyTime} press={() => guide.setAnyTime(false)} />
    </View>
    {!guide.anyTime && <Text className="text-secondary text-lg">{utc && start ? guide.formats.utc.format(new Date(start)) + '. ' : ''}
      {t(utc ? 'library:fixedUtcNotice' : 'library:fixedServerNotice')}</Text>}
  </>;
}

function LiveChannel({ hub, slotId, channel, insets, close }: { hub: Hub; slotId: string; channel: SourceChannelEntry | SourceRecordingEntry; insets: Insets; close(): void }) {
  useForegroundPlayback(true);
  const t = useMessages(), onClose = useRef(close);
  const recording = 'inProgress' in channel ? channel : undefined;
  const position = recording?.position ?? 0;
  onClose.current = close;
  const [network, setNetwork] = useState<NetworkPlayback>();
  const [error, setError] = useState<ReturnType<typeof playbackFailure> | 'library:recordingError'>();
  useEffect(() => {
    const recovery = new PlaybackRecovery();
    const supported = ['application/vnd.apple.mpegurl'];
    let active = true, started = false, lastReport = 0, generation = 0;
    let id: string | undefined, previous: PlaybackState | undefined;
    let readTracks: Parameters<NetworkPlayback['observe']>[1] | undefined;
    let reports = Promise.resolve();
    function stop() {
      if (!id) return reports;
      const session = id, state = previous;
      id = undefined;
      reports = reports.catch(() => {}).then(() => hub.update(session, 'stop', state?.time ?? position, state?.paused ?? true)).catch(() => {});
      return reports;
    }
    function failed(reason?: unknown) {
      void stop();
      if (active) {
        ++generation;
        setNetwork(undefined);
        const problem = playbackFailure(reason, !recording);
        setError(problem === 'library:playError' && recording ? 'library:recordingError' : problem);
      }
    }
    type Restore = Pick<NetworkPlayback, 'levels' | 'delays' | 'restoreAudio' | 'restoreSubtitle' | 'localRecovery'>;
    async function open(from?: NetworkPlayback['stream'], restore: Restore = {}) {
      const current = ++generation;
      const cancelled = () => !active || current !== generation;
      const start = previous?.time ?? position;
      const stream = restore.localRecovery && from ? from : recording
        ? await recovery.prepare(from, recoveryId => hub.prepare(channel.id, start, supported, true, {
          slotId, recoveryId, preferredTier: from?.preferredTier, mediaSourceId: from?.mediaSourceId,
          audioStreamIndex: restore.restoreAudio, subtitleStreamIndex: restore.restoreSubtitle,
        }), cancelled)
        : await hub.prepareLiveChannel(slotId, channel.id, supported, true);
      id = stream.id;
      if (cancelled()) { await stop(); return; }
      if (!recording) await hub.update(id, 'opening', start, true);
      if (cancelled()) { await stop(); return; }
      if (!restore.localRecovery) started = false;
      readTracks = undefined;
      let retiring = false;
      setNetwork({ ...restore, stream, position: start, paused: previous?.paused, refreshStream: hub.refreshStream,
        failed(reason, delays, levels) {
          if (cancelled() || retiring) return;
          retiring = true;
          const retry = recording && !recording.inProgress ? recovery.next(stream, reason, true) : undefined;
          if (!retry) { failed(reason); return; }
          void (async () => {
            const tracks = await readTracks?.().catch(() => undefined);
            if (retry.kind === 'source') await stop();
            if (cancelled()) return;
            await open(stream, { levels: levels ?? restore.levels, delays: delays ?? restore.delays,
              restoreAudio: tracks?.audio ?? restore.restoreAudio ?? stream.audioIndex,
              restoreSubtitle: tracks?.subtitle ?? restore.restoreSubtitle,
              localRecovery: retry.kind === 'local' ? retry.mode : undefined });
          })().catch(failed);
        },
        observe(state, tracks) {
          if (!id || cancelled() || retiring) return;
          const now = Date.now(), changed = state.paused !== previous?.paused;
          previous = state;
          readTracks = tracks;
          if (state.ended) { void stop(); onClose.current(); return; }
          recovery.observe(state.time, state.paused, now);
          if (started && !changed && now - lastReport < 10000) return;
          const event = started ? 'progress' : 'start';
          started = true; lastReport = now;
          reports = reports.then(() => hub.update(stream.id, event, state.time, state.paused));
          void reports.catch(reason => { if (!cancelled() && !retiring) failed(reason); });
        } });
    }
    void open().catch(failed);
    const subscription = AppState.addEventListener('change', state => {
      if (state === 'background') { active = false; stop(); onClose.current(); }
    });
    return () => { active = false; subscription.remove(); stop(); };
  }, [hub, slotId, channel.id, position, recording]);
  if (network) return <VideoPlayer key={network.stream.id + '/' + (network.localRecovery ?? '')} item={{ uri: network.stream.url, name: 'name' in channel ? channel.name : channel.title }} network={network} insets={insets} close={close} />;
  return <View style={insets} className="flex-1 bg-canvas gap-3">
    <Text accessibilityRole={error ? 'alert' : 'header'} className="text-ink text-xl">
      {typeof error === 'object' ? t('diagnostics:mediaHttp', error) : t(error ?? 'library:loading')}
    </Text>
    <Action preferred label={t('library:guideBack')} press={close} />
  </View>;
}

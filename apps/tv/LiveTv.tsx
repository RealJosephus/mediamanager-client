import { accountChoices } from '@mediamanager/app-state/accounts';
import { PlaybackRecovery } from '@mediamanager/app-state/playback-recovery';
import { useForegroundPlayback } from '@mediamanager/app-state/music-playback';
import { playbackFailure } from '@mediamanager/app-state/video';
import { channelLabel, guideSections, programTags, programTime, recordingDays, recordingInfo, useLiveGuide, type LiveGuide } from '@mediamanager/app-state/live-tv';
import type { ConnectionSlot } from '@mediamanager/host-core';
import { i18n } from '@mediamanager/i18n';
import { useMessages } from '@mediamanager/i18n/react';
import type { SourceMediaCard, SourceChannelEntry, SourceRecordingEntry } from '@mediamanager/plugin-sdk';
import { FlashList } from '@shopify/flash-list';
import { useEffect, useRef, useState } from 'react';
import { Text } from './LocalizedText';
import { AppState, BackHandler, ScrollView, TextInput, TVFocusGuideView, View } from 'react-native';
import { ProgramGrid } from './ProgramGrid';
import { Action, CatalogTabs, ConfirmationDialog, LibraryHeading, NavigationAction, actionListContent } from './Action';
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
  const { channel, program, timer, setup, settings } = guide;
  const canRecord = slot.capabilities.includes('manageRecordings');
  const selectedChannel = program && guide.channels.find(row => row.id === program.channelId);
  const back = () => {
    if (watching && target) { close(); return; }
    if (watching) { if ('inProgress' in watching) guide.refresh(); watch(undefined); }
    else if (!guide.back()) close();
  };
  const onBack = useRef(back);
  onBack.current = back;
  useEffect(() => {
    const handler = BackHandler.addEventListener('hardwareBackPress', () => { onBack.current(); return true; });
    return () => handler.remove();
  }, []);
  if (watching) return <LiveChannel key={watching.id} hub={hub} slotId={slot.slotId} channel={watching} insets={insets} close={back} />;
  const title = program?.title ?? timer?.title ?? (channel ? channelLabel(channel) : t('library:liveTv'));
  const detail = program ?? timer;
  const tags = program && programTags(program).map(key => t(key)).join(' · ');
  return <View style={insets} className="flex-1 bg-canvas gap-3">
    <LibraryHeading title={title} back={back} preferred>
      {!detail && <Action iconOnly icon="reload" label={t('library:guideRefresh')} press={guide.refresh} />}
    </LibraryHeading>
    {!detail && !channel && slots.length > 1 && <View className="flex-row flex-wrap gap-2">{accountChoices(slots).map(({ value, label }) =>
      <Action key={value} checked={slot.slotId === value} label={label}
        press={() => choose(value)} />)}</View>}
    {!detail && !channel && <CatalogTabs items={guide.sections} selected={guide.section}
      label={name => t(guideSections[name])} select={guide.setSection} />}
    {!detail && guide.error && <View className="flex-row gap-2"><Text accessibilityRole="alert" className="text-ink text-lg">{t(guide.error)}</Text>
      <Action label={t('common:retry')} disabled={guide.loading} press={guide.retry} /></View>}
    {guide.submission?.error && <Text accessibilityRole="alert" className="text-ink text-lg">{t(guide.submission.error)}</Text>}
    {guide.notice && <Text accessibilityLiveRegion="polite" className="text-ink text-lg">{t(guide.notice)}</Text>}
    {detail ? <ScrollView contentContainerStyle={actionListContent}>
      <Text className="text-secondary text-xl">{[selectedChannel && channelLabel(selectedChannel), timer?.channelName,
        detail.startIso && guide.formats.date.format(new Date(detail.startIso)), programTime(guide, detail, true)].filter(Boolean).join(' · ')}</Text>
      {!!tags && <Text className="text-ink text-lg">{tags}</Text>}
      {!setup && !!program?.overview && <Text className="text-ink text-lg">{program.overview}</Text>}
      {!!timer?.status && <Text className="text-ink text-lg">{timer.status}</Text>}
      {timer?.series && <Text className="text-ink text-lg">{[t('library:seriesTimer'),
        timer.days && recordingDays(timer.days, guide.locale, t('library:everyDay'))].filter(Boolean).join(' · ')}</Text>}
      {!setup && selectedChannel && program && supportsVideo && Date.parse(program.startIso) <= Date.now() && Date.parse(program.endIso) > Date.now() &&
        <Action label={t('library:watchChannel')} primary disabled={guide.saving} press={() => watch(selectedChannel)} />}
      {canRecord && !guide.saving && !setup && program && Date.parse(program.endIso) > Date.now() && <>
        {!program.timerId && !program.recording && <>
          <Action label={t('library:recordProgram')} press={() => void guide.schedule(false)} />
          {guide.customize && <Action label={t('library:customizeTimer')} press={() => void guide.customize?.(false)} />}
        </>}
        {program.isSeries && !program.seriesTimerId && <>
          <Airtime guide={guide} start={program.startIso} />
          <Action label={t('library:recordSeries')} press={() => void guide.schedule(true)} />
          {guide.customize && <Action label={t('library:customizeSeries')} press={() => void guide.customize?.(true)} />}
        </>}
      </>}
      {setup && <>
        <Text className="text-ink text-xl">{t(setup.request.series ? 'library:customizeSeries' : 'library:customizeTimer')}</Text>
        {setup.error ? <>
          <Text accessibilityRole="alert" className="text-ink text-lg">{t(setup.error)}</Text>
          <Action label={t('common:retry')} press={() => void guide.customize?.(setup.request.series)} />
        </> : !settings && <Text className="text-secondary text-lg">{t('library:loading')}</Text>}
      </>}
      {canRecord && !guide.saving && settings && <>
        {settings.series && <SeriesRules guide={guide} />}
        {guide.fields.map(field => {
          const label = t(field.label);
          return <View key={field.label} className="gap-1">
            <View className="flex-row gap-3 items-center">
              <Text className="text-ink text-lg flex-1">{label}</Text>
              <TextInput className="text-ink text-xl bg-stage border-2 border-secondary focus:border-white rounded-lg px-4 py-2"
                accessibilityLabel={label} value={field.value} onChangeText={field.set} keyboardType={field.min < 0 ? 'default' : 'number-pad'} />
              <Action label={'−' + field.step} description={t('admin:decrease', { name: label })} disabled={!field.canDecrease} press={() => field.stepBy(-1)} />
              <Action label={'+' + field.step} description={t('admin:increase', { name: label })} disabled={!field.canIncrease} press={() => field.stepBy(1)} />
            </View>
            {!field.valid && <Text accessibilityRole="alert" className="text-ink text-lg">{t('library:timerRange', { min: field.min })}</Text>}
          </View>;
        })}
        {timer ? <>
          <Action label={t('library:saveTimer')} disabled={!guide.canSave} press={() => void guide.save()} />
          <Action label={t(timer.series ? 'library:cancelSeriesTimer' : 'library:cancelTimer')} press={guide.requestCancel} />
        </> : <Action label={t(settings.series ? 'library:recordSeries' : 'library:recordProgram')} primary
          disabled={!guide.canSchedule} press={() => void guide.schedule(settings.series)} />}
        {guide.timerPrompt === 'discard' && <ConfirmationDialog title={t('workspace:discardQuestion')} label={t('catalog:discardChanges')}
          cancelLabel={t('admin:stay')} cancel={guide.dismissPrompt} confirm={guide.discard} />}
        {timer && guide.timerPrompt === 'cancel' && <ConfirmationDialog title={timer.title} label={t('library:confirmCancelTimer')}
          cancelLabel={t('library:keepTimer')} cancel={guide.dismissPrompt} confirm={guide.cancel}>
          <Text className="text-ink text-xl">{t(timer.series ? 'library:cancelSeriesNotice' : 'library:cancelOneNotice')}</Text>
        </ConfirmationDialog>}
      </>}
      {guide.saving && <Text className="text-secondary text-lg">{t('library:loading')}</Text>}
    </ScrollView> : guide.isRecordings ? <>
      {(guide.hasPrevious || guide.next !== null) && <View className="flex-row gap-2">
        {guide.hasPrevious && <Action label={t('library:previousRecordings')} disabled={guide.loading} press={guide.previousPage} />}
        {guide.next !== null && <Action label={t('library:nextRecordings')} disabled={guide.loading} press={guide.nextPage} />}
      </View>}
      {guide.loading ? <Text className="text-secondary text-lg">{t('library:loading')}</Text> : !guide.error && <FlashList
        data={guide.recordings} keyExtractor={row => row.id}
        ListEmptyComponent={<Text className="text-secondary text-lg">{t('library:noRecordings')}</Text>}
        renderItem={({ item }) => <View className="p-2"><Action label={[item.title, recordingInfo(guide, item, t)].join(' · ')}
          disabled={!supportsVideo || !item.canPlay} press={() => watch(item)} /></View>} />}
    </> : guide.timersOpen ? <>
      {guide.loading ? <Text className="text-secondary text-lg">{t('library:loading')}</Text> : !guide.error && <FlashList
        data={guide.timers} keyExtractor={row => String(row.series) + row.id}
        ListEmptyComponent={<Text className="text-secondary text-lg">{t(guide.section === 'series' ? 'library:noSeriesTimers' : 'library:noRecordingTimers')}</Text>}
        renderItem={({ item }) => <View className="p-1"><Action label={[item.title, item.series ? t('library:seriesTimer') : item.status,
          item.channelName, item.startIso && guide.formats.date.format(new Date(item.startIso)), programTime(guide, item, true)].filter(Boolean).join(' · ')}
          press={() => guide.chooseTimer(item)} /></View>} />}
    </> : <>
      {(channel || guide.section === 'grid') && <TVFocusGuideView autoFocus style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
        <Action iconOnly icon="chevron-left" label={t(channel ? 'library:guidePreviousDay' : 'library:guideEarlier')} press={() => guide.move(-1)} />
        <Action label={t('library:guideNow')} press={guide.now} />
        <Action iconOnly icon="chevron-right" label={t(channel ? 'library:guideNextDay' : 'library:guideLater')} press={() => guide.move(1)} />
        {channel && supportsVideo && <Action label={t('library:watchChannel')} primary press={() => watch(channel)} />}
      </TVFocusGuideView>}
      <Text className="text-ink text-xl">{guide.formats.date.format(new Date(guide.startIso))} · {channel
        ? t('library:channelSchedule') : programTime(guide, guide, true)}</Text>
      {guide.loading && <Text className="text-secondary text-lg">{t('library:loading')}</Text>}
      {(!guide.loading && !guide.error || guide.channels.length > 0) && (channel
        ? <FlashList data={guide.byChannel.get(channel.id) ?? []} keyExtractor={row => row.id}
          ListEmptyComponent={guide.loading || guide.error ? undefined : <Text className="text-secondary text-lg">{t('library:noGuidePrograms')}</Text>}
          renderItem={({ item }) => <View className="p-1"><Action label={programTime(guide, item, true) + ' · ' + item.title}
            press={() => guide.chooseProgram(item)} /></View>} />
        : guide.section === 'grid' ? <ProgramGrid guide={guide} />
        : <FlashList data={guide.channels} keyExtractor={row => row.id}
          ListEmptyComponent={<Text className="text-secondary text-lg">{t('library:noLiveChannels')}</Text>}
          renderItem={({ item }) => {
            const airing = guide.section === 'onNow' ? guide.airing(item.id) : [];
            return <View className="p-2 gap-3">
              <View className="flex-row gap-3 items-center">
                <Action label={channelLabel(item)} press={() => guide.setChannel(item)} />
                {supportsVideo && <Action iconOnly icon="play" label={t('library:watchChannel')} press={() => watch(item)} />}
                {guide.section === 'channels' && <Text className="text-ink text-lg">{item.currentProgramTitle}</Text>}
              </View>
              {!airing.length && guide.section === 'onNow' && !guide.loading && !guide.error && <Text className="text-secondary text-lg">{t('library:noGuidePrograms')}</Text>}
              {airing.map(row => <Action key={row.id} label={[row.title, programTime(guide, row, true), ...programTags(row).map(id => t(id))].join(' · ')}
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

function SeriesRules({ guide }: { guide: LiveGuide }) {
  const t = useMessages(), filter = guide.dayFilter;
  return <>
    {guide.settings?.recordAnyTime !== undefined && <Airtime guide={guide} start={guide.timer?.startIso ?? guide.program?.startIso} />}
    {filter && <>
      <Text className="text-secondary text-lg">{t('library:recordingDays')}</Text>
      <View className="flex-row flex-wrap gap-2">
        {filter.choices.map(({ label, value }) => {
          const checked = filter.days.includes(value);
          return <Action key={value} label={label} checked={checked} multiple
            press={() => filter.set(checked ? filter.days.filter(day => day !== value) : [...filter.days, value])} />;
        })}
      </View>
      {!filter.days.length && <Text accessibilityRole="alert" className="text-ink text-lg">{t('library:selectDay')}</Text>}
    </>}
    {guide.switches.map(option => <Action key={option.label} label={t(option.label)}
      toggle checked={option.checked} press={option.toggle} />)}
  </>;
}

function Airtime({ guide, start }: { guide: LiveGuide; start?: string }) {
  const t = useMessages(), utc = guide.basis === 'utc';
  return <>
    <View className="flex-row gap-2">
      <Action label={t('library:anyAirtime')} checked={guide.anyTime} press={() => guide.setAnyTime(true)} />
      <Action label={t(guide.fixedLabel)} checked={!guide.anyTime} press={() => guide.setAnyTime(false)} />
    </View>
    {!guide.anyTime && <Text className="text-secondary text-lg">{utc && start ? guide.formats.utc.format(new Date(start)) + '. ' : ''}
      {t(guide.fixedNotice)}</Text>}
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
        beginSeek: () => recovery.beginSeek(),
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
          recovery.observe(state.time, state.paused || !!state.buffering, performance.now(), state.levels?.rate);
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
    <NavigationAction preferred press={close} />
  </View>;
}

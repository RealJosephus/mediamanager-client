import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { AppState, TextInput, View } from 'react-native';
import { deviceQueue, remoteKeyLabels, useDeviceQueue, usePlaybackDevices, validRemoteText, volumeStep, type DeviceMedia, type DeviceQueueProps,
  type PlaybackController } from '@mediamanager/app-state/device-playback';
import type { DeviceTransport, PlaybackDevice } from '@mediamanager/app-state/library';
import type { SourceRemoteInput, SourceRemoteKey } from '@mediamanager/plugin-sdk';
import { displayTrack, mediaTrackGroups, type Preselection } from '@mediamanager/app-state/video';
import { trackMenuOptions } from '@mediamanager/app-state/choice-search';
import { skipSteps, skipTarget } from '@mediamanager/host-core/player-osd';
import { formatNumber, formatPlaybackTime } from '@mediamanager/i18n';
import { deviceTrackPreferences, useInterfaceDirection, useMessages } from '@mediamanager/i18n/react';
import { Action, useFocusTarget } from './Action';
import type { FocusButton } from './LocalizedModal';
import { Text } from './LocalizedText';
import { TVChoices } from './PluginFields';
import { useFormInputFocus } from './FormScroll';

type Playing = NonNullable<PlaybackDevice['playing']>;
type Remote = NonNullable<PlaybackDevice['remote']>;
type Controls<Command = DeviceTransport> = { pending: boolean; send(command: Command): void };

export function TVPlaybackDevices({ hub, movie, tracks, server, resume }: {
  hub: PlaybackController; movie: DeviceMedia; tracks: Preselection; server?: string; resume: number;
}) {
  const t = useMessages();
  const [visible, setVisible] = useState(!AppState.currentState || AppState.currentState === 'active');
  const [opened, open] = useState<{ hub: PlaybackController; scope: string; id: string; revision: string }>();
  const scope = JSON.stringify([movie.slotId, server, movie.id, movie.versionId, movie.media]);
  const [remoteStart, attachStart] = useFocusTarget();
  const refreshButton = useRef<FocusButton>(null);
  const remoteToggle = useRef<FocusButton>(null);
  const queueToggle = useRef<FocusButton>(null);
  useEffect(() => {
    const subscription = AppState.addEventListener('change', state => {
      if (state !== 'active') open(undefined);
      setVisible(state === 'active');
    });
    return () => subscription.remove();
  }, []);
  const { devices, refreshing, busy, pending, failed, error, status, send, refresh,
    queue: review, expanded, toggleQueue, queueFailed } =
    usePlaybackDevices(hub, movie, tracks, visible);
  const target = opened && visible && !failed && opened.hub === hub && opened.scope === scope &&
    devices?.find(device => device.slotId === movie.slotId && device.id === opened.id && device.remote?.revision === opened.revision);
  useLayoutEffect(() => {
    if (opened && !target) {
      if (visible) (remoteToggle.current ?? refreshButton.current)?.requestTVFocus?.();
      open(undefined);
    }
  }, [opened, target, visible]);
  return <>
    <Text className="text-ink text-xl font-semibold">{movie.title}</Text>
    {!!server && <Text className="text-secondary text-lg">{server}</Text>}
    <View className="flex-row items-center gap-4">
      <Action ref={refreshButton} icon="reload" label={t(failed ? 'common:retry' : 'library:refreshDevices')} pending={refreshing || busy} press={refresh} />
      <Text accessibilityLiveRegion="polite" accessibilityRole={error ? 'alert' : undefined}
        className={error ? 'flex-1 text-red-200 text-lg' : 'flex-1 text-secondary text-lg'}>
        {status || (!devices?.length ? t('library:noReceivers') : '')}
      </Text>
    </View>
    {!devices?.length && !failed && !refreshing && <Text className="text-secondary text-lg">{t('library:castHelp')}</Text>}
    {devices?.map(device => {
      const current = device.playing;
      const queue = current && deviceQueue(current);
      const remote = device.remote;
      const showing = target === device;
      const changeTarget = () => { if (opened && !showing) open(undefined); };
      const sendToDevice = (command: Parameters<typeof send>[1]) => {
        changeTarget();
        void send(device, command);
      };
      return <View key={device.id} className="gap-3 rounded-xl bg-stage p-4">
        <Text accessibilityRole="header" className="text-ink text-xl font-semibold">
          {[device.name, device.client].filter(Boolean).join(' · ')}
        </Text>
        <View className="flex-row items-center flex-wrap gap-3">
          {(!movie.preparePlaylist || movie.allowIndividualPlayback) && <>
            <Action primary icon="play" label={resume > 0 ? t('library:resumeDevice', { time: formatPlaybackTime(resume) }) : t('common:play')}
              pending={pending} press={() => sendToDevice(resume)} />
            {resume > 0 && <Action icon="restart" label={t('library:startOver')} pending={pending} press={() => sendToDevice(0)} />}
            {!current && device.canPreview && <Action label={t('library:castPreview')} pending={pending} press={() => sendToDevice('preview')} />}
          </>}
          {movie.preparePlaylist && <Action primary={!movie.allowIndividualPlayback} icon="play" label={t('library:playFromHere')}
            pending={pending} press={() => sendToDevice('playlist')} />}
          {(!movie.preparePlaylist || movie.allowIndividualPlayback) && queue && <>
            <Action label={t('library:castNext')} pending={pending} press={() => sendToDevice('next')} />
            <Action label={t('library:castLast')} pending={pending} press={() => sendToDevice('last')} />
          </>}
          {!!remote?.revision && (remote.keys.some(key => Object.hasOwn(remoteKeyLabels, key)) || remote.text) &&
            <Action ref={opened?.id === device.id ? remoteToggle : undefined} nextFocusDown={showing ? remoteStart : undefined}
              label={t('library:castRemote')} toggle checked={showing} pending={!showing && pending}
              press={() => open(showing ? undefined : { hub, scope, id: device.id, revision: remote.revision })} />}
        </View>
        {showing && remote && <RemoteControl remote={remote} toggle={remoteToggle} attachStart={attachStart} pending={pending}
          inputKey={JSON.stringify([remote.revision, current?.revision, current?.itemId])} send={sendToDevice} />}
        {(movie.preparePlaylist || queue && (movie.versionId || tracks.audio !== undefined || tracks.subtitle !== undefined)) &&
          <Text className="text-secondary text-lg">{t('library:castDefaults')}</Text>}
        {current && <Transport current={current} pending={pending} send={sendToDevice} />}
        {device.canReviewQueue && <>
          <View className="flex-row">
            <Action ref={expanded === device.id ? queueToggle : undefined}
              label={t('player:queue')} toggle checked={expanded === device.id} pending={pending}
              press={() => { changeTarget(); toggleQueue(device); }} />
          </View>
          {expanded === device.id && (review && review.deviceId === device.id
            ? <TVReceiverQueue queue={review} pending={pending} submit={edit => {
              // Keep focus inside this device when the selected row disappears.
              if (edit.type === 'remove-entries') queueToggle.current?.requestTVFocus?.();
              sendToDevice({ type: 'queue-edit', review, edit });
            }} />
            : <Text className="text-secondary text-lg" accessibilityLiveRegion="polite">
              {t(queueFailed || failed ? 'library:musicRestoreError' : 'library:loading')}</Text>)}
        </>}
      </View>;
    })}
  </>;
}

type ToggleRef = RefObject<FocusButton | null>;

function RemoteControl({ remote, pending, send, toggle, inputKey, attachStart }: Controls<SourceRemoteInput> & {
  remote: Remote; toggle: ToggleRef; inputKey: string; attachStart: ReturnType<typeof useFocusTarget>[1];
}) {
  const t = useMessages(), rtl = useInterfaceDirection() === 'rtl';
  const keys = new Set(remote.keys.filter(key => Object.hasOwn(remoteKeyLabels, key)));
  const pad = keys.has('up') && keys.has('down') && keys.has('left') && keys.has('right');
  // These are physical directions on the receiving device. Compensate
  // for the navigation glyphs' normal mirroring in RTL interfaces.
  const arrows = { up: 'up', down: 'down', select: 'check', left: rtl ? 'chevron-right' : 'chevron-left',
    right: rtl ? 'chevron-left' : 'chevron-right' } as const;
  const press = (key: SourceRemoteKey) => {
    if (!pending && keys.has(key) && (!AppState.currentState || AppState.currentState === 'active'))
      send({ type: 'remote-key', key });
  };
  const direction = (key: keyof typeof arrows) => <Action ref={key === 'up' ? attachStart : undefined}
    iconOnly icon={arrows[key]} primary={key === 'select'} label={t(remoteKeyLabels[key])} pending={pending} press={() => press(key)} />;
  const functions = [...keys].filter(key => !pad || !Object.hasOwn(arrows, key));
  return <View className="gap-4 py-2">
    {!!keys.size && <View className="flex-row flex-wrap items-center gap-5">
      {pad && <View className="items-center gap-3" style={{ direction: 'ltr' }}>
        {direction('up')}
        <View className="flex-row items-center gap-3">
          {direction('left')}
          {keys.has('select') ? direction('select') : <View style={{ width: 52 }} />}
          {direction('right')}
        </View>
        {direction('down')}
      </View>}
      {!!functions.length && <View className="flex-row flex-wrap items-center gap-3" style={{ flexGrow: 1, flexBasis: 240 }}>
        {functions.map((key, index) => <Action key={key} ref={!pad && index === 0 ? attachStart : undefined}
          label={t(remoteKeyLabels[key])} pending={pending} press={() => press(key)} />)}
      </View>}
    </View>}
    {remote.text && <RemoteText key={inputKey} toggle={toggle} pending={pending} send={send} />}
  </View>;
}

function RemoteText({ pending, send, toggle }: Controls<SourceRemoteInput> & { toggle: ToggleRef }) {
  const t = useMessages();
  const { input: editor, onFocus, onBlur } = useFormInputFocus();
  const submit = useRef<FocusButton>(null), clearButton = useRef<FocusButton>(null);
  const draft = useRef('');
  const [validity, setValidity] = useState<'empty' | 'valid' | 'invalid'>('empty');
  // Only this editor owns the draft. Keying it to the current grant also
  // retires a keyboard callback delivered after a device or account change.
  useLayoutEffect(() => {
    const field = editor.current;
    const discard = () => { draft.current = ''; field?.clear(); };
    const subscription = AppState.addEventListener('change', state => { if (state !== 'active') discard(); });
    return () => { subscription.remove(); discard(); };
  }, []);
  function clear() {
    draft.current = '';
    editor.current?.clear();
    toggle.current?.requestTVFocus?.();
    setValidity('empty');
  }
  function deliver() {
    const text = draft.current;
    if (pending || !editor.current || !validRemoteText(text) || (AppState.currentState && AppState.currentState !== 'active')) return;
    clear();
    send({ type: 'remote-text', text });
  }
  const label = t('library:castTypeText');
  return <View className="gap-2">
    <View className="flex-row flex-wrap items-center gap-3">
      <TextInput ref={editor} className="bg-stage text-ink border border-secondary focus:border-white rounded-lg px-4 py-2 text-xl"
        style={{ flexGrow: 1, flexBasis: 240 }} accessibilityLabel={label} placeholder={label} focusable={!pending} editable={!pending}
        onFocus={onFocus} onBlur={onBlur}
        autoCapitalize="none" autoCorrect={false} autoComplete="off" textContentType="none" importantForAutofill="no"
        spellCheck={false} disableFullscreenUI returnKeyType="done" submitBehavior="blurAndSubmit"
        onChangeText={value => {
          if (!editor.current || (AppState.currentState && AppState.currentState !== 'active')) return;
          draft.current = value;
          setValidity(!value ? 'empty' : validRemoteText(value) ? 'valid' : 'invalid');
        }}
        onSubmitEditing={() => requestAnimationFrame(() => {
          if (draft.current) (validRemoteText(draft.current) ? submit : clearButton).current?.requestTVFocus?.();
        })} />
      <Action ref={submit} label={t('library:castSendText')} disabled={validity !== 'valid'} pending={pending} press={deliver} />
      <Action ref={clearButton} iconOnly icon="close" label={t('catalog:clear')} disabled={validity === 'empty'} press={clear} />
    </View>
    {validity === 'invalid' && <Text accessibilityRole="alert" className="text-red-200 text-lg">{t('library:castInvalidText')}</Text>}
  </View>;
}

function TVReceiverQueue(props: DeviceQueueProps) {
  const t = useMessages();
  const { pending } = props;
  const { rows, page, pages, current, show } = useDeviceQueue(props);
  return <View className="gap-4">
    {pages > 1 && <View className="flex-row flex-wrap items-center gap-3">
      <Action label={t('library:previousPage')} disabled={!page} pending={pending} press={() => show(page - 1)} />
      <Text className="text-secondary text-lg">{formatNumber(page + 1)} / {formatNumber(pages)}</Text>
      <Action label={t('library:nextPage')} disabled={page + 1 >= pages} pending={pending} press={() => show(page + 1)} />
      {current !== page && <Action label={t('library:nowPlaying')} pending={pending} press={() => show(current)} />}
    </View>}
    {rows.map(row => {
      const label = [row.current && t('library:nowPlaying'), row.label, row.title].filter(Boolean).join(' · ');
      const ask = row.prompt;
      return <View key={row.index} className="gap-2">
        <Text className={row.current ? 'text-ink text-xl font-bold' : 'text-secondary text-lg'}>{label}</Text>
        <View className="flex-row items-center flex-wrap gap-3">
          {row.select && <Action icon="play" label={t('common:play')} accessibilityLabel={t('common:play') + ' · ' + label}
            pending={pending} press={row.select} />}
          {row.up && <Action iconOnly icon="up" label={t('library:moveUp')} accessibilityLabel={t('library:moveUp') + ' · ' + label}
            pending={pending} press={row.up} />}
          {row.down && <Action iconOnly icon="down" label={t('library:moveDown')} accessibilityLabel={t('library:moveDown') + ' · ' + label}
            pending={pending} press={row.down} />}
          {row.remove && <Action label={t('library:removeTrack')} accessibilityLabel={t('library:removeTrack') + ' · ' + label}
            pending={pending} press={row.remove} />}
        </View>
        {ask && <>
          <Text className="text-ink text-lg" accessibilityRole="alert">{ask.warning}</Text>
          <View className="flex-row flex-wrap items-center gap-3">
            <Action preferred label={t('common:cancel')} press={ask.cancel} />
            <Action label={ask.label} pending={pending} press={ask.accept} />
          </View>
        </>}
      </View>;
    })}
  </View>;
}

function Transport({ current, pending, send }: Controls & { current: Playing }) {
  const t = useMessages();
  const step = useRef<ReturnType<typeof skipTarget> | undefined>(undefined);
  useEffect(() => { step.current = undefined; }, [current.revision, current.itemId]);
  const { title, position, duration, paused, sound, tracks, repeat, shuffled } = current;
  const order = deviceQueue(current);
  const { back, forward } = skipSteps();
  const skip = (seconds: number) => {
    if (!current.canSeek || !duration) return;
    if (current.relativeSeek) return send({ type: 'seek-relative', offset: seconds });
    const target = step.current = skipTarget(step.current, position, duration, seconds, Date.now());
    if (target.target !== target.base) send({ type: 'seek', position: target.target });
  };
  return <>
    <Text className="text-ink text-lg">{[title, formatPlaybackTime(position) +
      (duration ? ' / ' + formatPlaybackTime(duration) : '')].filter(Boolean).join(' · ')}</Text>
    <View className="flex-row items-center flex-wrap gap-3">
      {order?.navigate && <Action iconOnly icon="previous" label={t('library:castPreviousItem')}
        disabled={!order.previous} pending={pending} press={() => send({ type: 'previous' })} />}
      {current.canSeek && !!duration && <Action iconOnly icon={{ skip: -back }} label={t('player:backSeconds', { value: back })}
        pending={pending} press={() => skip(-back)} />}
      <Action icon={paused ? 'play' : 'pause'} label={t(paused ? 'library:continueCast' : 'common:pause')}
        pending={pending} press={() => send({ type: paused ? 'resume' : 'pause' })} />
      {current.canSeek && !!duration && <Action iconOnly icon={{ skip: forward }} label={t('player:forwardSeconds', { value: forward })}
        pending={pending} press={() => skip(forward)} />}
      {order?.navigate && <Action iconOnly icon="next" label={t('library:castNextItem')}
        disabled={!order.next} pending={pending} press={() => send({ type: 'next' })} />}
      <Action icon="stop" label={t('library:stopCast')} pending={pending} press={() => send({ type: 'stop' })} />
    </View>
    {order && (current.queue || repeat || shuffled !== undefined) && <View className="flex-row items-center flex-wrap gap-3">
      {current.queue && <Text className="text-secondary text-lg">{t('player:queue')} · {formatNumber(current.queue.index + 1)}
        {' / '}{formatNumber(current.queue.length)}</Text>}
      {order.repeat && <Action label={t(repeat === 'one' ? 'library:groupRepeatOne' : repeat === 'all' ? 'library:groupRepeatAll' : 'library:groupRepeatNone')}
        pending={pending} press={() => send({ type: 'repeat', mode: order.repeat! })} />}
      {shuffled !== undefined && <Action toggle checked={shuffled} label={t('library:groupShuffle')}
        pending={pending} press={() => send({ type: 'shuffle', enabled: !shuffled })} />}
    </View>}
    {sound && <Sound key={current.revision ?? current.itemId} sound={sound} pending={pending} send={send} />}
    {!!tracks?.length && <View className="flex-row items-center flex-wrap gap-3">
      {mediaTrackGroups(tracks, deviceTrackPreferences()).map(({ kind, rows, choices }) => {
        const options = choices.filter(row => row.value !== -2);
        const menu = trackMenuOptions(options, rows);
        const search = menu.searchKeywords && { panelHint: menu.panelHint,
          keywords: new Map(options.map(row => [String(row.value), menu.searchKeywords!(row)])) };
        return <TVChoices key={kind} label={t(kind === 'audio' ? 'player:audioTrack' : 'player:subtitles')}
          disabled={pending} selected={current[kind] === undefined ? [] : [String(current[kind])]}
          search={search} choices={menu.choices.map(row => ({ value: String(row.value), label: displayTrack(row) }))}
          choose={id => send({ type: kind === 'audio' ? 'audio-track' : 'subtitle-track', index: Number(id) })} />;
      })}
    </View>}
  </>;
}

function Sound({ sound, pending, send }: Controls & { sound: NonNullable<Playing['sound']> }) {
  const t = useMessages(), name = t('player:volume');
  const { muted, mute, setVolume, volume } = sound;
  const [draft, setDraft] = useState<string>();
  useEffect(() => setDraft(undefined), [volume]);
  const text = draft ?? String(volume ?? '');
  const valid = /^(?:0|[1-9]\d?|100)$/.test(text) && Number(text) !== volume;
  const apply = () => { if (!pending && valid) send({ type: 'volume', level: Number(text) }); };
  const change = (up: boolean) => {
    if (!(up ? sound.up : sound.down) && (!setVolume || volume === undefined)) return;
    const command = volumeStep(sound, up);
    return <Action iconOnly icon={up ? 'plus' : 'minus'} label={t(up ? 'admin:increase' : 'admin:decrease', { name })}
      disabled={!command} pending={pending} press={() => { if (command) { setDraft(undefined); send(command); } }} />;
  };
  return <View className="flex-row items-center flex-wrap gap-3">
    {mute && <Action label={muted === undefined ? t('player:mute') + ' / ' + t('player:unmute')
      : t(muted ? 'player:unmute' : 'player:mute')} pending={pending} press={() => send({ type: mute })} />}
    {change(false)}
    {setVolume ? <TextInput className="bg-stage text-ink border border-secondary focus:border-white rounded-lg px-4 py-2 text-xl"
      accessibilityLabel={name} keyboardType="number-pad" value={text} maxLength={3} editable={!pending}
      selectTextOnFocus onChangeText={setDraft} onSubmitEditing={apply} />
      : volume !== undefined && <Text className="text-ink text-lg">{formatNumber(volume)}%</Text>}
    {change(true)}
    {setVolume && <Action label={t('common:apply')} disabled={!valid} pending={pending} press={apply} />}
  </View>;
}

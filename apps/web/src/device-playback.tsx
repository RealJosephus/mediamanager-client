import { formatNumber, formatPlaybackTime, message as localText } from '@mediamanager/i18n';
import { deviceTrackPreferences } from '@mediamanager/i18n/react';
import { useEffect, useId, useLayoutEffect, useRef, useState, type MouseEvent } from 'react';
import { deviceQueue, remoteKeyLabels, useDeviceQueue, usePlaybackDevices, validRemoteText, volumeStep, type DeviceMedia, type DeviceQueueProps,
  type PlaybackController } from '@mediamanager/app-state/device-playback';
import type { DeviceTransport, PlaybackDevice } from '@mediamanager/app-state/library';
import type { SourceRemoteInput } from '@mediamanager/plugin-sdk';
import { mediaTrackGroups, type Preselection } from '@mediamanager/app-state/video';
import { trackMenuOptions } from '@mediamanager/app-state/choice-search';
import { skipTarget } from '@mediamanager/host-core/player-osd';
import { InlineTransport, PlaybackStart } from './playback-buttons';
import { EmptyState, LoadButton } from './empty-state';
import { focusAndReveal } from './gamepad-navigation';
import { IconButton } from './library-heading';
import { Icon } from './icon';
import { Modal } from './modal';
import { ChoiceMenu, SettingSwitch } from './selection-controls';
import './device-playback.css';

type Props = {
  controller: PlaybackController; movie: DeviceMedia; server: string;
  tracks: Preselection; resume: number; disabled: boolean;
};

export function DevicePlayback({ showLabel, ...props }: Props & { showLabel?: boolean }) {
  const [opened, open] = useState(false);
  const label = localText('library:cast');
  function show(event: MouseEvent<HTMLButtonElement>) {
    event.currentTarget.focus({ preventScroll: true });
    open(true);
  }
  return <>
    {showLabel ? <button type="button" className="secondary" disabled={props.disabled} aria-haspopup="dialog" onClick={show}>
      <Icon name="tv" size={18} />{label}
    </button> : <IconButton className="secondary detail-action" icon="tv" disabled={props.disabled} aria-haspopup="dialog"
      label={label} onClick={show} />}
    {opened && <Modal navigation={{ icon: 'close' }} dismissOnBackdrop title={label} onCancel={() => open(false)} className="playback-devices">
      <DevicePanel {...props} />
    </Modal>}
  </>;
}

export function DevicePanel({ controller, movie, server, resume, tracks }: Omit<Props, 'disabled'>) {
  const [visible, setVisible] = useState(!document.hidden);
  const [remote, setRemote] = useState<{ id: string; slotId: string; revision: string }>();
  useEffect(() => {
    const hide = () => { setVisible(false); setRemote(undefined); };
    const change = () => document.hidden ? hide() : setVisible(true);
    document.addEventListener('visibilitychange', change);
    window.addEventListener('pagehide', hide);
    window.addEventListener('pageshow', change);
    return () => {
      document.removeEventListener('visibilitychange', change);
      window.removeEventListener('pagehide', hide);
      window.removeEventListener('pageshow', change);
    };
  }, []);
  const reload = useRef<HTMLButtonElement>(null);
  const restore = useRef<{ section: HTMLElement; remote: boolean } | null>(null);
  const { devices, refreshing, busy, pending, failed, error, status, send, refresh, queue, expanded, toggleQueue, queueFailed } =
    usePlaybackDevices(controller, movie, tracks, visible, () => {
      const active = document.activeElement;
      if (active && reload.current?.closest('.playback-devices')?.contains(active)) {
        const section = active.closest<HTMLElement>('.playback-devices > section');
        if (section) restore.current = { section, remote: !!active.closest('.receiver-remote') };
      }
    });
  const selected = remote && visible && !failed && remote.slotId === movie.slotId && devices?.find(device =>
    device.slotId === remote.slotId && device.id === remote.id && device.remote?.revision === remote.revision);
  useLayoutEffect(() => {
    if (remote && !selected) setRemote(undefined);
  }, [remote, selected]);

  useLayoutEffect(() => {
    const previous = restore.current;
    restore.current = null;
    if (!previous || document.activeElement !== document.body) return;
    const { section } = previous;
    const target = section.isConnected ? (previous.remote ? section.querySelector<HTMLButtonElement>('.receiver-remote-toggle') : null) ??
      section.querySelector<HTMLButtonElement>('.inline-toggle') ??
      section.querySelector<HTMLButtonElement>('.start') : reload.current;
    if (target) focusAndReveal(target);
  }, [devices]);

  return <>
    <div className="receiver-source" data-failed={failed || undefined}>
      <p><bdi>{movie.title}</bdi>
        {!!devices?.length && <span role="status" data-error={error || undefined}>{status || <bdi title={server}>{server}</bdi>}</span>}
      </p>
      <LoadButton compactIcon="reload" ref={reload} label={localText(failed ? 'common:retry' : 'library:refreshDevices')}
        disabled={busy} pending={refreshing} load={refresh} />
    </div>
    {!devices?.length && <EmptyState icon={error ? 'warning' : 'tv'}
      title={status || localText('library:noReceivers')} hint={error || failed ? undefined : localText('library:castHelp')} />}
    {devices?.map(device => {
      const current = device.playing, controls = device.remote;
      const order = current && deviceQueue(current);
      return <section key={device.id} aria-label={device.name}
        onClickCapture={selected && selected !== device ? () => setRemote(undefined) : undefined}>
        <h3><bdi>{device.name}</bdi>{device.client && <small dir="auto">{device.client}</small>}</h3>
        {(!movie.preparePlaylist || movie.allowIndividualPlayback) &&
          <PlaybackStart resume={resume} pending={pending} start={restart => void send(device, restart ? 0 : resume)} />}
        {(!movie.preparePlaylist || movie.allowIndividualPlayback) && !current && device.canPreview &&
          <div className="receiver-insert"><button type="button" className="secondary" aria-disabled={pending}
            onClick={() => void send(device, 'preview')}>{localText('library:castPreview')}</button></div>}
        {movie.preparePlaylist && <>
          <div className="detail-start"><button className="start primary" type="button" aria-disabled={pending}
            onClick={() => void send(device, 'playlist')}><Icon name="play" /><span>{localText('library:playFromHere')}</span></button></div>
          <div className="receiver-insert"><small>{localText('library:castDefaults')}</small></div>
        </>}
        {current && <>
          {(!movie.preparePlaylist || movie.allowIndividualPlayback) && current.revision && current.queueControls && <div className="receiver-insert">
            <button type="button" className="secondary" aria-disabled={pending}
              onClick={() => void send(device, 'next')}>{localText('library:castNext')}</button>
            <button type="button" className="secondary" aria-disabled={pending}
              onClick={() => void send(device, 'last')}>{localText('library:castLast')}</button>
            {!movie.preparePlaylist && (movie.versionId || tracks.audio !== undefined || tracks.subtitle !== undefined) &&
              <small>{localText('library:castDefaults')}</small>}
          </div>}
          <p className="receiver-playing"><bdi>{current.title}</bdi><bdi dir="ltr">{formatPlaybackTime(current.position)}
            {!!current.duration && <> / {formatPlaybackTime(current.duration)}</>}</bdi></p>
          <ReceiverTransport key={current.revision ?? current.itemId} current={current} pending={pending} send={command => void send(device, command)} />
          {current.revision && current.queueControls && (current.repeat || current.shuffled !== undefined) &&
            <div className="receiver-modes">
              {order?.repeat && <button type="button" className="secondary" aria-disabled={pending}
                onClick={() => void send(device, { type: 'repeat', mode: order.repeat! })}>
                {localText(current.repeat === 'none' ? 'library:groupRepeatNone' :
                  current.repeat === 'all' ? 'library:groupRepeatAll' : 'library:groupRepeatOne')}
              </button>}
              {current.shuffled !== undefined && <SettingSwitch label={localText('library:groupShuffle')}
                checked={current.shuffled} disabled={pending} onChange={enabled => void send(device, { type: 'shuffle', enabled })} />}
            </div>}
          {device.canReviewQueue && <div className="receiver-list">
            <button type="button" className="secondary" aria-expanded={device.id === expanded} aria-disabled={pending}
              onClick={() => toggleQueue(device)}>{localText('player:queue')}</button>
            {device.id === expanded && (queue && queue.deviceId === device.id
              ? <ReceiverQueue queue={queue} pending={pending} submit={edit => void send(device, { type: 'queue-edit', review: queue, edit })} />
              : <p role="status">{localText(queueFailed || failed ? 'library:musicRestoreError' : 'library:loading')}</p>)}
          </div>}
        </>}
        {device.slotId === movie.slotId && controls?.revision && <ReceiverRemote remote={controls} expanded={selected === device} pending={pending}
          toggle={() => setRemote(selected === device ? undefined :
            { id: device.id, slotId: device.slotId, revision: controls.revision })}
          send={command => void send(device, command)} />}
      </section>;
    })}
  </>;
}

const padIcons = { up: 'up', left: 'chevron-left', select: 'check', right: 'chevron-right', down: 'down' } as const;
type Remote = NonNullable<PlaybackDevice['remote']>;

function ReceiverRemote({ remote, expanded, pending, toggle, send }: {
  remote: Remote; expanded: boolean; pending: boolean; toggle(): void; send(command: SourceRemoteInput): void;
}) {
  const id = useId(), disclosure = useRef<HTMLButtonElement>(null);
  const label = localText('library:castRemote');
  const keys = new Set(remote.keys.filter(key => Object.hasOwn(remoteKeyLabels, key)));
  const pad = (Object.keys(padIcons) as (keyof typeof padIcons)[]).filter(key => keys.has(key));
  const actions = [...keys].filter(key => !Object.hasOwn(padIcons, key));
  useLayoutEffect(() => {
    if (expanded) disclosure.current?.scrollIntoView({ block: 'start', inline: 'nearest' });
  }, [expanded]);
  function press(key: Remote['keys'][number]) {
    if (!pending && !document.hidden) send({ type: 'remote-key', key });
  }
  if (!keys.size && remote.text !== true) return null;
  return <div className="receiver-remote">
    <button ref={disclosure} type="button" className="receiver-remote-toggle secondary" aria-expanded={expanded}
      aria-controls={expanded ? id : undefined} aria-disabled={!expanded && pending} onClick={event => {
        if (!expanded && (pending || document.hidden)) return;
        event.currentTarget.focus({ preventScroll: true });
        toggle();
      }}>
      {label}<Icon name={expanded ? 'up' : 'down'} size={16} />
    </button>
    {expanded && <div id={id} role="group" aria-label={label} className="receiver-controls">
      {!!pad.length && <div className="receiver-pad" dir="ltr">
        {pad.map(key => <IconButton key={key} icon={padIcons[key]} data-key={key} label={localText(remoteKeyLabels[key])}
          aria-disabled={pending} onClick={() => press(key)} />)}
      </div>}
      {!!actions.length && <div className="receiver-keys">
        {actions.map(key => <button key={key} type="button" className="secondary" aria-disabled={pending}
          onClick={() => press(key)}>{localText(remoteKeyLabels[key])}</button>)}
      </div>}
      {remote.text === true && <RemoteText pending={pending} submit={text => send({ type: 'remote-text', text })} />}
    </div>}
  </div>;
}

function RemoteText({ pending, submit }: { pending: boolean; submit(text: string): void }) {
  const label = localText('library:castTypeText'), error = useId();
  const field = useRef<HTMLInputElement>(null);
  const [state, setState] = useState<'empty' | 'valid' | 'invalid'>('empty');
  // Keep the draft only in this device's field. Clear it synchronously before
  // the browser freezes the page, even if React cannot commit the collapse.
  useLayoutEffect(() => {
    const input = field.current!;
    const clear = () => { input.value = ''; };
    const change = () => { if (document.hidden) clear(); };
    window.addEventListener('pagehide', clear);
    document.addEventListener('visibilitychange', change);
    return () => {
      window.removeEventListener('pagehide', clear);
      document.removeEventListener('visibilitychange', change);
      clear();
    };
  }, []);
  return <form className="receiver-text" autoComplete="off" aria-label={label} onSubmit={event => {
    event.preventDefault();
    const input = field.current;
    if (pending || document.hidden || state !== 'valid' || !input || !validRemoteText(input.value)) return;
    const text = input.value;
    input.value = '';
    setState('empty');
    submit(text);
  }}>
    <input ref={field} type="text" dir="auto" aria-label={label} placeholder={label} readOnly={pending}
      autoComplete="off" autoCorrect="off" autoCapitalize="none" spellCheck={false} enterKeyHint="send"
      aria-invalid={state === 'invalid'} aria-describedby={state === 'invalid' ? error : undefined}
      onKeyDown={event => {
        if (event.key === 'Enter' && (event.nativeEvent.isComposing || event.repeat)) event.preventDefault();
      }}
      onInput={event => {
        const value = event.currentTarget.value;
        setState(!value ? 'empty' : validRemoteText(value) ? 'valid' : 'invalid');
      }} />
    <button className="primary" type="submit" aria-disabled={pending || state !== 'valid'}>{localText('library:castSendText')}</button>
    {state === 'invalid' && <small id={error} role="alert">{localText('library:castInvalidText')}</small>}
  </form>;
}

function ReceiverQueue(props: DeviceQueueProps) {
  const { rows, page, pages, current, show } = useDeviceQueue(props);
  const { pending } = props;
  const id = useId();
  const origin = useRef<HTMLElement | null>(null);
  const prompt = useRef<HTMLDivElement>(null);
  const selected = rows.find(row => row.prompt)?.index;
  useLayoutEffect(() => {
    if (selected !== undefined) {
      origin.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      const cancel = prompt.current?.querySelector('button');
      if (cancel) focusAndReveal(cancel);
    } else if (origin.current) {
      if (origin.current.isConnected && document.activeElement === document.body) focusAndReveal(origin.current);
      origin.current = null;
    }
  }, [selected]);
  return <>
    {pages > 1 && <div className="receiver-pages">
      <button type="button" className="secondary" aria-disabled={pending || !page} onClick={() => show(page - 1)}>
        {localText('library:previousPage')}</button>
      <bdi dir="ltr">{formatNumber(page + 1)} / {formatNumber(pages)}</bdi>
      <button type="button" className="secondary" aria-disabled={pending || page + 1 >= pages} onClick={() => show(page + 1)}>
        {localText('library:nextPage')}</button>
      {current !== page && <button className="secondary" type="button" aria-disabled={pending} onClick={() => show(current)}>
        {localText('library:nowPlaying')}</button>}
    </div>}
    <ol aria-label={localText('player:queue')} start={(rows[0]?.index ?? 0) + 1}>
      {rows.map(row => {
        const title = id + '-' + row.index;
        const ask = row.prompt;
        return <li key={row.index} aria-current={row.current || undefined}>
          <div className="receiver-entry" id={title}>
            <bdi>{row.current ? localText('library:nowPlaying') + ' · ' : ''}{row.label}</bdi>
            <bdi>{row.title}</bdi>
          </div>
          <div className="receiver-actions" role="group" aria-labelledby={title}>
            {row.select && <IconButton icon="play" label={localText('common:play')} aria-describedby={title}
              aria-disabled={pending} onClick={row.select} />}
            {row.up && <IconButton icon="up" label={localText('library:moveUp')} aria-describedby={title}
              aria-disabled={pending} onClick={row.up} />}
            {row.down && <IconButton icon="down" label={localText('library:moveDown')} aria-describedby={title}
              aria-disabled={pending} onClick={row.down} />}
            {row.remove && <IconButton icon="trash" label={localText('library:removeTrack')} aria-describedby={title}
              aria-disabled={pending} onClick={row.remove} />}
          </div>
          {ask && <div className="receiver-confirm" role="group" aria-label={ask.warning} ref={prompt}>
            <p role="alert">{ask.warning}</p>
            <button type="button" className="secondary" onClick={ask.cancel}>{localText('common:cancel')}</button>
            <button type="button" className="primary" aria-disabled={pending} onClick={ask.accept}>{ask.label}</button>
          </div>}
        </li>;
      })}
    </ol>
  </>;
}

function ReceiverTransport({ current, pending, send }: {
  current: NonNullable<PlaybackDevice['playing']>; pending: boolean; send(command: DeviceTransport): void;
}) {
  const step = useRef<ReturnType<typeof skipTarget> | undefined>(undefined);
  const { position: time, duration = 0, paused, canSeek: seekable } = current;
  const order = deviceQueue(current);
  return <><InlineTransport state={{ time, duration, paused, ended: false, seekable }} pending={pending}
    toggle={() => send({ type: paused ? 'resume' : 'pause' })} skip={seconds => {
      if (current.relativeSeek) return send({ type: 'seek-relative', offset: seconds });
      const next = step.current = skipTarget(step.current, time, duration, seconds, performance.now());
      if (next.target !== next.base) send({ type: 'seek', position: next.target });
    }}>
    <IconButton icon="stop" label={localText('library:stopCast')} aria-disabled={pending} onClick={() => send({ type: 'stop' })} />
  </InlineTransport>
  {order?.navigate &&
    <div className="receiver-queue" role="group" aria-label={localText('player:queue')} dir="ltr">
      <IconButton icon="previous" label={localText('library:castPreviousItem')}
        aria-disabled={pending || !order.previous} onClick={() => send({ type: 'previous' })} />
      {current.queue ? <bdi dir="ltr">{formatNumber(current.queue.index + 1)} / {formatNumber(current.queue.length)}</bdi> : <bdi>{localText('player:queue')}</bdi>}
      <IconButton icon="next" label={localText('library:castNextItem')}
        aria-disabled={pending || !order.next} onClick={() => send({ type: 'next' })} />
    </div>}
  {current.sound && <ReceiverSound sound={current.sound} pending={pending} send={send} />}
  {!!current.tracks?.length && <div className="receiver-tracks">
    {mediaTrackGroups(current.tracks, deviceTrackPreferences()).map(({ kind, rows, choices }) => {
      const audio = kind === 'audio';
      return <ChoiceMenu<number> key={kind} label={localText(audio ? 'player:audioTrack' : 'player:subtitles')}
        className="track-menu" triggerIcon={audio ? 'volume' : 'subtitles'} disabled={pending}
        {...trackMenuOptions(choices.filter(row => row.value !== -2), rows)} value={current[kind]}
        onChange={index => send({ type: audio ? 'audio-track' : 'subtitle-track', index })} />;
    })}
  </div>}</>;
}

function ReceiverSound({ sound, pending, send }: {
  sound: NonNullable<NonNullable<PlaybackDevice['playing']>['sound']>; pending: boolean; send(command: DeviceTransport): void;
}) {
  const { setVolume, volume, mute, muted } = sound;
  const [draft, setDraft] = useState<{ from?: number; text: string }>();
  const text = draft && draft.from === volume ? draft.text : String(volume ?? '');
  const valid = /^(?:0|[1-9]\d?|100)$/.test(text);
  const name = localText('player:volume');
  const step = (up: boolean) => {
    if (!(up ? sound.up : sound.down) && (!setVolume || volume === undefined)) return;
    const command = volumeStep(sound, up);
    return <IconButton icon={up ? 'plus' : 'minus'} label={localText(up ? 'admin:increase' : 'admin:decrease', { name })}
      aria-disabled={pending || !command} onClick={() => {
        setDraft(undefined);
        if (command) send(command);
      }} />;
  };
  return <form className="receiver-sound" aria-label={name} onSubmit={event => {
    event.preventDefault();
    if (!pending && setVolume && valid && Number(text) !== volume) send({ type: 'volume', level: Number(text) });
  }}>
    {mute && <IconButton icon={muted ? 'volume' : 'mute'} aria-disabled={pending}
      label={muted === undefined ? localText('player:mute') + ' / ' + localText('player:unmute')
        : localText(muted ? 'player:unmute' : 'player:mute')} onClick={() => send({ type: mute })} />}
    {step(false)}
    {setVolume ? <label dir="ltr"><input type="number" aria-label={name} min={0} max={100} step={1} required
      inputMode="numeric" readOnly={pending} value={text} onChange={event => setDraft({ text: event.currentTarget.value, from: volume })} />%</label>
      : volume !== undefined && <bdi dir="ltr">{volume}%</bdi>}
    {step(true)}
    {setVolume && <IconButton type="submit" icon="check" label={localText('common:apply')}
      aria-disabled={pending || !valid || Number(text) === volume} />}
  </form>;
}

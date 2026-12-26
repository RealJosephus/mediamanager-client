import { formatPlaybackTime, message as localText } from '@mediamanager/i18n';
import { deviceTrackPreferences } from '@mediamanager/i18n/react';
import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent } from 'react';
import type { DeviceTransport, LibraryMovie, PlaybackDevice } from '@mediamanager/app-state/library';
import { mediaTrackGroups, type Preselection } from '@mediamanager/app-state/video';
import { trackMenuOptions } from '@mediamanager/app-state/choice-search';
import type { openLibrarySource } from './library-source';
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
  source: ReturnType<typeof openLibrarySource>; movie: LibraryMovie; server: string;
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

export function DevicePanel({ source, movie, server, resume, tracks }: Props) {
  const slot = movie.slotId!;
  const [devices, update] = useState<PlaybackDevice[]>();
  const [refreshing, setRefreshing] = useState(true);
  const [busy, setBusy] = useState(false);
  const [failed, fail] = useState(false);
  const [notice, setNotice] = useState<{ sent: string } | 'error'>();
  const [retry, refresh] = useState(0);
  const revision = useRef(0);
  const sending = useRef(false);
  const readNow = useRef<() => void>(null);
  const reload = useRef<HTMLButtonElement>(null);
  const restore = useRef<HTMLElement | null>(null);

  useLayoutEffect(() => {
    const section = restore.current;
    restore.current = null;
    if (!section || document.activeElement !== document.body) return;
    const target = section.isConnected ? section.querySelector<HTMLButtonElement>('.inline-toggle') ??
      section.querySelector<HTMLButtonElement>('.start') : reload.current;
    if (target) focusAndReveal(target);
  }, [devices]);

  useEffect(() => {
    if (!notice || notice === 'error') return;
    const timer = setTimeout(() => setNotice(undefined), 3500);
    return () => clearTimeout(timer);
  }, [notice]);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let reading = false;
    const generation = ++revision.current;
    async function read() {
      // A manual refresh can join a background poll already in flight.
      if (reading || sending.current || revision.current !== generation) return;
      clearTimeout(timer);
      if (!document.hidden) {
        reading = true;
        try {
          const values = await source.call('playbackDevices', slot);
          if (revision.current === generation) {
            const active = document.activeElement;
            if (active && reload.current?.closest('.playback-devices')?.contains(active)) {
              restore.current = active.closest<HTMLElement>('.playback-devices > section');
            }
            update(values); fail(false);
          }
        } catch { if (revision.current === generation) fail(true); }
        finally {
          reading = false;
          if (revision.current === generation) setRefreshing(false);
        }
      }
      if (revision.current === generation) timer = setTimeout(read, 5000);
    }
    readNow.current = read;
    void read();
    return () => { readNow.current = null; ++revision.current; clearTimeout(timer); };
  }, [source, slot, retry]);

  async function send(device: PlaybackDevice, command: DeviceTransport | number | 'next' | 'last') {
    if (sending.current || refreshing || failed) return;
    sending.current = true;
    const generation = ++revision.current;
    setBusy(true);
    setNotice(undefined);
    const target = { slotId: device.slotId, id: device.id };
    try {
      if (typeof command === 'number') {
        await source.call('playOnDevice', target, { id: movie.id, versionId: movie.versionId, slotId: slot }, command, tracks);
      } else if (typeof command === 'string') {
        if (!device.playing?.revision || !device.playing.queueControls) throw Error('configuration-changed');
        await source.call('enqueueOnDevice', { ...target, revision: device.playing.revision }, { id: movie.id, slotId: slot }, command);
      } else await source.call('controlDevice', { ...target, revision: device.playing?.revision }, command);
      if (revision.current === generation) setNotice({ sent: device.name });
    } catch {
      if (revision.current === generation) setNotice('error');
    } finally {
      sending.current = false;
      if (revision.current === generation) { setBusy(false); refresh(value => value + 1); }
    }
  }

  const error = !refreshing && (failed || notice === 'error');
  const status = refreshing ? localText('library:searchingDevices') : failed ? localText('library:deviceRefresh') :
    notice === 'error' ? localText('library:castError') : notice && localText('library:requestSent', { name: notice.sent });
  const pending = busy || refreshing || failed;
  return <>
    <div className="receiver-source" data-failed={failed || undefined}>
      <p><bdi>{movie.title}</bdi>
        {!!devices?.length && <span role="status" data-error={error || undefined}>{status || <bdi title={server}>{server}</bdi>}</span>}
      </p>
      <LoadButton compactIcon="reload" ref={reload} label={localText(failed ? 'common:retry' : 'library:refreshDevices')}
        disabled={busy} pending={refreshing} load={() => { setNotice(undefined); setRefreshing(true); readNow.current?.(); }} />
    </div>
    {!devices?.length && <EmptyState icon={error ? 'warning' : 'tv'}
      title={status || localText('library:noReceivers')} hint={error || failed ? undefined : localText('library:castHelp')} />}
    {devices?.map(device => {
      const current = device.playing;
      return <section key={device.id} aria-label={device.name}>
        <h3><bdi>{device.name}</bdi>{device.client && <small dir="auto">{device.client}</small>}</h3>
        <PlaybackStart resume={resume} pending={pending} start={restart => void send(device, restart ? 0 : resume)} />
        {current && <>
          {current.revision && current.queueControls && <div className="receiver-insert">
            <button type="button" className="secondary" aria-disabled={pending}
              onClick={() => void send(device, 'next')}>{localText('library:castNext')}</button>
            <button type="button" className="secondary" aria-disabled={pending}
              onClick={() => void send(device, 'last')}>{localText('library:castLast')}</button>
            {(movie.versionId || tracks.audio !== undefined || tracks.subtitle !== undefined) &&
              <small>{localText('library:castDefaults')}</small>}
          </div>}
          <p className="receiver-playing"><bdi>{current.title}</bdi><bdi dir="ltr">{formatPlaybackTime(current.position)}
            {!!current.duration && <> / {formatPlaybackTime(current.duration)}</>}</bdi></p>
          <ReceiverTransport key={current.revision ?? current.itemId} current={current} pending={pending} send={command => void send(device, command)} />
          {current.revision && current.queueControls && (current.repeat || current.shuffled !== undefined) &&
            <div className="receiver-modes">
              {current.repeat && <button type="button" className="secondary" aria-disabled={pending}
                onClick={() => void send(device, { type: 'repeat', mode: current.repeat === 'none' ? 'all' : current.repeat === 'all' ? 'one' : 'none' })}>
                {localText(current.repeat === 'none' ? 'library:groupRepeatNone' :
                  current.repeat === 'all' ? 'library:groupRepeatAll' : 'library:groupRepeatOne')}
              </button>}
              {current.shuffled !== undefined && <SettingSwitch label={localText('library:groupShuffle')}
                checked={current.shuffled} disabled={pending} onChange={enabled => void send(device, { type: 'shuffle', enabled })} />}
            </div>}
        </>}
      </section>;
    })}
  </>;
}

function ReceiverTransport({ current, pending, send }: {
  current: NonNullable<PlaybackDevice['playing']>; pending: boolean; send(command: DeviceTransport): void;
}) {
  const step = useRef<ReturnType<typeof skipTarget> | undefined>(undefined);
  const { position: time, duration = 0, paused, canSeek: seekable } = current;
  return <><InlineTransport state={{ time, duration, paused, ended: false, seekable }} pending={pending}
    toggle={() => send({ type: paused ? 'resume' : 'pause' })} skip={seconds => {
      const next = step.current = skipTarget(step.current, time, duration, seconds, performance.now());
      if (next.target !== next.base) send({ type: 'seek', position: next.target });
    }}>
    <IconButton icon="stop" label={localText('library:stopCast')} aria-disabled={pending} onClick={() => send({ type: 'stop' })} />
  </InlineTransport>
  {current.revision && current.queueControls && (!current.queue || current.queue.length > 1) &&
    <div className="receiver-queue" role="group" aria-label={localText('player:queue')} dir="ltr">
      <IconButton icon="previous" label={localText('library:castPreviousItem')}
        aria-disabled={pending || current.queue?.index === 0} onClick={() => send({ type: 'previous' })} />
      {current.queue ? <bdi dir="ltr">{current.queue.index + 1} / {current.queue.length}</bdi> : <bdi>{localText('player:queue')}</bdi>}
      <IconButton icon="next" label={localText('library:castNextItem')}
        aria-disabled={pending || !!current.queue && current.queue.index === current.queue.length - 1 &&
          current.repeat !== 'one' && current.repeat !== 'all'} onClick={() => send({ type: 'next' })} />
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
    const native = up ? sound.up : sound.down;
    if (!native && (!setVolume || volume === undefined)) return;
    return <IconButton icon={up ? 'plus' : 'minus'} label={localText(up ? 'admin:increase' : 'admin:decrease', { name })}
      aria-disabled={pending || volume === (up ? 100 : 0)} onClick={() => {
        setDraft(undefined);
        if (native) send({ type: up ? 'volume-up' : 'volume-down' });
        else if (volume !== undefined) send({ type: 'volume', level: Math.min(100, Math.max(0, volume + (up ? 5 : -5))) });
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

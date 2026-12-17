import { message as localText } from '@mediamanager/i18n';
import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent } from 'react';
import { formatPlaybackTime } from '@mediamanager/i18n';
import type { DeviceTransport, LibraryMovie, PlaybackDevice } from '@mediamanager/app-state/library';
import type { Preselection } from '@mediamanager/app-state/video';
import type { openLibrarySource } from './library-source';
import { skipTarget } from '@mediamanager/host-core/player-osd';
import { InlineTransport, PlaybackStart } from './playback-buttons';
import { IconButton } from './library-heading';
import { Icon } from './icon';
import { Modal } from './modal';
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
  const [busy, setBusy] = useState(false);
  const [failed, fail] = useState(false);
  const [notice, setNotice] = useState<{ sent: string } | 'error'>();
  const [retry, refresh] = useState(0);
  const revision = useRef(0);
  const sending = useRef(false);
  const reload = useRef<HTMLButtonElement>(null);
  const restore = useRef<HTMLElement | null>(null);

  useLayoutEffect(() => {
    const section = restore.current;
    restore.current = null;
    if (!section || document.activeElement !== document.body) return;
    const target = section.isConnected && (section.querySelector<HTMLButtonElement>('.inline-toggle') ??
      section.querySelector<HTMLButtonElement>('.start'));
    (target || reload.current)?.focus({ preventScroll: true });
  }, [devices]);

  useEffect(() => {
    if (!notice || notice === 'error') return;
    const timer = setTimeout(() => setNotice(undefined), 3500);
    return () => clearTimeout(timer);
  }, [notice]);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const generation = ++revision.current;
    async function read() {
      if (!sending.current && !document.hidden) {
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
      }
      if (revision.current === generation) timer = setTimeout(read, 5000);
    }
    void read();
    return () => { ++revision.current; clearTimeout(timer); };
  }, [source, slot, retry]);

  async function send(device: PlaybackDevice, command: DeviceTransport | number) {
    if (sending.current) return;
    sending.current = true;
    const generation = ++revision.current;
    setBusy(true);
    setNotice(undefined);
    const target = { slotId: device.slotId, id: device.id };
    try {
      if (typeof command === 'number') {
        await source.call('playOnDevice', target, { id: movie.id, versionId: movie.versionId, slotId: slot }, command, tracks);
      } else await source.call('controlDevice', target, command);
      if (revision.current === generation) setNotice({ sent: device.name });
    } catch {
      if (revision.current === generation) setNotice('error');
    } finally {
      sending.current = false;
      if (revision.current === generation) { setBusy(false); refresh(value => value + 1); }
    }
  }

  const status = failed ? localText('library:deviceRefresh') : !devices ? localText('library:searchingDevices') :
    !devices.length ? localText('library:noReceivers') : notice === 'error' ? localText('library:castError') :
      notice && localText('library:requestSent', { name: notice.sent });
  return <>
    <div className="receiver-source">
      <p><bdi>{movie.title}</bdi>
        <span role="status" data-error={failed || notice === 'error' || undefined} title={status || server}>{status || <bdi>{server}</bdi>}</span>
      </p>
      <IconButton icon="reload" ref={reload} label={localText('library:refreshDevices')} aria-disabled={busy}
        onClick={() => { setNotice(undefined); refresh(value => value + 1); }} />
    </div>
    {!devices?.length && (devices || failed) && <p>{localText('library:castHelp')}</p>}
    {devices?.map(device => {
      const current = device.playing;
      const title = current?.title;
      return <section key={device.id}>
        <h3><bdi>{device.name}</bdi>{device.client && <> · <bdi>{device.client}</bdi></>}</h3>
        <PlaybackStart resume={resume} pending={busy || failed} start={restart => void send(device, restart ? 0 : resume)} />
        {current && <>
          <p><bdi>{title}</bdi> · <bdi dir="ltr">{formatPlaybackTime(current.position)}
            {!!current.duration && <> / {formatPlaybackTime(current.duration)}</>}</bdi></p>
          <ReceiverTransport key={current.itemId} current={current} pending={busy || failed} send={command => void send(device, command)} />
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
  return <InlineTransport state={{ time, duration, paused, ended: false, seekable }} pending={pending}
    toggle={() => send({ type: paused ? 'resume' : 'pause' })} skip={seconds => {
      const next = step.current = skipTarget(step.current, time, duration, seconds, performance.now());
      if (next.target !== next.base) send({ type: 'seek', position: next.target });
    }}>
    <IconButton icon="stop" label={localText('library:stopCast')} aria-disabled={pending} onClick={() => send({ type: 'stop' })} />
  </InlineTransport>;
}

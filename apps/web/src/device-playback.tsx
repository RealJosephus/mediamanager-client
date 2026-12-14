import { useEffect, useRef, useState } from 'react';
import { formatPlaybackTime } from '@mediamanager/i18n';
import type { DeviceTransport, LibraryMovie, PlaybackDevice } from '@mediamanager/app-state/library';
import type { Preselection } from '@mediamanager/app-state/video';
import type { openLibrarySource } from './library-source';
import { Icon } from './icon';
import { Modal } from './modal';
import './device-playback.css';

type Props = {
  source: ReturnType<typeof openLibrarySource>; movie: LibraryMovie; server: string;
  tracks: Preselection; resume: number; disabled: boolean;
};

export function DevicePlayback(props: Props) {
  const [opened, open] = useState(false);
  return <>
    <button className="secondary" type="button" disabled={props.disabled} aria-haspopup="dialog" onClick={() => open(true)}>
      <Icon name="tv" />Play on another device
    </button>
    {opened && <DevicePanel {...props} close={() => open(false)} />}
  </>;
}

function DevicePanel({ source, movie, server, resume, tracks, close }: Props & { close(): void }) {
  const slot = movie.slotId!;
  const [devices, update] = useState<PlaybackDevice[]>();
  const [busy, setBusy] = useState(false);
  const [failed, fail] = useState(false);
  const [notice, setNotice] = useState('');
  const [retry, refresh] = useState(0);
  const revision = useRef(0);
  const sending = useRef(false);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const generation = ++revision.current;
    async function read() {
      if (!sending.current && !document.hidden) {
        try {
          const values = await source.call('playbackDevices', slot);
          if (revision.current === generation) { update(values); fail(false); }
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
    setNotice('');
    const target = { slotId: device.slotId, id: device.id };
    try {
      if (typeof command === 'number') {
        await source.call('playOnDevice', target, { id: movie.id, versionId: movie.versionId, slotId: slot }, command, tracks);
      } else await source.call('controlDevice', target, command);
      if (revision.current === generation) setNotice('Request sent to ' + device.name + '.');
    } catch {
      if (revision.current === generation) setNotice('Could not send this request. Check the device and try again.');
    } finally {
      sending.current = false;
      if (revision.current === generation) { setBusy(false); refresh(value => value + 1); }
    }
  }

  return <Modal title="Play on another device" onCancel={close} className="playback-devices">
    <p><bdi>{movie.title}</bdi> · <bdi>{server}</bdi></p>
    <p>On your TV, open Sources and choose Receive on this TV for the same account.</p>
    <div role="status">{failed ? 'Could not refresh devices.' : !devices ? 'Looking for devices…' :
      !devices.length ? 'No receivers available.' : notice}</div>
    {devices?.map(device => {
      const current = device.playing;
      const title = current?.title;
      return <section key={device.id}>
        <h3><bdi>{device.name}</bdi>{device.client && <> · <bdi>{device.client}</bdi></>}</h3>
        {current && <p><bdi>{title}</bdi> · {formatPlaybackTime(current.position)}
          {!!current.duration && <> / {formatPlaybackTime(current.duration)}</>}</p>}
        <div>
          {resume > 0 && <button className="primary" type="button" disabled={busy || failed} onClick={() => void send(device, resume)}>
            Resume at {formatPlaybackTime(resume)}
          </button>}
          <button className={resume > 0 ? 'secondary' : 'primary'} type="button" disabled={busy || failed}
            onClick={() => void send(device, 0)}>Play from beginning</button>
        </div>
        {current && <div>
          <button className="secondary" type="button" disabled={busy || failed}
            onClick={() => void send(device, { type: current.paused ? 'resume' : 'pause' })}>
            {current.paused ? 'Resume' : 'Pause'}
          </button>
          {current.canSeek && <>
            <button type="button" className="secondary" disabled={busy || failed}
              onClick={() => void send(device, { type: 'seek', position: Math.max(0, current.position - 10) })}>Back 10 s</button>
            <button type="button" className="secondary" disabled={busy || failed}
              onClick={() => void send(device, { type: 'seek', position: Math.min(current.duration!, current.position + 30) })}>Forward 30 s</button>
          </>}
          <button className="secondary" type="button" disabled={busy || failed}
            onClick={() => void send(device, { type: 'stop' })}>Stop</button>
        </div>}
      </section>;
    })}
    <footer>
      <button type="button" className="secondary" disabled={busy} onClick={() => refresh(value => value + 1)}>Refresh devices</button>
      <button type="button" className="secondary" onClick={close}>Close</button>
    </footer>
  </Modal>;
}

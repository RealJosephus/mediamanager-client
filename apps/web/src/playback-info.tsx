import { useEffect, useLayoutEffect, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { SettingSwitch } from './setting-switch';
import type { PlaybackStatistics } from './playback-statistics';

type Rows = [string, string | number | undefined][];
interface Props {
  stage: RefObject<HTMLElement | null> | null;
  label: string;
  unavailable: string;
  read(): PlaybackStatistics | Promise<PlaybackStatistics>;
  rows(value: PlaybackStatistics): Rows;
  metric(value: number): string;
  preference?: { visible: boolean };
}

// All surfaces, including a site shadow root, use this switch, keyboard
// command and sampling lifetime. Only the decoder supplies the values.
export function PlaybackInfo(props: Props) {
  const { stage, preference } = props;
  const [open, setOpen] = useState(preference?.visible ?? false);
  useLayoutEffect(() => {
    const node = stage?.current;
    if (!node) return;
    function pressed(event: Event) {
      if ((event as CustomEvent).detail !== 'i' || event.defaultPrevented) return;
      event.preventDefault();
      setOpen(value => !value);
    }
    node.addEventListener('player-action', pressed);
    return () => node.removeEventListener('player-action', pressed);
  }, [stage]);
  useLayoutEffect(() => { if (preference) preference.visible = open; }, [open, preference]);
  return <>
    <SettingSwitch label={props.label} checked={open} onChange={setOpen} />
    {open && stage?.current && createPortal(<PlaybackMetrics {...props} />, stage.current)}
  </>;
}

function PlaybackMetrics({ read, rows, metric, label, unavailable }: Props) {
  const [stats, setStats] = useState<PlaybackStatistics>();
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    let timer: number;
    async function update() {
      try {
        const next = await read();
        if (active) { setStats(next); setError(''); }
      } catch (reason) { if (active) setError(String(reason)); }
      if (active) timer = window.setTimeout(update, 500);
    }
    void update();
    return () => { active = false; clearTimeout(timer); };
  }, [read]);
  const values = stats ? rows(stats) : [];
  return <div className="player-diagnostics playback-stats" aria-label={label}>
    {error ? <p role="status">{unavailable}</p> : <dl>{values.filter(([, value]) => value != null && value !== '').map(([name, value]) =>
      <div key={name}><dt>{name}</dt><dd>{typeof value === 'number' ? metric(value) : value}</dd></div>)}</dl>}
  </div>;
}

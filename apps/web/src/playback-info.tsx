import { useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type Ref, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { observePanelSize, observeScrollEdges } from './element-observers';
import { OsdIcon } from './osd-icon';
import { SettingSwitch } from './setting-switch';
import type { PlaybackStatistics } from './playback-statistics';

type Rows = [string, string | number | undefined, 'ltr'?][];
type Field = 'dimensions' | 'pipeline' | 'renderedFrames' | 'droppedFrames' | 'source' |
  'fallbackReason' | 'videoCodec' | 'codec' | 'hardwareDecoder';

export function playbackRows(stats: PlaybackStatistics, source: string, label: (key: Field) => string, metric: Props['metric']): Rows {
  return [
    [label('dimensions'), stats.width && stats.height ? `${metric(stats.width)} × ${metric(stats.height)}` : undefined, 'ltr'],
    [label('pipeline'), stats.pipeline],
    [label('renderedFrames'), stats.frames], [label('droppedFrames'), stats.dropped],
    [label('source'), source], [label('fallbackReason'), stats.fallback],
    [label('videoCodec'), stats.videoCodec], [label('codec'), stats.audioCodec],
    [label('hardwareDecoder'), stats.hardwareDecoder],
  ];
}

interface Props {
  stage: RefObject<HTMLElement | null> | null;
  label: string;
  closeLabel: string;
  closeSettings?(): void;
  unavailable: string;
  read(): PlaybackStatistics | Promise<PlaybackStatistics>;
  rows(value: PlaybackStatistics): Rows;
  metric(value: number): string;
  preference?: { visible: boolean };
  toggleRef?: Ref<() => void>;
  onVisibilityChange?(visible: boolean): void;
}

// All surfaces, including a site shadow root, use this switch, keyboard
// command and sampling lifetime. Only the decoder supplies the values.
export function PlaybackInfo(props: Props) {
  const { stage, preference } = props;
  const [open, setOpen] = useState(preference?.visible ?? false);
  useImperativeHandle(props.toggleRef, () => () => setOpen(value => !value), []);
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
  const notify = props.onVisibilityChange;
  useEffect(() => { notify?.(open); }, [open, notify]);
  function dismiss() {
    setOpen(false);
    stage?.current?.querySelector<HTMLElement>('[data-panel=settings]')?.focus({ preventScroll: true });
  }
  return <>
    <SettingSwitch label={props.label} checked={open} onChange={setOpen} />
    {open && stage?.current && createPortal(<PlaybackMetrics {...props} dismiss={dismiss} />, stage.current)}
  </>;
}

// Measure the same bars on the inline, native and isolated players. A short
// in-page video can put the readout below the picture without moving the video.
function placeMetrics(panel: HTMLElement, dockable: boolean) {
  const stage = panel.parentElement!;
  const header = stage.querySelector<HTMLElement>('.player-strip');
  const controls = stage.querySelector<HTMLElement>('.controls');
  let reveal = true;
  function place() {
    const box = stage.getBoundingClientRect();
    if (!box.height || stage.hasAttribute('data-controls-locked')) return;
    const strip = header?.getBoundingClientRect();
    const logo = header?.querySelector('.osd-brand img')?.getBoundingClientRect();
    const title = controls?.querySelector(':scope > .osd-title')?.getBoundingClientRect();
    const lock = controls?.querySelector('.transport-lock:not([hidden])')?.getBoundingClientRect();
    let top = Math.ceil(Math.max(strip?.bottom ?? box.top, logo?.bottom ?? box.top) - box.top) + 6;
    const bar = controls?.getBoundingClientRect().top ?? box.bottom;
    const floating = lock && lock.width > 0 && lock.top < bar;
    const inset = floating && (box.width >= 560 || lock.top - box.top - top < 96);
    const bottom = Math.min(bar, title?.height ? title.top : bar, floating && !inset ? lock.top : bar);
    let room = Math.floor(bottom - box.top - top) - 6;
    const dock = dockable && stage.matches('.stage:not([data-immersive])') && room < 160 &&
      (room < 64 || innerHeight - box.height > 170);
    // A small embedded video has no space outside its bounds. Borrow only
    // the title's slot, leaving both the header buttons and the scrubber live.
    const slot = !dock && room < 52 ? header?.querySelector(':scope > .osd-title')?.getBoundingClientRect() : undefined;
    const inHeader = !!slot && slot.width >= 100;
    if (inHeader) {
      const start = getComputedStyle(stage).direction === 'rtl' ? box.right - slot.right : slot.left - box.left;
      top = Math.max(0, Math.min(Math.ceil((strip?.top ?? box.top) - box.top) + 6, Math.floor(bottom - box.top) - 44));
      room = Math.floor(bottom - box.top - top) - 6;
      panel.style.setProperty('--stats-slot', start + 2 + 'px');
      panel.style.setProperty('--stats-width', slot.width - 4 + 'px');
      // Each pair needs two 17px lines and a 6px gap. Leave room for the border and end padding.
      panel.style.setProperty('--stats-rows', String(Math.max(1, Math.floor((room - 8) / 40))));
    }
    panel.toggleAttribute('data-in-header', inHeader);
    panel.toggleAttribute('data-docked', dock);
    panel.toggleAttribute('data-compact', !dock && (inHeader || room < 140));
    panel.toggleAttribute('data-inset', !dock && !!inset);
    panel.style.setProperty('--stats-top', top + 'px');
    panel.style.setProperty('--stats-room', Math.max(44, room) + 'px');
    const firstSample = reveal && !panel.querySelector('[aria-busy=true]');
    if (dock) {
      stage.style.setProperty('--stats-space', panel.offsetHeight + 8 + 'px');
      if (firstSample) panel.scrollIntoView({ block: 'nearest' });
    } else stage.style.removeProperty('--stats-space');
    if (firstSample) reveal = false;
  }
  place();
  const stop = observePanelSize(place, panel, stage, header, controls, header?.querySelector<HTMLElement>('.osd-brand img'),
    header?.querySelector<HTMLElement>(':scope > .osd-title'), controls?.querySelector<HTMLElement>(':scope > .osd-title'));
  window.addEventListener('resize', place);
  return () => {
    stop();
    window.removeEventListener('resize', place);
    stage.style.removeProperty('--stats-space');
  };
}

function PlaybackMetrics({ read, rows, metric, label, closeLabel, closeSettings, unavailable, dismiss }: Props & { dismiss(): void }) {
  const panel = useRef<HTMLDivElement>(null), body = useRef<HTMLDivElement>(null);
  const [stats, setStats] = useState<PlaybackStatistics>();
  const [error, setError] = useState(false);
  useLayoutEffect(() => {
    const node = panel.current!;
    const stop = placeMetrics(node, !!closeSettings);
    if (node.hasAttribute('data-docked')) closeSettings?.();
    return stop;
  }, [closeSettings]);
  useLayoutEffect(() => observeScrollEdges(body.current!, true), [error]);
  useEffect(() => {
    let active = true;
    let timer: number;
    async function update() {
      try {
        const next = await read();
        if (active) { setStats(next); setError(false); }
      } catch { if (active) setError(true); }
      if (active) timer = window.setTimeout(update, 500);
    }
    void update();
    return () => { active = false; clearTimeout(timer); };
  }, [read]);
  const values = stats ? rows(stats) : [];
  return <div ref={panel} className="player-diagnostics playback-stats" role="region" aria-label={label}
    onKeyDown={event => {
      if (event.defaultPrevented || event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey ||
        event.key !== 'Escape' && event.key.toLowerCase() !== 'i') return;
      event.preventDefault(); event.stopPropagation();
      if (!event.repeat) dismiss();
    }}>
    <div className="stats-heading">
      <strong>{label}</strong>
      <button type="button" className="panel-button" aria-label={closeLabel} title={closeLabel} onClick={dismiss}>
        <OsdIcon name="close" size={18} />
      </button>
    </div>
    <div ref={body} className="stats-body" aria-busy={!stats && !error}>
      {error ? <p role="status">{unavailable}</p> : <dl>{values.filter(([, value]) => value != null && value !== '').map(([name, value, dir]) =>
        <div key={name}><dt>{name}</dt><dd><bdi dir={dir}>{typeof value === 'number' ? metric(value) : value}</bdi></dd></div>)}</dl>}
    </div>
  </div>;
}

import { useMessages } from '@mediamanager/i18n/react';
type IconName = 'folder' | 'play' | 'pause' | 'expand' | 'close' | 'film' | 'check' | 'down';
export function Icon({ name }: { name: IconName }) {
  const paths = { folder: 'M3 7V5h6l2 2h10v12H3z', play: 'm8 5 11 7-11 7z', pause: 'M8 5v14M16 5v14',
    expand: 'M8 3H3v5m13-5h5v5M3 16v5h5m13-5v5h-5', close: 'm6 6 12 12M18 6 6 18',
    check: 'm5 12 4 4 10-10', down: 'm6 9 6 6 6-6',
    film: 'M3 5h18v14H3zM7 5v14M17 5v14M3 9h4m-4 6h4m10-6h4m-4 6h4' };
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={paths[name]} /></svg>;
}
function clock(seconds: number) {
  if (!Number.isFinite(seconds)) return '–:––';
  const value = Math.max(0, Math.floor(seconds)), hours = Math.floor(value / 3600);
  return (hours ? hours + ':' : '') + String(Math.floor(value / 60) % 60).padStart(hours ? 2 : 1, '0') + ':' + String(value % 60).padStart(2, '0');
}
export interface TransportState {
  time: number;
  duration: number;
  paused: boolean;
  ended: boolean;
}

interface Props {
  state: TransportState;
  immersive: boolean;
  onToggle(): void;
  onSeek(seconds: number): void;
  onFull(): void;
  onStop(): void;
}

export function Transport({ state, immersive, onToggle, onSeek, onFull, onStop }: Props) {
  const t = useMessages();
  const playLabel = state.ended ? t('common:replay') : state.paused ? t('common:play') : t('common:pause');
  return <div className="controls">
    <button aria-label={playLabel} onClick={onToggle}><Icon name={state.paused || state.ended ? 'play' : 'pause'} /></button>
    <span className="time">{clock(state.time)}</span>
    <input aria-label={t('player:seek')} type="range" min="0" max={Number.isFinite(state.duration) ? state.duration : 0} step="0.05"
      value={state.time} onChange={e => onSeek(e.currentTarget.valueAsNumber)} />
    <span className="time">{clock(state.duration)}</span>
    <button aria-label={immersive ? t('player:exitImmersive') : t('player:enterImmersive')} onClick={onFull}><Icon name="expand" /></button>
    <button aria-label={t('player:stop')} onClick={onStop}><Icon name="close" /></button>
  </div>;
}

import { icons, type IconName } from '@mediamanager/design-tokens';
import { osdPaths } from '../../../packages/plugins/player-osd.mjs';

export function PlayerIcon({ name, size = 20 }: { name: IconName; size?: number }) {
  if (!(name in osdPaths)) return <Icon name={name} size={size} />;
  return <svg viewBox="0 0 24 24" width={size} height={size} aria-hidden="true" focusable="false"
    className={icons[name].rtlMirror ? 'icon mm-svg-icon directional mm-svg-icon--rtl-mirror' : 'icon mm-svg-icon'}
    fill="currentColor" fillRule="evenodd" stroke="none">
    <path d={osdPaths[name as keyof typeof osdPaths]} />
  </svg>;
}

export function Icon({ name, size = 20 }: { name: IconName; size?: number }) {
  const shape = icons[name];
  return <svg viewBox={shape.viewBox} width={size} height={size} aria-hidden="true" focusable="false"
    className={shape.rtlMirror ? 'icon mm-svg-icon directional mm-svg-icon--rtl-mirror' : 'icon mm-svg-icon'}
    fill={shape.filled ? 'currentColor' : 'none'} stroke={shape.filled ? 'none' : 'currentColor'}
    strokeWidth={size <= 16 ? 1.5 : 1.75} strokeLinecap="round" strokeLinejoin="round">
    {shape.paths.map(d => <path key={d} d={d} />)}
  </svg>;
}

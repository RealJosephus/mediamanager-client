import { icons, type IconName } from '@mediamanager/design-tokens';
import { osdPaths } from '@mediamanager/host-core/player-osd';
import { OsdIcon, type OsdName } from './osd-icon';

type Props = { name: IconName | OsdName; size?: number };

export function PlayerIcon({ name, size = 20 }: Props) {
  if (!(name in osdPaths)) return <Icon name={name} size={size} />;
  return <OsdIcon name={name as OsdName} size={size} mirror={icons[name as IconName]?.rtlMirror} />;
}

export function Icon({ name, size = 20 }: Props) {
  const shape = icons[name as IconName];
  if (!shape) return <OsdIcon name={name as OsdName} size={size} />;
  return <svg viewBox={shape.viewBox} width={size} height={size} aria-hidden="true" focusable="false"
    className={shape.rtlMirror ? 'icon mm-svg-icon directional mm-svg-icon--rtl-mirror' : 'icon mm-svg-icon'}
    fill={shape.filled ? 'currentColor' : 'none'} stroke={shape.filled ? 'none' : 'currentColor'}
    strokeWidth={size <= 16 ? 1.5 : 1.75} strokeLinecap="round" strokeLinejoin="round">
    {shape.paths.map(d => <path key={d} d={d} />)}
  </svg>;
}

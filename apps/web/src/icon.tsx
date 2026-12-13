import { icons, type IconName } from '@mediamanager/design-tokens';

export function Icon({ name, size = 20 }: { name: IconName; size?: number }) {
  const shape = icons[name];
  return <svg viewBox={shape.viewBox} width={size} height={size} aria-hidden="true" focusable="false"
    className={shape.rtlMirror ? 'icon mm-svg-icon directional mm-svg-icon--rtl-mirror' : 'icon mm-svg-icon'}
    fill={shape.filled ? 'currentColor' : 'none'} stroke={shape.filled ? 'none' : 'currentColor'}
    strokeWidth={size <= 16 ? 1.5 : 1.75} strokeLinecap="round" strokeLinejoin="round">
    {shape.paths.map(d => <path key={d} d={d} />)}
  </svg>;
}

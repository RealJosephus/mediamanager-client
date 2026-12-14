import { icons, type IconName } from '@mediamanager/design-tokens';
import { useInterfaceDirection } from '@mediamanager/i18n/react';
import Svg, { Path } from 'react-native-svg';

export function Icon({ name, size = 32, color }: { name: IconName; size?: number; color: string }) {
  const direction = useInterfaceDirection();
  const shape = icons[name];
  const mirror = shape.rtlMirror && direction === 'rtl';
  return <Svg width={size} height={size} viewBox={shape.viewBox} accessible={false} pointerEvents="none"
    style={mirror ? { transform: [{ scaleX: -1 }] } : undefined}>
    {shape.paths.map(d => <Path key={d} d={d} fill={shape.filled ? color : 'none'}
      stroke={shape.filled ? 'none' : color} strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" />)}
  </Svg>;
}

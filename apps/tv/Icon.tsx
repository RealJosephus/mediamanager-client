import { icons, type IconName } from '@mediamanager/design-tokens';
import { useInterfaceDirection } from '@mediamanager/i18n/react';
import { osdPaths, skipGlyph } from '@mediamanager/host-core/player-osd';
import Svg, { Path, Text as SvgText } from 'react-native-svg';

export type ActionIcon = IconName | keyof typeof osdPaths | { skip: number };

export function ActionGlyph({ name, size, color, overlay }: { name: ActionIcon; size: number; color: string; overlay: boolean }) {
  const direction = useInterfaceDirection();
  if (typeof name === 'object') return <Svg width={size} height={size} viewBox={skipGlyph.viewBox} accessible={false} pointerEvents="none">
    <Path d={skipGlyph.path} transform={name.skip > 0 ? skipGlyph.forward : undefined} fill={color} />
    <SvgText x={skipGlyph.x} y={skipGlyph.y} textAnchor="middle" fontSize={skipGlyph.fontSize} fontWeight="bold" fill={color}>
      {Math.abs(name.skip)}
    </SvgText>
  </Svg>;
  if (name in icons && (!overlay || !(name in osdPaths))) return <Icon name={name as IconName} size={size} color={color} />;
  const mirror = icons[name as IconName]?.rtlMirror && direction === 'rtl';
  return <Svg width={size} height={size} viewBox="0 0 24 24" accessible={false} pointerEvents="none"
    style={mirror ? { transform: [{ scaleX: -1 }] } : undefined}>
    <Path d={osdPaths[name as keyof typeof osdPaths]} fill={color} fillRule="evenodd" />
  </Svg>;
}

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

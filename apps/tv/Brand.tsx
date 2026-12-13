import { colors, folioVectors } from '@mediamanager/design-tokens';
import Svg, { G, Path } from 'react-native-svg';

export function TVFolioSymbol({ size = 28, color = colors.dark.ink }: {
  readonly size?: number;
  readonly color?: string;
}) {
  return (
    <Svg width={size} height={size} viewBox={folioVectors.viewBox} accessible={false} pointerEvents="none">
      <G transform="translate(18 32) scale(0.96)">
        <Path fill={color} d={folioVectors.sheetsCompact} />
      </G>
    </Svg>
  );
}

export function TVFolioAppIcon({ size = 52 }: { readonly size?: number }) {
  return (
    <Svg width={size} height={size} viewBox={folioVectors.viewBox} accessible={false} pointerEvents="none">
      <Path fill="#0A0A0A" d={folioVectors.squircleOuter} />
      <Path fill="none" stroke="#262628" strokeWidth={18} d={folioVectors.squircleInner} />
      <G transform="translate(62.8 74.8) scale(0.8704)">
        <Path fill="#F5F5F5" d={folioVectors.sheetsCompact} />
      </G>
    </Svg>
  );
}

import { folioVectors } from '@mediamanager/design-tokens';

export function Brand({ compact = false }: { compact?: boolean }) {
  return <picture className="brand">
    <source media={compact ? '(max-width: 1023px)' : '(max-width: 639px)'} srcSet="./symbol.svg" width={32} height={32} />
    <img src="./brand.svg" width={180} height={32} alt="MediaManager" />
  </picture>;
}

export function FolioSymbol({ size = 17, currentColor = true, light = false }: {
  size?: number;
  currentColor?: boolean;
  light?: boolean;
}) {
  const fill = currentColor ? 'currentColor' : light ? '#0A0A0A' : '#F5F5F5';
  return <svg className="mm-svg-icon" width={size} height={size} viewBox={folioVectors.viewBox} aria-hidden="true" focusable="false">
    <g transform="translate(18 32) scale(0.96)">
      <path fill={fill} d={folioVectors.sheetsCompact} />
    </g>
  </svg>;
}

export function FolioAppIcon({ size = 48 }: { size?: number }) {
  if (size < 128) {
    return <svg className="mm-svg-icon" width={size} height={size} viewBox={folioVectors.viewBox} aria-hidden="true" focusable="false">
      <path fill="#0A0A0A" d={folioVectors.squircleOuter} />
      <path fill="none" stroke="#262628" strokeWidth={18} d={folioVectors.squircleInner} />
      <g transform="translate(62.8 74.8) scale(0.8704)">
        <path fill="#F5F5F5" d={folioVectors.sheetsCompact} />
      </g>
    </svg>;
  }
  return <svg className="mm-svg-icon" width={size} height={size} viewBox={folioVectors.viewBox} aria-hidden="true" focusable="false">
    <path fill="#141414" d={folioVectors.squircleOuter} />
    <path fill="#0A0A0A" d={folioVectors.squircleInner} />
    <g stroke="#1A1A1A" strokeWidth={3} fill="none" opacity={0.72}>
      {folioVectors.contourArcs.map(d => <path key={d} d={d} />)}
    </g>
    <g transform="translate(131.24 136.24) scale(0.74752)">
      <path fill="#F5F5F5" d={folioVectors.sheetsFull} />
    </g>
  </svg>;
}

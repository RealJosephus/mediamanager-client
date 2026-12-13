/**
 * Computes the contour-hugging top + rounded-shoulder SVG progress arc path
 * for the 58px (R = 29px) floating audio mini-player pill.
 *
 * Wraps 62 degrees down both left and right rounded shoulders at concentric
 * centerline inset s = 1.3px (r = 27.7px) so stroke caps never clip corners.
 */
export function computeMiniPlayerArchPath(widthPx: number, isRtl: boolean): string {
  const w = Math.max(180, Number(widthPx) || 504);
  const R = 29;
  const s = 1.3;
  const r = R - s;
  const theta = (62 * Math.PI) / 180;
  const dx = r * Math.sin(theta);
  const dy = r * Math.cos(theta);
  const leftX = (R - dx).toFixed(2);
  const rightX = (w - R + dx).toFixed(2);
  const tipY = (R - dy).toFixed(2);
  const topY = s.toFixed(2);
  const straightStart = R.toFixed(2);
  const straightEnd = (w - R).toFixed(2);
  const radStr = r.toFixed(2);
  if (isRtl) {
    return `M ${rightX} ${tipY} A ${radStr} ${radStr} 0 0 0 ${straightEnd} ${topY} L ${straightStart} ${topY} A ${radStr} ${radStr} 0 0 0 ${leftX} ${tipY}`;
  }
  return `M ${leftX} ${tipY} A ${radStr} ${radStr} 0 0 1 ${straightStart} ${topY} L ${straightEnd} ${topY} A ${radStr} ${radStr} 0 0 1 ${rightX} ${tipY}`;
}

import type { DanmakuComment } from '@mediamanager/plugin-sdk';
import { useLayoutEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';

// Keep the cost of drawing independent of comment count. Neighbouring bins
// share a little weight so isolated comments are visible on long movies.
function density(comments: readonly DanmakuComment[], duration: number, offset: number) {
  if (!Number.isFinite(duration) || duration <= 0) return;
  const count = Math.min(240, Math.max(48, Math.ceil(duration * 1.5)));
  const bins = new Float64Array(count);
  for (const comment of comments) {
    const time = comment.timeSeconds + offset;
    if (!(time >= 0 && time < duration)) continue;
    const index = Math.floor(time / duration * count);
    bins[index] = bins[index]! + 1;
  }
  const values = bins.map((n, i) => Math.sqrt((bins[i - 1] ?? 0) + 2 * n + (bins[i + 1] ?? 0)));
  const peak = Math.max(...values);
  if (!peak) return;
  const y = values.map(value => Math.round(100 - 98 * value / peak));
  let line = 'M0 ' + y[0];
  for (let i = 0; i < count; i++) {
    const end = (y[i]! + (y[i + 1] ?? y[i]!)) / 2;
    line += 'Q' + (i + .5) + ' ' + y[i] + ' ' + (i + 1) + ' ' + end;
  }
  return { count, line };
}

export function DanmakuHeatmap({ stage, comments, duration, offset }: {
  stage: HTMLElement; comments: readonly DanmakuComment[]; duration: number; offset: number;
}) {
  const [target, setTarget] = useState<Element | null>(null);
  useLayoutEffect(() => {
    const locate = () => setTarget(stage.querySelector('.timeline-heatmap'));
    locate();
    const observer = new MutationObserver(locate);
    observer.observe(stage, { childList: true });
    return () => observer.disconnect();
  }, [stage]);
  const curve = useMemo(() => density(comments, duration, offset), [comments, duration, offset]);
  if (!target || !curve) return null;
  return createPortal(<svg viewBox={'0 0 ' + curve.count + ' 100'} preserveAspectRatio="none" aria-hidden="true">
    <path d={curve.line + 'V100H0Z'} fill="currentColor" fillOpacity=".22" />
    <path d={curve.line} fill="none" stroke="currentColor" strokeWidth="1.25" vectorEffect="non-scaling-stroke" />
  </svg>, target);
}

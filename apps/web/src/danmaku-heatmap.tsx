import type { DanmakuComment } from '@mediamanager/plugin-sdk';
import { useLayoutEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { commentDensity } from './danmaku-layout';

function density(comments: readonly DanmakuComment[], duration: number, offset: number) {
  const values = commentDensity(comments, duration, offset);
  if (!values) return;
  const count = values.length;
  const y = values.map(value => Math.round(100 - 100 * value));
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

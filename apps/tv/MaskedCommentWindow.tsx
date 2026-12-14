import type { CommentLayout } from '@mediamanager/app-state/danmaku';
import type { MaskPlan } from '@mediamanager/host-core/video-mask';
import { useEffect, useMemo, useState } from 'react';
import { Text } from './LocalizedText';
import { View } from 'react-native';
import { nativeMaskConfiguration, type NativeMaskUpdate } from '../tauri/playback/foreground-mask';
import { lineMetrics, type TVComment } from './danmaku-timeline';

export interface TVMaskTarget {
  plan: MaskPlan;
  update(message: NativeMaskUpdate): Promise<void>;
  failed(): void;
  ready(): void;
}

export function MaskedCommentWindow({ target, cues, width, height, offset, layout, loaded }: {
  target: TVMaskTarget; layout: CommentLayout; loaded: boolean; cues: readonly TVComment[]; width: number; height: number; offset: number;
}) {
  const [active, setActive] = useState<TVMaskTarget>();
  useEffect(() => {
    let live = true;
    void target.update(nativeMaskConfiguration(target.plan)).then(() => { if (live) setActive(target); },
      () => { if (live) target.failed(); });
    return () => { live = false; void target.update({ type: 'clear' }).catch(() => {}); };
  }, [target]);
  return <MeasuredScene key={[width, height, layout.fontScale].join('/')} target={target} cues={cues}
    layout={layout} loaded={loaded} configured={active === target}
    width={Math.round(width)} height={Math.round(height)} offset={offset} />;
}

function MeasuredScene({ target, cues, width, height, offset, layout, loaded, configured }: {
  configured: boolean;
  target: TVMaskTarget; layout: CommentLayout; loaded: boolean; cues: readonly TVComment[]; width: number; height: number; offset: number;
}) {
  const { font, lineHeight, step } = lineMetrics(height, layout);
  const labels = useMemo(() => Array.from(new Set(cues.map(c => c.text))), [cues]);
  const [ink, setInk] = useState(new Map<string, number>());
  // Bound glyph metrics to the displayed window, including on long live sessions.
  useEffect(() => { setInk(previous => Array.from(previous.keys()).every(text => labels.includes(text))
    ? previous : new Map(labels.flatMap(text => previous.has(text) ? [[text, previous.get(text)!] as const] : []))); }, [labels]);
  useEffect(() => {
    if (!configured || !width || !height || !labels.every(text => ink.has(text))) return;
    let live = true;
    const rows = cues.flatMap(cue => {
      const start = cue.start + offset, end = cue.end + offset, size = ink.get(cue.text)!;
      if (end <= 0) return [];
      const from = cue.moving ? width : (width - size) / 2;
      const to = cue.moving ? -size : from;
      return [{ start: Math.max(0, start), end,
        fromX: Math.round(from + (to - from) * Math.max(0, -start) / (end - start)), toX: Math.round(to),
        y: Math.round(step * cue.lane), color: parseInt(cue.color.slice(1), 16), text: cue.text }];
    });
    void target.update({ type: 'scene', width, height, font, opacity: layout.opacity, cues: rows }).then(
      () => { if (live && loaded) target.ready(); },
      () => { if (live) target.failed(); });
    return () => { live = false; };
  }, [target, width, height, cues, offset, ink, labels, font, step, configured, loaded, layout.opacity]);
  return <View style={{ position: 'absolute', width, opacity: 0, alignItems: 'flex-start' }}>
    {labels.map(text => <Text key={text} numberOfLines={1} allowFontScaling={false}
      style={{ maxWidth: width, fontSize: font, lineHeight, includeFontPadding: false, fontWeight: '600' }}
      onLayout={({ nativeEvent: { layout } }) => {
        const value = layout.width;
        setInk(previous => previous.get(text) === value ? previous : new Map(previous).set(text, value));
      }}>{text}</Text>)}
  </View>;
}

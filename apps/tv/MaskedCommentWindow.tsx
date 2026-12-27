import type { CommentLayout } from '@mediamanager/app-state/danmaku';
import type { MaskPlan } from '@mediamanager/host-core/video-mask';
import { useEffect, useMemo, useState } from 'react';
import { Text } from './LocalizedText';
import { View } from 'react-native';
import { nativeMaskConfiguration, type NativeMaskUpdate } from '../tauri/playback/foreground-mask';
import type { LineMetrics, TVComment } from './danmaku-timeline';

export interface TVMaskTarget {
  plan: MaskPlan;
  update(message: NativeMaskUpdate): Promise<void>;
  failed(): void;
  ready(): void;
}

interface SceneProps {
  target: TVMaskTarget; layout: CommentLayout; loaded: boolean; cues: readonly TVComment[]; width: number; height: number; offset: number;
  metrics: LineMetrics;
}

export function MaskedCommentWindow(props: SceneProps) {
  const { target, width, height, metrics } = props;
  const [active, setActive] = useState<TVMaskTarget>();
  useEffect(() => {
    let live = true;
    void target.update(nativeMaskConfiguration(target.plan)).then(() => { if (live) setActive(target); },
      () => { if (live) target.failed(); });
    return () => { live = false; void target.update({ type: 'clear' }).catch(() => {}); };
  }, [target]);
  return <MeasuredScene key={[width, metrics.font].join('/')} {...props} configured={active === target}
    width={Math.round(width)} height={Math.round(height)} />;
}

function MeasuredScene({ target, cues, width, height, offset, layout, loaded, configured, metrics }: SceneProps & { configured: boolean }) {
  const { top, font, lineHeight, step } = metrics;
  const labels = useMemo(() => Array.from(new Set(cues.map(c => c.text))), [cues]);
  const [ink, setInk] = useState(new Map<string, number>());
  // Bound glyph metrics to the displayed window, including on long live sessions.
  useEffect(() => { setInk(previous => Array.from(previous.keys()).every(text => labels.includes(text))
    ? previous : new Map(labels.flatMap(text => previous.has(text) ? [[text, previous.get(text)!] as const] : []))); }, [labels]);
  useEffect(() => {
    if (!configured || !width || !height) return;
    let live = true;
    // Drop newly blocked lines immediately, even while measuring new arrivals.
    const measured = labels.every(text => ink.has(text));
    const rows = cues.flatMap(cue => {
      const start = cue.start + offset, end = cue.end + offset, size = ink.get(cue.text);
      if (end <= 0 || size === undefined) return [];
      const from = cue.moving ? width : (width - size) / 2;
      const to = cue.moving ? -size : from;
      return [{ start: Math.max(0, start), end,
        fromX: Math.round(from + (to - from) * Math.max(0, -start) / (end - start)), toX: Math.round(to),
        y: cue.y ?? Math.round(top + step * cue.lane), color: parseInt(cue.color.slice(1), 16), text: cue.text }];
    });
    void target.update({ type: 'scene', width, height, font, opacity: layout.opacity, cues: rows }).then(
      () => { if (live && loaded && measured) target.ready(); },
      () => { if (live) target.failed(); });
    return () => { live = false; };
  }, [target, width, height, cues, offset, ink, labels, font, top, step, configured, loaded, layout.opacity]);
  return <View style={{ position: 'absolute', width, opacity: 0, alignItems: 'flex-start' }}>
    {labels.map(text => <Text key={text} numberOfLines={1} allowFontScaling={false}
      style={{ maxWidth: width, fontSize: font, lineHeight, includeFontPadding: false, fontWeight: '600' }}
      onLayout={({ nativeEvent: { layout } }) => {
        const value = layout.width;
        setInk(previous => previous.get(text) === value ? previous : new Map(previous).set(text, value));
      }}>{text}</Text>)}
  </View>;
}

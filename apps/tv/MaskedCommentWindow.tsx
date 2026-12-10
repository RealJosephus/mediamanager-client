import type { MaskPlan } from '@mediamanager/host-core/video-mask';
import { useEffect, useMemo, useState } from 'react';
import { Text, View } from 'react-native';
import { nativeMaskConfiguration, type NativeMaskUpdate } from '../tauri/playback/foreground-mask';
import { laneCount, type TVComment } from './danmaku-timeline';

export interface TVMaskTarget {
  plan: MaskPlan;
  update(message: NativeMaskUpdate): Promise<void>;
  failed(): void;
}

export function MaskedCommentWindow({ target, cues, width, height, offset }: {
  target: TVMaskTarget; cues: readonly TVComment[]; width: number; height: number; offset: number;
}) {
  const [active, setActive] = useState<TVMaskTarget>();
  useEffect(() => {
    let live = true;
    void target.update(nativeMaskConfiguration(target.plan)).then(() => { if (live) setActive(target); },
      () => { if (live) target.failed(); });
    return () => { live = false; void target.update({ type: 'clear' }).catch(() => {}); };
  }, [target]);
  return active === target ? <MeasuredScene key={width + '/' + height} target={target} cues={cues}
    width={Math.round(width)} height={Math.round(height)} offset={offset} /> : null;
}

function MeasuredScene({ target, cues, width, height, offset }: {
  target: TVMaskTarget; cues: readonly TVComment[]; width: number; height: number; offset: number;
}) {
  const font = Math.max(1, Math.round(Math.min(42, height / (laneCount + 4))));
  const lineHeight = Math.floor(font * 1.25);
  const labels = useMemo(() => Array.from(new Set(cues.map(c => c.text))), [cues]);
  const [ink, setInk] = useState(new Map<string, number>());
  // Bound glyph metrics to the displayed window, including on long live sessions.
  useEffect(() => { setInk(previous => Array.from(previous.keys()).every(text => labels.includes(text))
    ? previous : new Map(labels.flatMap(text => previous.has(text) ? [[text, previous.get(text)!] as const] : []))); }, [labels]);
  useEffect(() => {
    if (!width || !height || !labels.every(text => ink.has(text))) return;
    let live = true;
    const rows = cues.flatMap(cue => {
      const start = cue.start + offset, end = cue.end + offset, size = ink.get(cue.text)!;
      if (end <= 0) return [];
      const from = cue.moving ? width : (width - size) / 2;
      const to = cue.moving ? -size : from;
      return [{ start: Math.max(0, start), end,
        fromX: Math.round(from + (to - from) * Math.max(0, -start) / (end - start)), toX: Math.round(to),
        y: Math.round((height - lineHeight) * cue.lane / (laneCount - 1)), color: parseInt(cue.color.slice(1), 16), text: cue.text }];
    });
    void target.update({ type: 'scene', width, height, font, cues: rows }).catch(() => { if (live) target.failed(); });
    return () => { live = false; };
  }, [target, width, height, cues, offset, ink, labels, font, lineHeight]);
  return <View style={{ position: 'absolute', width, opacity: 0, alignItems: 'flex-start' }}>
    {labels.map(text => <Text key={text} numberOfLines={1} allowFontScaling={false}
      style={{ maxWidth: width, fontSize: font, lineHeight, includeFontPadding: false, fontWeight: '600' }}
      onLayout={({ nativeEvent: { layout } }) => {
        const value = layout.width;
        setInk(previous => previous.get(text) === value ? previous : new Map(previous).set(text, value));
      }}>{text}</Text>)}
  </View>;
}

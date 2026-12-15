import type { CommentLayout } from '@mediamanager/app-state/danmaku';
import { useLayoutEffect, useRef } from 'react';
import type { DanmakuComment } from '@mediamanager/plugin-sdk';
import { nativeMaskConfiguration, type NativeCommentScene } from '../../tauri/playback/foreground-mask';
import { danmakuFont, commentClock, commentTimeline, type CommentClock } from './danmaku-layout';
import { paint } from './danmaku-renderer';
import type { MaskPlan, NativeMaskTarget } from './video-mask-plan';

// Only a bounded window of timed glyph metadata crosses IPC. libmpv samples and draws on the movie clock.
export function NativeCommentOverlay({ target, plan, comments, appearance, offset, readClock, failed }: {
  target: NativeMaskTarget; plan: MaskPlan; comments: readonly DanmakuComment[]; appearance: CommentLayout; offset: number;
  readClock(): CommentClock; failed(): void;
}) {
  const layer = useRef<HTMLDivElement>(null);
  const latest = useRef({ comments, appearance, offset, readClock, failed });
  latest.current = { comments, appearance, offset, readClock, failed };
  useLayoutEffect(() => {
    const element = layer.current!, stage = element.parentElement!;
    let closed = false, timer: ReturnType<typeof setTimeout>;
    let previousComments: readonly DanmakuComment[] | undefined;
    const sample = commentClock();
    let layout: ReturnType<typeof commentTimeline>, previousRect = '', lastWindow = NaN, lastRate = 0, lastEpoch = -1;
    const preview = document.createElement('canvas');
    const brush = preview.getContext('2d');
    let lastBypass = false, lastPosition = NaN;
    async function refresh() {
      if (closed) return;
      const { comments, appearance, readClock, offset } = latest.current;
      const rect = element.getBoundingClientRect(), screen = stage.getBoundingClientRect();
      const left = Math.round(rect.left - screen.left), top = Math.round(rect.top - screen.top);
      const key = [rect.width, rect.height, screen.width, screen.height, left, top, appearance.area, appearance.fontScale, appearance.speed, appearance.opacity].join('/');
      const clock = readClock(), frame = sample(clock, offset, performance.now());
      const start = Math.floor(frame.time / 3) * 3;
      const changed = previousComments !== comments || key !== previousRect;
      const bypass = !!clock.bypassMask;
      if (brush && rect.width && rect.height && screen.width && screen.height && Number.isFinite(start)
          && (changed || start !== lastWindow || clock.rate !== lastRate || frame.epoch !== lastEpoch
            || bypass !== lastBypass || bypass && frame.time !== lastPosition)) {
        const font = danmakuFont(rect.height, appearance);
        if (changed) {
          brush.font = '600 ' + font + 'px sans-serif';
          layout = commentTimeline(comments, rect.width, rect.height, text => brush.measureText(text).width, appearance);
          previousComments = comments;
          previousRect = key;
        }
        const scene: NativeCommentScene = { type: 'scene', width: Math.round(screen.width), height: Math.round(screen.height), font, opacity: appearance.opacity, cues: [] };
        // Keep the native model loaded. While the controls are visible, show
        // the same paused layout above the video and send an empty native scene.
        for (const cue of bypass ? [] : layout.window(frame, 6)) {
          const { text, color, mode } = cue.comment;
          const time = clock.time + (cue.start - frame.motion) * clock.rate;
          const end = clock.time + (cue.end - frame.motion) * clock.rate;
          if (end <= 0) continue;
          const fixed = mode === 'top' || mode === 'bottom';
          const x = fixed ? (rect.width - cue.width) / 2 : rect.width;
          const advance = fixed ? 0 : Math.max(0, -time) * layout.speed / clock.rate;
          scene.cues.push({ start: Math.max(0, time), end,
            fromX: Math.round(left + x - advance), toX: Math.round(left + (fixed ? x : -cue.width)),
            y: Math.round(top + cue.y), color: color && /^#[\da-f]{6}$/i.test(color) ? parseInt(color.slice(1), 16) : 0xffffff,
            text });
        }
        await target.update(scene);
        if (closed) return;
        const visible = bypass ? layout.visible(frame) : [];
        if (visible.length) {
          const scale = Math.min(devicePixelRatio, 2);
          preview.width = Math.round(rect.width * scale);
          preview.height = Math.round(rect.height * scale);
          preview.style.opacity = String(appearance.opacity / 100);
          brush.scale(scale, scale);
          brush.font = '600 ' + font + 'px sans-serif';
          for (const { cue, x } of visible) paint(brush, cue, x, cue.y + layout.lineHeight / 2, font);
          element.append(preview);
        } else preview.remove();
        lastBypass = bypass;
        lastPosition = frame.time;
        lastWindow = start;
        lastRate = clock.rate;
        lastEpoch = frame.epoch;
      }
      if (!closed) timer = setTimeout(() => { void refresh().catch(fail); }, 100);
    }
    function fail() { if (!closed) latest.current.failed(); }
    if (!brush) { fail(); return; }
    void target.update(nativeMaskConfiguration(plan)).then(refresh).catch(fail);
    return () => {
      closed = true; clearTimeout(timer); preview.remove();
      void target.update({ type: 'clear' }).catch(() => {});
    };
  }, [target, plan]);
  return <div ref={layer} className="danmaku-overlay" data-renderer="libmpv" aria-hidden="true" />;
}

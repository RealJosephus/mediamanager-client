import type { CommentLayout } from '@mediamanager/app-state/danmaku';
import { useLayoutEffect, useRef } from 'react';
import type { DanmakuComment } from '@mediamanager/plugin-sdk';
import { nativeMaskConfiguration, type NativeCommentScene } from '../../tauri/playback/foreground-mask';
import { danmakuFont, layoutDanmaku } from './danmaku-layout';
import type { MaskPlan, NativeMaskTarget } from './video-mask-plan';

// Only a bounded window of timed glyph metadata crosses IPC. libmpv samples and draws on the movie clock.
export function NativeCommentOverlay({ target, plan, comments, appearance, offset, readTime, failed }: {
  target: NativeMaskTarget; plan: MaskPlan; comments: readonly DanmakuComment[]; appearance: CommentLayout; offset: number;
  readTime(): number; failed(): void;
}) {
  const layer = useRef<HTMLDivElement>(null);
  const latest = useRef({ comments, appearance, offset, readTime, failed });
  latest.current = { comments, appearance, offset, readTime, failed };
  useLayoutEffect(() => {
    const element = layer.current!, stage = element.parentElement!;
    let closed = false, timer: ReturnType<typeof setTimeout>;
    let previousComments: readonly DanmakuComment[] | undefined;
    let layout: ReturnType<typeof layoutDanmaku>, previousRect = '', lastWindow = NaN, lastOffset = NaN;
    const brush = document.createElement('canvas').getContext('2d');
    async function refresh() {
      if (closed) return;
      const { comments, appearance, readTime, offset } = latest.current;
      const rect = element.getBoundingClientRect(), screen = stage.getBoundingClientRect();
      const left = Math.round(rect.left - screen.left), top = Math.round(rect.top - screen.top);
      const key = [rect.width, rect.height, screen.width, screen.height, left, top, appearance.area, appearance.fontScale, appearance.speed, appearance.opacity].join('/');
      const time = readTime() - offset, start = Math.floor(time / 3) * 3;
      const changed = previousComments !== comments || key !== previousRect;
      if (brush && rect.width && rect.height && screen.width && screen.height && Number.isFinite(start)
          && (changed || start !== lastWindow || offset !== lastOffset)) {
        const font = danmakuFont(rect.height, appearance);
        if (changed) {
          brush.font = '600 ' + font + 'px sans-serif';
          layout = layoutDanmaku(comments, rect.width, rect.height, text => brush.measureText(text).width, appearance);
          previousComments = comments;
          previousRect = key;
        }
        const scene: NativeCommentScene = { type: 'scene', width: Math.round(screen.width), height: Math.round(screen.height), font, opacity: appearance.opacity, cues: [] };
        let low = 0, high = layout.placed.length;
        while (low < high) {
          const mid = (low + high) >>> 1;
          if (layout.placed[mid]!.comment.timeSeconds < start - layout.maxAge) low = mid + 1;
          else high = mid;
        }
        for (let i = low; i < layout.placed.length; i++) {
          const cue = layout.placed[i]!, { text, color, mode, timeSeconds } = cue.comment;
          if (timeSeconds >= start + 6) break;
          if (cue.end <= start || cue.end + offset <= 0) continue;
          const fixed = mode === 'top' || mode === 'bottom';
          const x = fixed ? (rect.width - cue.width) / 2 : rect.width;
          const advance = fixed ? 0 : Math.max(0, -timeSeconds - offset) * layout.speed;
          scene.cues.push({ start: Math.max(0, timeSeconds + offset), end: cue.end + offset,
            fromX: Math.round(left + x - advance), toX: Math.round(left + (fixed ? x : -cue.width)),
            y: Math.round(top + cue.y), color: color && /^#[\da-f]{6}$/i.test(color) ? parseInt(color.slice(1), 16) : 0xffffff,
            text });
        }
        await target.update(scene);
        lastWindow = start;
        lastOffset = offset;
      }
      if (!closed) timer = setTimeout(() => { void refresh().catch(fail); }, 100);
    }
    function fail() { if (!closed) latest.current.failed(); }
    if (!brush) { fail(); return; }
    void target.update(nativeMaskConfiguration(plan)).then(refresh).catch(fail);
    return () => {
      closed = true; clearTimeout(timer);
      void target.update({ type: 'clear' }).catch(() => {});
    };
  }, [target, plan]);
  return <div ref={layer} className="danmaku-overlay" data-renderer="libmpv" aria-hidden="true" />;
}

import type { CommentLayout } from '@mediamanager/app-state/danmaku';
import { useLayoutEffect, useRef } from 'react';
import type { DanmakuComment } from '@mediamanager/plugin-sdk';
import { nativeMaskConfiguration, type NativeCommentScene } from '../../tauri/playback/foreground-mask';
import { danmakuFont, commentClock, commentRasterScale, commentTimeline, isFixedComment, type CommentClock, type PlacedComment } from './danmaku-layout';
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
    let closed = false, animation = 0;
    let previousComments: readonly DanmakuComment[] | undefined;
    const sample = commentClock();
    let layout: ReturnType<typeof commentTimeline>, lastWindow = NaN, lastEpoch = -1;
    const preview = document.createElement('canvas');
    const brush = preview.getContext('2d');
    let previousAppearance: CommentLayout | undefined, previousMode: CommentClock['maskMode'];
    let previousCues: PlacedComment[] = [], lastMotion = NaN, lastScale = 0;
    let previousRows: number | undefined;
    let bounds: { rect: DOMRect; screen: DOMRect } | undefined;
    const observer = new ResizeObserver(() => { bounds = undefined; });
    async function refresh() {
      if (closed) return;
      const { comments, appearance, readClock, offset } = latest.current;
      const changed = !bounds || !layout || previousComments !== comments || appearance !== previousAppearance;
      const { rect, screen } = bounds ??= { rect: element.getBoundingClientRect(), screen: stage.getBoundingClientRect() };
      const clock = readClock(), frame = sample(clock, offset, performance.now());
      const start = Math.floor(frame.time / 3) * 3;
      const mode = clock.maskMode ?? 'all';
      if (brush && rect.width && rect.height && screen.width && screen.height && Number.isFinite(start)) {
        const font = danmakuFont(rect.width, rect.height, appearance);
        if (changed) {
          brush.font = '600 ' + font + 'px sans-serif';
          layout = commentTimeline(comments, rect.width, rect.height, text => brush.measureText(text).width, appearance);
          previousComments = comments;
          previousAppearance = appearance;
        }
        // The native scene contains only glyphs that participate in masking.
        // Clear it once when controls appear, keeping the model and lanes alive.
        if (mode !== previousMode || (mode !== 'off' && (changed || start !== lastWindow ||
          frame.epoch !== lastEpoch || frame.subtitleRows !== previousRows))) {
          const scene: NativeCommentScene = { type: 'scene', width: Math.round(screen.width), height: Math.round(screen.height), font, opacity: appearance.opacity, cues: [] };
          const left = Math.round(rect.left - screen.left), top = Math.round(rect.top - screen.top);
          for (const cue of mode === 'off' ? [] : layout.window(frame, 6)) {
            const fixed = isFixedComment(cue.comment);
            if (fixed && mode === 'scroll') continue;
            const { text, color } = cue.comment;
            const time = cue.start + offset, end = cue.end + offset;
            if (end <= 0) continue;
            const x = fixed ? (rect.width - cue.width) / 2 : rect.width;
            const advance = fixed ? 0 : Math.max(0, -time) * layout.speed;
            scene.cues.push({ start: Math.max(0, time), end,
              fromX: Math.round(left + x - advance), toX: Math.round(left + (fixed ? x : -cue.width)),
              y: Math.round(top + cue.y), color: color && /^#[\da-f]{6}$/i.test(color) ? parseInt(color.slice(1), 16) : 0xffffff,
              text });
          }
          await target.update(scene);
          if (closed) return;
          previousMode = mode;
          previousRows = frame.subtitleRows;
          lastWindow = start;
          lastEpoch = frame.epoch;
        }
        // Draw exempt comments on the display clock, never at the native IPC polling rate.
        const visible = mode === 'all' ? [] : layout.visible(frame).filter(row => mode === 'off' || isFixedComment(row.cue.comment));
        const scale = commentRasterScale(rect.width, rect.height, window.devicePixelRatio);
        if (!visible.length) {
          if (preview.parentNode) preview.remove();
          previousCues.length = 0;
        } else if (changed || scale !== lastScale || visible.length !== previousCues.length || visible.some(({ cue }, i) =>
          cue !== previousCues[i] || (!isFixedComment(cue.comment) && lastMotion !== frame.motion))) {
          lastScale = scale;
          const w = Math.round(rect.width * scale), h = Math.round(rect.height * scale);
          if (preview.width !== w || preview.height !== h) { preview.width = w; preview.height = h; }
          brush.setTransform(scale, 0, 0, scale, 0, 0);
          brush.clearRect(0, 0, rect.width, rect.height);
          preview.style.opacity = String(appearance.opacity / 100);
          for (const { cue, x } of visible) paint(brush, cue, x, cue.y + layout.lineHeight / 2, font);
          if (!preview.parentNode) element.append(preview);
          previousCues = visible.map(row => row.cue);
          lastMotion = frame.motion;
        }
      }
      if (!closed) animation = requestAnimationFrame(() => { void refresh().catch(fail); });
    }
    function fail() { if (!closed) latest.current.failed(); }
    if (!brush) { fail(); return; }
    observer.observe(element);
    observer.observe(stage);
    void target.update(nativeMaskConfiguration(plan)).then(refresh).catch(fail);
    return () => {
      closed = true; cancelAnimationFrame(animation); observer.disconnect(); preview.remove();
      void target.update({ type: 'clear' }).catch(() => {});
    };
  }, [target, plan]);
  return <div ref={layer} className="danmaku-overlay" data-renderer="libmpv" aria-hidden="true" />;
}

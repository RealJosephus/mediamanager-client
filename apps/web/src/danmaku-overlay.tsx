import type { CommentLayout } from '@mediamanager/app-state/danmaku';
import { useLayoutEffect, useRef } from 'react';
import type { DanmakuComment } from '@mediamanager/plugin-sdk';
import { createDanmakuRenderer, type RenderUpdate } from './danmaku-renderer';
import { commentClock, commentRasterScale, type CommentClock } from './danmaku-layout';
import { startMaskSampling } from './video-mask-sampling';
import type { BrowserMaskSource, MaskPlan } from './video-mask-plan';

export function DanmakuOverlay({ comments, readClock, layout, offset, onError, mask, source, onMaskSupport, onMaskError }: {
  comments: readonly DanmakuComment[]; readClock(): CommentClock; layout: CommentLayout; offset: number; onError(): void;
  mask: MaskPlan | null; source?: BrowserMaskSource; onMaskSupport(supported: boolean): void; onMaskError(): void;
}) {
  const layer = useRef<HTMLDivElement>(null);
  const latest = useRef({ comments, readClock, layout, offset, onError, onMaskSupport, onMaskError });
  latest.current = { comments, readClock, layout, offset, onError, onMaskSupport, onMaskError };
  const gpuWorker = useRef<Worker | null>(null);
  useLayoutEffect(() => {
    const container = layer.current!;
    let worker: Worker | undefined, renderer: ReturnType<typeof createDanmakuRenderer> | undefined;
    let frame = 0, closed = false, pendingFrames = 0, previousTime = NaN;
    const sample = commentClock();
    let previousMotion = NaN, previousMode: CommentClock['maskMode'];
    let previousRows: number | undefined;
    let previousLayout: CommentLayout | undefined;
    let previousComments: readonly DanmakuComment[] | undefined;
    function canvas() {
      const element = document.createElement('canvas');
      container.replaceChildren(element);
      return element;
    }
    function send(data: RenderUpdate) {
      if (worker) worker.postMessage(data);
      else renderer?.update(data);
    }
    let pixelRatio = 0;
    function resize() {
      const width = Math.max(1, container.clientWidth), height = Math.max(1, container.clientHeight);
      pixelRatio = window.devicePixelRatio || 1;
      send({ type: 'size', width, height, scale: commentRasterScale(width, height, pixelRatio) });
    }
    function draw(now = performance.now()) {
      // Moving a window across displays can change density without a ResizeObserver notification.
      if ((window.devicePixelRatio || 1) !== pixelRatio) resize();
      const { readClock, layout, offset, comments } = latest.current;
      if (previousComments !== comments || previousLayout !== layout) {
        send({ type: 'comments', comments, appearance: layout });
        previousComments = comments; previousLayout = layout;
      }
      const clock = readClock();
      if (!Number.isFinite(clock.time)) return;
      const frame = sample(clock, offset, now);
      // On Safari a worker acknowledgement can arrive just after the next refresh.
      // Allow one queued frame while drawing, then skip stale samples until it catches up.
      // Showing or hiding controls must repaint even on a stationary frame.
      if (pendingFrames < 2 && (frame.time !== previousTime || frame.motion !== previousMotion ||
        previousMode !== clock.maskMode || previousRows !== frame.subtitleRows)) {
        if (worker) pendingFrames++;
        send({ type: 'time', ...frame, mediaTime: clock.time, maskMode: clock.maskMode });
        previousMode = clock.maskMode;
        previousRows = frame.subtitleRows;
        previousTime = frame.time;
        previousMotion = frame.motion;
      }
    }
    function fallback() {
      if (closed) return;
      gpuWorker.current = null;
      latest.current.onMaskSupport(false);
      worker?.terminate();
      worker = undefined;
      pendingFrames = 0;
      previousTime = NaN;
      previousComments = undefined;
      try { renderer = createDanmakuRenderer(canvas(), false); resize(); draw(); }
      catch { latest.current.onError(); }
    }
    const element = canvas();
    if (typeof element.transferControlToOffscreen === 'function') {
      try {
        const target = element.transferControlToOffscreen();
        worker = new Worker(new URL('./danmaku-render-worker.ts', import.meta.url), { type: 'module' });
        worker.onerror = worker.onmessageerror = fallback;
        worker.onmessage = ({ data }) => {
          if (data === 'drawn') pendingFrames--;
          else if (typeof data?.maskAvailable === 'boolean') {
            gpuWorker.current = data.maskAvailable ? worker! : null;
            latest.current.onMaskSupport(data.maskAvailable);
          } else if (data === 'mask-failed') latest.current.onMaskError();
          else fallback();
        };
        worker.postMessage({ type: 'open', canvas: target }, [target]);
      } catch { fallback(); }
    } else fallback();
    const observer = new ResizeObserver(resize);
    observer.observe(container);
    resize();
    function tick(now: number) {
      draw(now);
      frame = requestAnimationFrame(tick);
    }
    frame = requestAnimationFrame(tick);
    return () => {
      closed = true;
      gpuWorker.current = null;
      cancelAnimationFrame(frame);
      observer.disconnect();
      worker?.terminate();
      renderer?.close();
      container.replaceChildren();
    };
  }, []);
  useLayoutEffect(() => {
    const worker = gpuWorker.current;
    if (!mask || !source || !worker || !layer.current) return;
    try {
      return startMaskSampling(mask, source, layer.current, () => {
        const clock = latest.current.readClock();
        return clock.maskMode === 'off' ? undefined : clock.time;
      }, update => {
        if (worker === gpuWorker.current) worker.postMessage(update, update.type === 'mask' ? [update.image] : []);
      }, () => latest.current.onMaskError());
    } catch { latest.current.onMaskError(); }
  }, [mask, source]);
  return <div ref={layer} className="danmaku-overlay" style={{ opacity: layout.opacity / 100 }} aria-hidden="true" />;
}

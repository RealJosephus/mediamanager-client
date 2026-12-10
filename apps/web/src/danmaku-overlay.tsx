import { useLayoutEffect, useRef } from 'react';
import type { DanmakuComment } from '@mediamanager/plugin-sdk';
import { createDanmakuRenderer, type RenderUpdate } from './danmaku-renderer';
import { startMaskSampling } from './video-mask-sampling';
import type { BrowserMaskSource, MaskPlan } from './video-mask-plan';

export function DanmakuOverlay({ comments, readTime, offset, onError, mask, source, onMaskSupport, onMaskError }: {
  comments: readonly DanmakuComment[]; readTime(): number; offset: number; onError(): void;
  mask: MaskPlan | null; source?: BrowserMaskSource; onMaskSupport(supported: boolean): void; onMaskError(): void;
}) {
  const layer = useRef<HTMLDivElement>(null);
  const latest = useRef({ comments, readTime, offset, onError, onMaskSupport, onMaskError });
  latest.current = { comments, readTime, offset, onError, onMaskSupport, onMaskError };
  const gpuWorker = useRef<Worker | null>(null);
  useLayoutEffect(() => {
    const container = layer.current!;
    let worker: Worker | undefined, renderer: ReturnType<typeof createDanmakuRenderer> | undefined;
    let frame = 0, closed = false, pendingFrame = false, previousTime = NaN;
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
    function resize() {
      send({ type: 'size', width: Math.max(1, container.clientWidth), height: Math.max(1, container.clientHeight),
        scale: Math.min(window.devicePixelRatio || 1, 2) });
    }
    function draw() {
      const { readTime, offset, comments } = latest.current;
      if (previousComments !== comments) { send({ type: 'comments', comments }); previousComments = comments; }
      const mediaTime = readTime(), time = mediaTime - offset;
      if (!pendingFrame && Number.isFinite(time) && time !== previousTime) {
        pendingFrame = !!worker;
        send({ type: 'time', time, mediaTime });
        previousTime = time;
      }
    }
    function fallback() {
      if (closed) return;
      gpuWorker.current = null;
      latest.current.onMaskSupport(false);
      worker?.terminate();
      worker = undefined;
      pendingFrame = false;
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
          if (data === 'drawn') pendingFrame = false;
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
    function tick() {
      draw();
      frame = requestAnimationFrame(tick);
    }
    tick();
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
      return startMaskSampling(mask, source, layer.current, () => latest.current.readTime(), update => {
        if (worker === gpuWorker.current) worker.postMessage(update, update.type === 'mask' ? [update.image] : []);
      }, () => latest.current.onMaskError());
    } catch { latest.current.onMaskError(); }
  }, [mask, source]);
  return <div ref={layer} className="danmaku-overlay" aria-hidden="true" />;
}

import type { BrowserMaskSource, MaskOverlayUpdate, MaskPlan } from './video-mask-plan';
import type { MaskReply, MaskRequest } from './video-mask-worker';

function samplingRate(plan: MaskPlan) {
  const device = navigator as Navigator & { deviceMemory?: number; userAgentData?: { mobile: boolean } };
  const mobile = device.userAgentData?.mobile ?? /Android|iPhone|iPad|iPod|Mobile/i.test(device.userAgent);
  const compact = mobile || (device.deviceMemory ?? Infinity) <= 4
    || ('standalone' in navigator && 'orientation' in window);
  return compact ? plan.mobileHz : plan.desktopHz;
}

/** At most one captured decoder image or inference is in flight, including across seeks. */
export function startMaskSampling(plan: MaskPlan, source: BrowserMaskSource, overlay: HTMLElement,
  readTime: () => number | undefined, publish: (update: MaskOverlayUpdate) => void, failed: () => void) {
  source.lifetime?.throwIfAborted();
  const worker = new Worker(new URL('./video-mask-worker.ts', import.meta.url), { type: 'module' });
  const lifetime = new AbortController();
  const period = 1000 / samplingRate(plan);
  let ready = false, closed = false, busy = false, epoch = 0, pendingEpoch = 0, raf = 0;
  let sampled = NaN, pendingPts = NaN, lastAttempt = -Infinity, lastTime = NaN, lastTick = 0;
  const submit = (data: MaskRequest, transfer: Transferable[] = []) => worker.postMessage(data, transfer);
  function reset() {
    epoch++;
    sampled = NaN;
    lastAttempt = -Infinity;
    publish({ type: 'mask-clear' });
  }
  function close() {
    if (closed) return;
    closed = true;
    lifetime.abort();
    cancelAnimationFrame(raf);
    observer.disconnect();
    if (ready) {
      // Give a live delegate a chance to release its graph. Bound teardown even on context loss.
      const timeout = window.setTimeout(() => worker.terminate(), 250);
      const finish = () => { clearTimeout(timeout); worker.terminate(); };
      worker.onmessage = ({ data }: MessageEvent<MaskReply>) => {
        if (data.type === 'mask') data.image.close();
        else finish();
      };
      worker.onerror = worker.onmessageerror = finish;
      try { submit({ type: 'close' }); } catch { finish(); }
    } else worker.terminate();
    publish({ type: 'mask-clear' });
  }
  function fail() { if (!closed) { close(); failed(); } }
  const observer = new ResizeObserver(() => publish({ type: 'mask-rect', rect: source.rect(overlay) }));
  worker.onerror = worker.onmessageerror = fail;
  worker.onmessage = ({ data }: MessageEvent<MaskReply>) => {
    if (data.type === 'ready') { ready = true; return; }
    if (data.type === 'failed') { fail(); return; }
    if (data.type !== 'mask') return;
    busy = false;
    try {
      if (closed || document.hidden || pendingEpoch !== epoch) return;
      const time = readTime(), rect = source.rect(overlay);
      if (time !== undefined && rect && Math.abs(time - pendingPts) <= Math.max(0.5, 3 * period / 1000)) {
        // A transiently empty video rect during resize must not consume a paused frame.
        sampled = pendingPts;
        publish({ type: 'mask', image: data.image, pts: pendingPts, rect,
          temporalAlpha: time === pendingPts ? 0 : plan.temporalAlpha });
      } else publish({ type: 'mask-clear' });
    } catch { fail(); }
    finally { data.image.close(); }
  };
  async function capture(time: number) {
    busy = true;
    pendingEpoch = epoch;
    pendingPts = time;
    try {
      const frame = await source.sample(plan.inputWidth, plan.inputHeight);
      if (!frame) {
        busy = false;
        if (!closed && Number.isFinite(sampled)) reset();
        return;
      }
      try {
        if (closed || epoch !== pendingEpoch) { busy = false; return; }
        submit({ type: 'frame', frame }, [frame]);
      } finally { frame.close(); }
    } catch { fail(); }
  }
  function tick(now: number) {
    const time = readTime();
    if (time === undefined) {
      // Discard the last silhouette once. Keep the model ready for the first frame after the OSD hides.
      if (Number.isFinite(lastTime)) reset();
      lastTime = NaN;
      if (!closed) raf = requestAnimationFrame(tick);
      return;
    }
    const elapsed = (now - lastTick) / 1000;
    if (time < lastTime - 0.015 || time > lastTime + Math.max(0.25, elapsed * 3) || (elapsed > 1 && lastTick !== 0)) reset();
    lastTick = now;
    lastTime = time;
    if (ready && !document.hidden && !busy && Number.isFinite(time) && time !== sampled && now - lastAttempt >= period) {
      lastAttempt = now;
      void capture(time);
    }
    if (!closed) raf = requestAnimationFrame(tick);
  }
  try {
    observer.observe(overlay);
    source.lifetime?.addEventListener('abort', close, { signal: lifetime.signal });
    source.onSeek?.(reset, lifetime.signal);
    document.addEventListener('visibilitychange', reset, { signal: lifetime.signal });
    submit({ type: 'open', plan, assetRoot: new URL('.', document.baseURI).href });
    raf = requestAnimationFrame(tick);
  } catch (error) { close(); throw error; }
  return close;
}

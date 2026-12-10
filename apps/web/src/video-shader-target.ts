import { shaderHardwareTier, type ShaderBackend, type ShaderPlan, type ShaderTier } from '@mediamanager/host-core/video-shaders';

export interface ShaderTarget {
  backend: ShaderBackend;
  lifetime?: AbortSignal;
  tier(): Promise<ShaderTier>;
  apply(plan: ShaderPlan, allowSdr: boolean, signal: AbortSignal, failed: () => void): Promise<void>;
}

/** Observe EME before setting src or opening MSE, including the interval
 * between encountering init data and the application attaching MediaKeys. */
export function shaderLifetime(container: HTMLElement, session: AbortSignal, protectedContent?: boolean) {
  const controller = new AbortController();
  const stop = () => controller.abort();
  if (protectedContent || session.aborted) stop();
  else {
    session.addEventListener('abort', stop, { once: true, signal: controller.signal });
    for (const event of ['encrypted', 'webkitneedkey']) {
      container.addEventListener(event, stop, { capture: true, signal: controller.signal });
    }
  }
  return controller.signal;
}

export function hasMediaKeys(video: HTMLVideoElement) {
  return !!(video.mediaKeys || (video as HTMLVideoElement & { webkitKeys?: unknown }).webkitKeys);
}

export async function videoAdapter() {
  const adapter = await navigator.gpu?.requestAdapter({ powerPreference: 'high-performance' });
  if (!adapter) throw new Error('WebGPU unavailable');
  const nav = navigator as Navigator & { deviceMemory?: number; userAgentData?: { mobile: boolean; platform: string } };
  const platform = nav.userAgentData?.platform ?? nav.platform;
  const desktop = /Win|Mac|Linux|Chrome OS/i.test(platform)
    && !nav.userAgentData?.mobile && !/Android|iPhone|iPad|Quest|Mobile/i.test(nav.userAgent)
    && !(/Mac/i.test(platform) && nav.maxTouchPoints > 1);
  const info = adapter.info;
  const tier = shaderHardwareTier([info?.vendor, info?.architecture, info?.description].join(' '), desktop,
    !!info?.isFallbackAdapter || (nav.deviceMemory ?? Infinity) <= 4);
  return { adapter, tier };
}

export function webShaderTarget(source: HTMLVideoElement | HTMLCanvasElement | HTMLDivElement | null, lifetime: AbortSignal,
  frameNumber?: () => number): ShaderTarget | undefined {
  if (!source || !navigator.gpu || lifetime.aborted) return;
  const video = source instanceof HTMLVideoElement ? source
    : source instanceof HTMLDivElement ? source.querySelector<HTMLVideoElement>(':scope > video') : null;
  if (video && hasMediaKeys(video)) return;
  return {
    backend: 'webgpu', lifetime, tier: async () => (await videoAdapter()).tier,
    async apply(plan, allowSdr, signal, failed) {
      if (!allowSdr) throw new Error('SDR output requires consent');
      const active = AbortSignal.any([signal, lifetime]);
      active.throwIfAborted();
      const { presentShader } = await import('./video-shader-presenter');
      active.throwIfAborted();
      if (!(source instanceof HTMLDivElement)) return presentShader(source, frameNumber, plan, active, failed);

      // libmedia may create its surface after play() resolves, or replace it
      // while switching renderers. Only the decoder's current surface is input.
      const host = source;
      let previous: Element | null = null, rendering: AbortController | undefined;
      function attach() {
        const next = host.querySelector<HTMLVideoElement | HTMLCanvasElement>(':scope > video, :scope > canvas:not(.video-shader-output)');
        if (next === previous) return;
        previous = next;
        rendering?.abort();
        if (next) {
          rendering = new AbortController();
          const current = AbortSignal.any([active, rendering.signal]);
          void presentShader(next, frameNumber, plan, current, failed).catch(() => { if (!current.aborted) failed(); });
        }
      }
      const observer = new MutationObserver(attach);
      observer.observe(source, { childList: true, subtree: true });
      active.addEventListener('abort', () => { observer.disconnect(); rendering?.abort(); }, { once: true });
      attach();
    },
  };
}

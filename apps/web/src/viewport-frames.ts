import type { WebEngineTransport } from '@mediamanager/host-core/web-engine';
import type { ShaderPlan } from '@mediamanager/host-core/video-shaders';
import type { ScriptServices } from '@mediamanager/host-core/web-scripts';
import type { ShaderTarget } from './video-shader-target';
import type { FrameCommand, FrameStatus } from './viewport-video';

declare const __MM_FRAME_RENDERER__: string;

async function packagedGraph(plan: ShaderPlan, signal: AbortSignal) {
  const paths = new Set(plan.stages.map(stage => stage.asset));
  const assets = await Promise.all([...paths].map(async path => {
    const name = ['plugins', plan.pluginId, ...path.split('/')].map(encodeURIComponent).join('/');
    const response = await fetch(new URL(name, document.baseURI), { signal, redirect: 'error' });
    if (!response.ok) throw Error('Shader resource unavailable');
    return [path, await response.text()];
  }));
  const payload = JSON.stringify({ plan, assets });
  if (payload.length > 16 * 1024 * 1024) throw Error('Shader payload too large');
  return payload;
}

export function viewportFrames(exchange: ScriptServices['exchange'], lifetime: AbortSignal, headset = false) {
  const binding = '_video' + crypto.randomUUID().replaceAll('-', '');
  const selecting = new Map<string, symbol>();
  const selected = new Map<string, { document: string; media: number; abort: AbortController; target: ShaderTarget;
    check?(status: FrameStatus): void }>();
  async function send(tab: string, command?: FrameCommand): Promise<FrameStatus | undefined> {
    lifetime.throwIfAborted();
    const text = await exchange(tab, 'typeof ' + binding + '==="function"?' + binding + '('
      + (command ? JSON.stringify(command) : '') + '):null');
    if (!text || text.length > 1024) return;
    const status: FrameStatus = JSON.parse(text);
    if (!status || typeof status.document !== 'string' || !/^\d+(-\d+){3}$/.test(status.document)) return;
    if (!Number.isSafeInteger(status.media) || status.media < 0 ||
        command && (command.document !== status.document || command.media !== status.media)) return;
    return status;
  }
  function close(tab: string) {
    selecting.delete(tab);
    selected.get(tab)?.abort.abort();
    selected.delete(tab);
  }
  lifetime.addEventListener('abort', () => { for (const id of selected.keys()) close(id); }, { once: true });
  function geometry(current: FrameStatus) {
    if (!headset || !current.spatial || current.video !== 'available' && current.video !== 'unavailable') return;
    const { width, height } = current.spatial;
    if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0) return;
    const scale = Math.min(1, 3840 / width, 2160 / height);
    const w = Math.floor(width * scale / 2) * 2, h = Math.floor(height * scale / 2) * 2;
    if (w >= 160 && h >= 90) return { width: w, height: h };
  }
  async function space(tab: string, mediaKey: string) {
    const current = await send(tab);
    lifetime.throwIfAborted();
    const size = current && geometry(current);
    if (!current || !size || current.job || mediaKey !== current.document + '-' + current.media) throw Error('Video changed');
    return { binding, document: current.document, media: current.media, ...size };
  }
  function attach(tab: string, document: string, media: number) {
    const abort = new AbortController();
    const target: ShaderTarget = {
      backend: 'webgpu', lifetime: abort.signal,
      async tier() {
        for (let i = 0; i < 80; i++) {
          abort.signal.throwIfAborted();
          const status = await send(tab, { action: 'probe', document, media });
          if (status?.video !== 'available' || status.tier === 'unavailable') break;
          if (status.tier === 'fast' || status.tier === 'medium' || status.tier === 'hq') return status.tier;
          await new Promise(resolve => setTimeout(resolve, 100));
        }
        throw Error('WebGPU unavailable');
      },
      async apply(plan, allowSdr, signal, failed) {
        const active = AbortSignal.any([signal, abort.signal]);
        const data = await packagedGraph(plan, active);
        const job = crypto.randomUUID();
        const owner = selected.get(tab);
        active.throwIfAborted();
        if (!owner || owner.target !== target) throw Error('Viewport changed');
        function check(status: FrameStatus) {
          if (!active.aborted && (status.job !== job || status.state === 'failed')) failed();
        }
        const stop = () => {
          if (owner.check === check) owner.check = undefined;
          void send(tab, { action: 'stop', document, media, job }).catch(() => {});
        };
        active.addEventListener('abort', stop, { once: true });
        async function command(message: FrameCommand) {
          active.throwIfAborted();
          const status = await send(tab, message);
          if (status?.job !== job || status.state === 'failed') throw Error('Shader rejected');
        }
        try {
          await command({ action: 'prepare', document, media, job });
          // One bounded bridge message at a time. Never transfer video data.
          for (let offset = 0; offset < data.length; offset += 65536) {
            await command({ action: 'append', document, media, job, part: data.slice(offset, offset + 65536) });
          }
          await command({ action: 'start', document, media, job, allowSdr });
          active.throwIfAborted();
          owner.check = check;
        } catch (reason) { stop(); throw reason; }
      },
    };
    selected.set(tab, { abort, document, media, target });
  }
  const frames: NonNullable<WebEngineTransport['frames']> = {
    initialization: 'const ' + binding + ' = ' + __MM_FRAME_RENDERER__ + ';',
    async inspect(tab) {
      // A subview can vanish mid-read. Never interrupt ordinary navigation
      // or the plugin worker when a frame probe is unavailable.
      const owner = selected.get(tab);
      const request = selecting.get(tab);
      const current = await send(tab).catch(() => undefined);
      if (lifetime.aborted) return;
      if (owner === selected.get(tab) && request === selecting.get(tab)) {
        if (current?.video !== 'available' || owner && (current.document !== owner.document || current.media !== owner.media)) close(tab);
        else owner?.check?.(current);
      }
      if (current?.video === 'available' || current?.video === 'protected' || current?.video === 'unavailable') {
        const active = selected.get(tab);
        return { mediaKey: current.document + '-' + current.media, status: current.video, spatial: geometry(current),
          target: active?.document === current.document && active.media === current.media ? 'webgpu-canvas' : undefined };
      }
    },
    async select(tab, target, operation) {
      if (target === 'none') {
        close(tab);
        return { active: false, protectedContentBypassed: false };
      }
      if (target !== 'webgpu-canvas') throw Error('Unsupported frame target');
      const request = Symbol();
      selecting.set(tab, request);
      try {
        const current = await send(tab);
        lifetime.throwIfAborted();
        operation?.signal.throwIfAborted();
        if (selecting.get(tab) !== request) throw Error('Viewport changed');
        if (current?.video !== 'available') {
          close(tab);
          return { active: false, protectedContentBypassed: current?.video === 'protected' };
        }
        if (operation?.mediaKey && operation.mediaKey !== current.document + '-' + current.media) {
          close(tab);
          throw Error('Video changed');
        }
        if (selected.get(tab)?.document !== current.document || selected.get(tab)?.media !== current.media) {
          close(tab);
          attach(tab, current.document, current.media);
        }
        return { active: true, protectedContentBypassed: false };
      } finally { if (selecting.get(tab) === request) selecting.delete(tab); }
    },
    close,
  };
  return { frames, target: (tab: string) => selected.get(tab)?.target, space };
}

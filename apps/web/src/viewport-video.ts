import type { ShaderPlan, ShaderTier } from '@mediamanager/host-core/video-shaders';
import { presentShader } from './video-shader-presenter';
import { hasMediaKeys, videoAdapter } from './video-shader-target';
import { spatialViewport, type SpatialCommand } from './viewport-spatial';

export interface FrameStatus {
  document: string;
  media: number;
  video?: 'available' | 'protected' | 'unavailable';
  spatial?: { width: number; height: number };
  tier?: ShaderTier | 'pending' | 'unavailable';
  job?: string;
  state?: 'buffering' | 'compiling' | 'ready' | 'failed';
}

export type FrameCommand = { document: string; media: number } & (
  SpatialCommand | { action: 'probe' } | { action: 'stop'; job: string } | { action: 'prepare'; job: string } |
  { action: 'append'; job: string; part: string } | { action: 'start'; job: string; allowSdr: boolean }
);

// Compiled as one freestanding, non-module script. Only the engine evaluates
// the private binding. All frame processing stays inside this document.
export default function viewportVideo() {
  if (window !== window.top || !/^https?:$/.test(location.protocol)) return;
  const nonce = crypto.getRandomValues(new Uint32Array(4)).join('-');
  const encrypted = new WeakSet<HTMLVideoElement>();
  const screen = spatialViewport();
  const status: FrameStatus = { document: nonce, media: 0 };
  let input: HTMLVideoElement | undefined, controller: AbortController | undefined;
  let program = '';
  function stopShader() {
    controller?.abort();
    controller = undefined;
    program = '';
    delete status.job;
    delete status.state;
  }
  function stop() {
    screen.invalidate();
    delete status.spatial;
    stopShader();
  }
  function protectedVideo(event: Event) {
    if (!(event.target instanceof HTMLVideoElement)) return;
    encrypted.add(event.target);
    if (event.target === input) {
      stop();
      status.video = 'protected';
    }
  }
  for (const name of ['encrypted', 'webkitneedkey']) window.addEventListener(name, protectedVideo, true);
  window.addEventListener('emptied', event => {
    if (!(event.target instanceof HTMLVideoElement)) return;
    if (!hasMediaKeys(event.target)) encrypted.delete(event.target);
    if (event.target === input) { status.media++; stop(); }
  }, true);
  // A matched page can relinquish its video when an ad, choice overlay
  // or multiple plausible main players make it unsafe to enhance the frame.
  new MutationObserver(() => {
    if (document.documentElement?.hasAttribute('data-mm-skip-frames')) {
      status.media++;
      stop();
    }
  }).observe(document, { subtree: true, attributes: true, attributeFilter: ['data-mm-skip-frames'] });
  window.addEventListener('pagehide', () => { stop(); screen.close(); });
  for (const name of ['webkitbeginfullscreen', 'enterpictureinpicture', 'fullscreenchange']) {
    window.addEventListener(name, () => {
      if (input && (document.fullscreenElement === input || document.pictureInPictureElement === input ||
          (input as HTMLVideoElement & { webkitDisplayingFullscreen?: boolean }).webkitDisplayingFullscreen)) stop();
    }, true);
  }
  function primary() {
    let best: HTMLVideoElement | undefined, size = 0;
    for (const element of document.querySelectorAll('video')) {
      if (!element.videoWidth || !element.videoHeight || element.ended || !element.parentElement) continue;
      const rect = element.getBoundingClientRect();
      const area = Math.max(0, Math.min(innerWidth, rect.right) - Math.max(0, rect.left))
        * Math.max(0, Math.min(innerHeight, rect.bottom) - Math.max(0, rect.top));
      if (!area || getComputedStyle(element).visibility !== 'visible') continue;
      if (!best || (element.paused === best.paused ? area > size : !element.paused)) {
        best = element;
        size = area;
      }
    }
    return best;
  }
  function inspect() {
    const next = screen.active && input?.isConnected ? input : primary();
    if (next !== input) { stop(); status.media++; }
    input = next;
    if (!input || encrypted.has(input) || hasMediaKeys(input) || document.documentElement.hasAttribute('data-mm-skip-frames')
        || (input as HTMLVideoElement & { webkitDisplayingFullscreen?: boolean }).webkitDisplayingFullscreen
        || document.fullscreenElement === input || document.pictureInPictureElement === input) {
      status.video = !input ? undefined : encrypted.has(input) || hasMediaKeys(input) ? 'protected' : 'unavailable';
      stop();
      return;
    }
    status.spatial = input.videoWidth && input.videoHeight && !document.fullscreenElement &&
      typeof CSSStyleSheet.prototype.replaceSync === 'function' ? { width: input.videoWidth, height: input.videoHeight } : undefined;
    status.video = !navigator.gpu || typeof input.requestVideoFrameCallback !== 'function' || status.tier === 'unavailable'
      ? 'unavailable' : 'available';
    if (status.video !== 'available') stopShader();
  }
  function start(video: HTMLVideoElement, allowSdr: boolean) {
    const { plan, assets }: { plan: ShaderPlan; assets: [string, string][] } = JSON.parse(program);
    program = '';
    const lifetime = new AbortController();
    controller = lifetime;
    status.state = 'compiling';
    function failed() {
      if (controller !== lifetime) return;
      lifetime.abort();
      status.state = 'failed';
    }
    void presentShader(video, undefined, plan, lifetime.signal, failed, allowSdr, new Map(assets)).then(() => {
      if (!lifetime.signal.aborted) status.state = 'ready';
    }, failed);
  }
  return (command?: FrameCommand) => {
    if (command?.action === 'space' && command.op === 'leave' && command.document === nonce) {
      screen.close(command.media);
      return;
    }
    if (!command || command.action !== 'append') inspect();
    if (command?.action === 'space') {
      if (command.document !== nonce || command.media !== status.media || !input || !status.spatial || status.job) return;
      return JSON.stringify(screen.update(input, command));
    }
    if (command && command.document === nonce && command.media === status.media && input && status.video === 'available' && !screen.active) {
      if (command.action === 'probe' && !status.tier) {
        status.tier = 'pending';
        void videoAdapter().then(({ tier }) => { status.tier = tier; }, () => { status.tier = 'unavailable'; });
      } else if (command.action === 'prepare') {
        stopShader();
        status.job = command.job;
        status.state = 'buffering';
      } else if (command.action !== 'probe' && command.job === status.job) {
        if (command.action === 'stop') stopShader();
        else if (status.state === 'buffering') {
          if (command.action === 'start') start(input, command.allowSdr === true);
          else if (program.length + command.part.length <= 16 * 1024 * 1024) program += command.part;
          else stopShader();
        }
      }
    }
    return JSON.stringify(status);
  };
}

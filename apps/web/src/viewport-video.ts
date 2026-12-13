import type { ShaderPlan, ShaderTier } from '@mediamanager/host-core/video-shaders';
import { presentShader } from './video-shader-presenter';
import { hasMediaKeys, videoAdapter } from './video-shader-target';

export interface FrameStatus {
  document: string;
  media: number;
  video?: 'available' | 'protected' | 'unavailable';
  tier?: ShaderTier | 'pending' | 'unavailable';
  job?: string;
  state?: 'buffering' | 'compiling' | 'ready' | 'failed';
}

export type FrameCommand = { document: string; media: number } & (
  { action: 'probe' } | { action: 'stop'; job: string } | { action: 'prepare'; job: string } |
  { action: 'append'; job: string; part: string } | { action: 'start'; job: string }
);

// Compiled as one freestanding, non-module script. Only the engine evaluates
// the private binding. All frame processing stays inside this document.
export default function viewportVideo() {
  if (window !== window.top || !/^https?:$/.test(location.protocol)) return;
  const nonce = crypto.getRandomValues(new Uint32Array(4)).join('-');
  const encrypted = new WeakSet<HTMLVideoElement>();
  const status: FrameStatus = { document: nonce, media: 0 };
  let input: HTMLVideoElement | undefined, controller: AbortController | undefined;
  let program = '';
  function stop() {
    controller?.abort();
    controller = undefined;
    program = '';
    delete status.job;
    delete status.state;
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
  window.addEventListener('pagehide', stop);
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
    const next = primary();
    if (next !== input) { stop(); status.media++; }
    input = next;
    status.video = !input ? undefined : encrypted.has(input) || hasMediaKeys(input) ? 'protected'
      : document.documentElement.hasAttribute('data-mm-skip-frames') || !navigator.gpu || typeof input.requestVideoFrameCallback !== 'function' || status.tier === 'unavailable'
        || (input as HTMLVideoElement & { webkitDisplayingFullscreen?: boolean }).webkitDisplayingFullscreen
        || document.fullscreenElement === input || document.pictureInPictureElement === input ? 'unavailable' : 'available';
    if (status.video !== 'available') stop();
  }
  function start(video: HTMLVideoElement) {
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
    void presentShader(video, undefined, plan, lifetime.signal, failed, new Map(assets)).then(() => {
      if (!lifetime.signal.aborted) status.state = 'ready';
    }, failed);
  }
  return (command?: FrameCommand) => {
    if (!command || command.action !== 'append') inspect();
    if (command && command.document === nonce && command.media === status.media && input && status.video === 'available') {
      if (command.action === 'probe' && !status.tier) {
        status.tier = 'pending';
        void videoAdapter().then(({ tier }) => { status.tier = tier; }, () => { status.tier = 'unavailable'; });
      } else if (command.action === 'prepare') {
        stop();
        status.job = command.job;
        status.state = 'buffering';
      } else if (command.action !== 'probe' && command.job === status.job) {
        if (command.action === 'stop') stop();
        else if (status.state === 'buffering') {
          if (command.action === 'start') start(input);
          else if (program.length + command.part.length <= 16 * 1024 * 1024) program += command.part;
          else stop();
        }
      }
    }
    return JSON.stringify(status);
  };
}

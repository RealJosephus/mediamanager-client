import { supportsShaderTier, type ShaderPlan } from '@mediamanager/host-core/video-shaders';
import { compileShaderGraph } from './video-shader-gpu';
import { hasMediaKeys, videoAdapter } from './video-shader-target';

// Inspect the decoded frame, never the display's HDR capabilities. A stream
// may change transfer functions without replacing its media element.
export function isSdrFrame(video: HTMLVideoElement) {
  try {
    const frame = new VideoFrame(video);
    try {
      const transfer = frame.colorSpace.transfer;
      return transfer === 'bt709' || transfer === 'smpte170m' || transfer === 'iec61966-2-1';
    } finally { frame.close(); }
  } catch { return false; }
}

export async function presentShader(input: HTMLVideoElement | HTMLCanvasElement, frameNumber: (() => number) | undefined,
  plan: ShaderPlan, signal: AbortSignal, failed: () => void, allowSdr: boolean, packaged?: ReadonlyMap<string, string>) {
  const video = input instanceof HTMLVideoElement ? input : undefined;
  const { adapter, tier } = await videoAdapter();
  signal.throwIfAborted();
  if (!supportsShaderTier(tier, plan.tier) || (video && hasMediaKeys(video))) throw new Error('Shader unavailable');
  const device = await adapter.requestDevice();
  const canvas = document.createElement('canvas'), cues = document.createElement('div');
  const events = new AbortController();
  let context: GPUCanvasContext | null = null;
  let images: ReturnType<Awaited<ReturnType<typeof compileShaderGraph>>['allocate']> | undefined;
  let observer: ResizeObserver | undefined;
  let raf = 0, callback = 0, closed = false, drawing = false, needsFrame = false, generation = 0;
  function close() {
    if (closed) return;
    closed = true;
    events.abort(); observer?.disconnect();
    cancelAnimationFrame(raf); video?.cancelVideoFrameCallback?.(callback);
    canvas.remove(); cues.remove(); context?.unconfigure(); images?.destroy(); device.destroy();
  }
  function fail() { if (!closed) { close(); failed(); } }
  signal.addEventListener('abort', close, { once: true, signal: events.signal });
  try {
    signal.throwIfAborted();
    void device.lost.then(fail);
    device.addEventListener('uncapturederror', fail, { signal: events.signal });
    const graph = await compileShaderGraph(device, plan, events.signal, packaged);
    signal.throwIfAborted();
    if (closed || !input.parentElement) throw new Error('Shader surface unavailable');
    context = canvas.getContext('webgpu');
    if (!context) throw new Error('Shader surface unavailable');
    context.configure({ device, format: graph.format, alphaMode: 'opaque', colorSpace: 'srgb' });
    canvas.className = 'video-shader-output';
    canvas.setAttribute('aria-hidden', 'true');
    canvas.hidden = true;
    cues.className = 'text-subtitle-overlay';
    cues.setAttribute('aria-hidden', 'true');
    cues.hidden = true;
    input.after(canvas, cues);
    function layout() {
      const parent = input.parentElement;
      if (!parent) return;
      const style = getComputedStyle(input);
      if (packaged) {
        // The canvas and cues share the video's actual containing block.
        // No reparenting, portal, replacement of site controls or HTML sink.
        const box = { position: 'absolute', pointerEvents: 'none', margin: '0',
          inset: 'auto', top: input.offsetTop + 'px', left: input.offsetLeft + 'px',
          width: input.offsetWidth + 'px', height: input.offsetHeight + 'px',
          objectFit: style.objectFit, objectPosition: style.objectPosition, zIndex: style.zIndex,
          transform: style.transform, transformOrigin: style.transformOrigin, borderRadius: style.borderRadius };
        Object.assign(canvas.style, box);
        Object.assign(cues.style, box, { boxSizing: 'border-box', alignContent: 'end', textAlign: 'center',
          paddingBottom: '4%', color: 'white', font: '600 ' + Math.max(12, input.offsetHeight / 23) + 'px/1.3 sans-serif',
          textShadow: '0 1px 3px black, 0 0 5px black' });
        return;
      }
      const rect = input.getBoundingClientRect(), container = parent.getBoundingClientRect();
      Object.assign(canvas.style, { position: 'absolute', pointerEvents: 'none',
        left: (rect.left - container.left) + 'px', top: (rect.top - container.top) + 'px',
        width: rect.width + 'px', height: rect.height + 'px', objectFit: style.objectFit, objectPosition: style.objectPosition });
    }
    observer = new ResizeObserver(layout);
    observer.observe(input); observer.observe(input.parentElement); layout();
    if (packaged) {
      const changes = new MutationObserver(layout);
      for (const node of [input, input.parentElement]) changes.observe(node, { attributes: true, attributeFilter: ['class', 'style'] });
      events.signal.addEventListener('abort', () => changes.disconnect(), { once: true });
      document.addEventListener('fullscreenchange', layout, { signal: events.signal });
    }

    // Platform text tracks are normally painted inside the video element, below
    // the shader canvas. ASS, bitmap and decoder overlays already sit above it.
    function updateCues() {
      cues.replaceChildren();
      for (const track of Array.from(video?.textTracks ?? [])) {
        if (track.mode !== 'showing' || !['captions', 'subtitles'].includes(track.kind)) continue;
        for (const cue of Array.from(track.activeCues ?? [])) {
          if ('getCueAsHTML' in cue && typeof cue.getCueAsHTML === 'function') {
            const line = document.createElement('div'); line.append(cue.getCueAsHTML()); cues.append(line);
          }
        }
      }
      cues.hidden = canvas.hidden || !cues.childElementCount;
    }
    const options = { signal: events.signal };
    function observeTracks() {
      for (const track of Array.from(video?.textTracks ?? [])) track.addEventListener('cuechange', updateCues, options);
      updateCues();
    }
    video?.textTracks.addEventListener('addtrack', observeTracks, options);
    video?.textTracks.addEventListener('change', updateCues, options);
    observeTracks();
    function draw() {
      if (closed) return;
      if (!input.isConnected || (video && hasMediaKeys(video))) { fail(); return; }
      if (video && (video.seeking || video.readyState < 2)) return;
      if (video && !allowSdr && !isSdrFrame(video)) {
        generation++;
        canvas.hidden = cues.hidden = true;
        return;
      }
      if (drawing) { needsFrame = true; return; }
      try {
        const w = video?.videoWidth ?? input.width, h = video?.videoHeight ?? input.height;
        if (!w || !h) return;
        if (images?.width !== w || images.height !== h) {
          images?.destroy();
          images = graph.allocate(w, h, ({ fast: 192, medium: 384, hq: 768 })[tier] * 1024 * 1024);
          canvas.width = images.outputWidth; canvas.height = images.outputHeight;
        }
        const submitted = generation;
        images.draw(input, context!);
        drawing = true;
        void device.queue.onSubmittedWorkDone().then(() => {
          if (closed) return;
          drawing = false;
          if (submitted === generation && canvas.hidden && !video?.seeking && !(video && hasMediaKeys(video))) {
            canvas.hidden = false; updateCues();
          }
          if (needsFrame) { needsFrame = false; draw(); }
        }, fail);
      } catch { fail(); }
    }
    let last = NaN;
    function tick() {
      if (closed) return;
      if (video && typeof video.requestVideoFrameCallback === 'function') {
        callback = video.requestVideoFrameCallback(() => { draw(); tick(); });
      } else {
        raf = requestAnimationFrame(() => {
          const current = frameNumber?.() ?? video?.currentTime;
          if (current !== last) { last = current ?? NaN; draw(); }
          tick();
        });
      }
    }
    for (const event of ['seeking', 'emptied']) video?.addEventListener(event, () => {
      generation++; canvas.hidden = cues.hidden = true;
    }, options);
    for (const event of ['seeked', 'loadeddata', 'resize']) video?.addEventListener(event, draw, options);
    draw(); tick();
  } catch (error) { close(); throw error; }
}

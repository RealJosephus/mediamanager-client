import { createDanmakuRenderer, type RenderUpdate } from './danmaku-renderer';

let renderer: ReturnType<typeof createDanmakuRenderer> | undefined;
self.onmessage = ({ data }: MessageEvent<RenderUpdate | { type: 'open'; canvas: OffscreenCanvas }>) => {
  if (data.type === 'open') {
    renderer = createDanmakuRenderer(data.canvas, true);
    self.postMessage({ maskAvailable: renderer.supportsMask });
    data.canvas.addEventListener('webglcontextlost', () => self.postMessage('renderer-lost'));
  } else if (data.type === 'mask') {
    try { if (renderer) renderer.update(data); else data.image.close(); }
    catch {
      renderer?.update({ type: 'mask-clear' });
      self.postMessage('mask-failed');
    }
  } else {
    renderer?.update(data);
    if (data.type === 'time') self.postMessage('drawn');
  }
};

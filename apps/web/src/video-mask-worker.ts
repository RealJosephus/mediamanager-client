import { openGpuMask } from './video-mask-gpu';
import type { MaskPlan } from './video-mask-plan';

export type MaskRequest =
  | { type: 'open'; plan: MaskPlan; assetRoot: string }
  | { type: 'frame'; frame: ImageBitmap }
  | { type: 'close' };
export type MaskReply = { type: 'ready' | 'failed' | 'closed' } | { type: 'mask'; image: ImageBitmap };

const lifetime = new AbortController();
let executor: Awaited<ReturnType<typeof openGpuMask>> | undefined;
self.onmessage = async ({ data }: MessageEvent<MaskRequest>) => {
  try {
    if (data.type === 'close') {
      lifetime.abort();
      executor?.close();
      self.postMessage({ type: 'closed' });
      self.close();
    } else if (data.type === 'open') {
      executor = await openGpuMask(data.plan, data.assetRoot, lifetime.signal);
      self.postMessage({ type: 'ready' });
    } else {
      try {
        if (!executor) throw new Error('Mask executor unavailable');
        const image = executor.infer(data.frame);
        try { self.postMessage({ type: 'mask', image }, { transfer: [image] }); }
        finally { image.close(); }
      } finally { data.frame.close(); }
    }
  } catch {
    self.postMessage({ type: 'failed' });
    executor?.close();
    self.close();
  }
};

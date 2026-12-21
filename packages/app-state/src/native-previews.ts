export interface NativePreviewSource {
  revision: number;
  read(revision: number, request: string): Promise<string>;
}

let sequence = 0;
const maxFrames = 64;

// The decoder owns the packet cache, the index and all network decisions.
// Only keep a short history of already scaled images on the presentation side.
export function nativePreviews({ revision, read }: NativePreviewSource) {
  const history = new Map<number, string>();
  let stop: (() => void) | undefined;
  function cancel() {
    stop?.();
    stop = undefined;
  }
  function hover(seconds: number, show: (image: string) => void) {
    cancel();
    if (!Number.isSafeInteger(revision) || revision <= 0 || !Number.isFinite(seconds) || seconds < 0) return;
    const cached = history.get(seconds);
    if (cached) {
      history.delete(seconds);
      history.set(seconds, cached);
      show(cached);
      return;
    }

    const id = ++sequence;
    const request = async (action: 'cache' | 'probe' | 'cancel') => read(revision, JSON.stringify({ id, seconds, action }));
    const start = Date.now();
    let timer: ReturnType<typeof setTimeout>;
    let sent = false;
    const abort = () => {
      clearTimeout(timer);
      clearTimeout(deadline);
      if (sent) void request('cancel').catch(() => {});
    };
    const deadline = setTimeout(() => { if (stop === abort) cancel(); }, 2400);
    stop = abort;
    async function poll(action: 'cache' | 'probe') {
      if (stop !== abort) return;
      sent = true;
      try {
        const value = await request(action);
        if (stop !== abort) return;
        if (value === 'pending') {
          timer = setTimeout(() => void poll(action), 32);
          return;
        }
        if (value === 'probe' && action === 'cache') {
          timer = setTimeout(() => void poll('probe'), Math.max(0, 220 - (Date.now() - start)));
          return;
        }
        clearTimeout(deadline);
        stop = undefined;
        if (typeof value !== 'string' || value.length > 90_000 || !/^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/.test(value)) return;
        if (history.size >= maxFrames) history.delete(history.keys().next().value!);
        history.set(seconds, value);
        show(value);
      } catch {
        if (stop === abort) cancel();
      }
    }
    // Coalesce pointer events from one paint before crossing a native bridge.
    timer = setTimeout(() => void poll('cache'), 16);
  }
  return { hover, cancel };
}

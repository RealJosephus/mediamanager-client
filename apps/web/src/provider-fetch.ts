import type { SourceFetch } from '@mediamanager/plugin-sdk';
import type { providerChannel, ProviderHttpRequest, ProviderHttpResponse } from './provider-channel.ts';
import { requestBody } from './request-body.ts';

export function providerFetch(call: ReturnType<typeof providerChannel>['call']) {
  const originals = new WeakMap<Response, { id: number; body: Response['body']; finish(): void }>();
  let serial = 0;
  const scopedFetch: SourceFetch = async (input, init) => {
    const request = new Request(input, init);
    const signal = init?.signal ?? request.signal;
    if (signal.aborted) throw Error('aborted');
    const id = ++serial;
    const body = await requestBody(request, init);
    if (signal.aborted) throw Error('aborted');
    let active = true;
    let output: ReadableStreamDefaultController<Uint8Array<ArrayBuffer>> | undefined;
    function finish() {
      active = false;
      signal.removeEventListener('abort', abort);
    }
    function cancel() {
      if (!active) return;
      finish();
      return call<void>('abort', id).catch(() => {});
    }
    function abort() {
      // Even a paused reader must observe the abort through reader.closed.
      // A pending read can still receive a reply after cancellation.
      output?.error(signal.reason ?? Error('aborted'));
      void cancel();
    }
    signal.addEventListener('abort', abort, { once: true });
    let received = false;
    try {
      const options: ProviderHttpRequest = { url: request.url, method: request.method, headers: Array.from(request.headers),
        body, redirect: request.redirect, keepalive: request.keepalive, timeoutMs: init?.timeoutMs,
        bufferResponseBytes: init?.bufferResponseBytes, sessionCookies: init?.sessionCookies };
      const meta = await call<ProviderHttpResponse>('fetch', id, options);
      received = true;
      if (signal.aborted) throw Error('aborted');
      if (meta.empty || meta.bufferedBody) finish();
      const stream = !active ? null : new ReadableStream<Uint8Array<ArrayBuffer>>({
        start(controller) { output = controller; },
        async pull(controller) {
          try {
            const bytes = await call<Uint8Array<ArrayBuffer> | null>('read', id);
            if (!active) return;
            if (bytes === null) { finish(); controller.close(); }
            else controller.enqueue(bytes);
          } catch (error) { finish(); throw error; }
        },
        cancel,
      }, { highWaterMark: 0 });
      const response = new Response(meta.bufferedBody ?? stream, meta);
      Object.defineProperties(response, { url: { value: meta.url }, redirected: { value: meta.redirected } });
      if (stream) originals.set(response, { id, finish, body: response.body });
      return response;
    } catch (error) {
      // The host releases a rejected fetch before replying. Only a successful
      // handoff can leave a body behind if Response construction then fails.
      if (received) void cancel();
      else finish();
      if (signal.aborted) throw Error('aborted');
      throw error;
    }
  };
  function takeOriginalBody(response: Response) {
    const original = originals.get(response);
    if (!original || !response.body || original.body !== response.body || response.bodyUsed || response.body.locked) return;
    originals.delete(response);
    const reader = response.body.getReader();
    return { id: original.id, finish() { original.finish(); reader.releaseLock(); } };
  }

  return { scopedFetch, takeOriginalBody };
}

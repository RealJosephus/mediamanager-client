import './base64.mjs';
import { URL, URLSearchParams } from 'whatwg-url-minimum';
import { TextDecoder, TextEncoder } from '@exodus/bytes/encoding-lite.js';
import { fromBase64, toBase64 } from '@exodus/bytes/base64.js';
import { Headers, Request, Response as BufferResponse } from 'whatwg-fetch';
import { AbortController as BaseController, AbortSignal } from 'abort-controller';
import { attachResponseBody } from '../plugin-response.ts';

// The native VM only accepts messages and drains microtasks. No React Native globals,
// module loader, database connection, file handles or decoder surfaces are installed.
const waiters = new Map(), outbox = [];
let serial = 0;
export function service(method, ...args) {
  const id = ++serial;
  return new Promise((resolve, reject) => {
    waiters.set(id, { resolve, reject });
    outbox.push({ service: method, id, args });
  });
}
export function receive(message, execute) {
  if ('reply' in message) {
    const waiter = waiters.get(message.reply);
    waiters.delete(message.reply);
    if (message.error) waiter?.reject(new Error(message.error));
    else waiter?.resolve(message.value);
  } else {
    execute(message.method, message.args).then(value => outbox.push({ reply: message.id, value }),
      error => outbox.push({ reply: message.id, error: error?.message || 'response' }));
  }
}
export const drain = () => JSON.stringify(outbox.splice(0));
export const storage = Object.freeze({
  get: key => service('get', key), set: (key, value) => service('set', key, value),
  delete: key => service('delete', key), listKeys: () => service('listKeys'),
});

class Response extends BufferResponse {
  constructor(input = null, options) {
    super(null, options);
    let body = input;
    if (input !== null && !input.getReader) {
      let bytes;
      if (ArrayBuffer.isView(input)) bytes = new Uint8Array(input.buffer, input.byteOffset, input.byteLength).slice();
      else if (input instanceof ArrayBuffer) bytes = new Uint8Array(input.slice(0));
      else {
        bytes = new TextEncoder().encode(String(input));
        if (!this.headers.has('content-type')) this.headers.set('content-type', input instanceof URLSearchParams
          ? 'application/x-www-form-urlencoded;charset=UTF-8' : 'text/plain;charset=UTF-8');
      }
      body = new ReadableStream({ start(controller) { controller.enqueue(bytes); controller.close(); } });
    }
    attachResponseBody(this, body, (stream, init) => new Response(stream, init));
  }
}

// An original download body can pass directly from the authorized transport to the player.
const originals = new WeakMap();
export function takeOriginalBody(response) {
  const original = originals.get(response);
  if (!original || original.body !== response.body || response.bodyUsed || response.body.locked) return;
  originals.delete(response);
  const reader = response.body.getReader();
  return { id: original.id, finish() { original.finish(); reader.releaseLock(); } };
}

async function fetch(input, init = {}) {
  const request = input instanceof Request ? input : undefined;
  const signal = init.signal ?? request?.signal;
  if (signal?.aborted) throw new Error('aborted');
  const id = ++serial;
  const cancel = () => service('abort', id).catch(() => {});
  const finish = () => signal?.removeEventListener('abort', cancel);
  signal?.addEventListener('abort', cancel);
  try {
    let body = init.body ?? request?._bodyInit;
    const headers = new Headers(init.headers ?? request?.headers);
    if (body instanceof URLSearchParams) {
      body = body.toString();
      if (!headers.has('content-type')) headers.set('content-type', 'application/x-www-form-urlencoded;charset=UTF-8');
    }
    let binary;
    if (body != null && typeof body !== 'string') {
      if (!ArrayBuffer.isView(body) && !(body instanceof ArrayBuffer)) throw new TypeError('Unsupported request body');
      binary = toBase64(ArrayBuffer.isView(body) ? new Uint8Array(body.buffer, body.byteOffset, body.byteLength) : new Uint8Array(body));
      body = undefined;
    }
    const meta = await service('fetch', id, request?.url ?? String(input), { method: init.method ?? request?.method,
      headers: Array.from(headers.entries()), redirect: init.redirect ?? request?.redirect,
      timeoutMs: init.timeoutMs, body, binary, sessionCookies: init.sessionCookies });
    if (meta.empty) finish();
    const stream = meta.hasBody ? new ReadableStream({
      async pull(controller) {
        try {
          const value = meta.empty ? null : await service('read', id);
          if (signal?.aborted) throw new Error('aborted');
          if (value === null) { finish(); controller.close(); }
          else controller.enqueue(fromBase64(value));
        } catch (error) { finish(); throw error; }
      },
      cancel() { finish(); return cancel(); },
    }, { highWaterMark: 0 }) : null;
    const response = new Response(stream, meta);
    Object.defineProperties(response, { url: { value: meta.url }, redirected: { value: meta.redirected } });
    if (!meta.empty) originals.set(response, { id, finish, body: response.body });
    return response;
  } catch (error) { finish(); throw error; }
}

const timers = new Set();
const reasons = new WeakMap();
const abortError = name => Object.assign(new Error(name === 'TimeoutError' ? 'The operation timed out' : 'The operation was aborted'), { name });
class AbortController extends BaseController {
  abort(reason = abortError('AbortError')) {
    if (this.signal.aborted) return;
    reasons.set(this.signal, reason);
    super.abort();
  }
}
Object.defineProperty(AbortSignal.prototype, 'reason', { get() { return reasons.get(this); } });
AbortSignal.abort = reason => {
  const controller = new AbortController();
  controller.abort(reason);
  return controller.signal;
};
AbortSignal.any = inputs => {
  const signals = new Set(inputs);
  for (const signal of signals) {
    if (!(signal instanceof AbortSignal)) throw new TypeError('Expected an AbortSignal');
  }
  const controller = new AbortController();
  function cancel(event) {
    for (const source of signals) source.removeEventListener('abort', cancel);
    signals.clear();
    controller.abort(event.target.reason);
  }
  for (const signal of signals) if (signal.aborted) return AbortSignal.abort(signal.reason);
  for (const signal of signals) signal.addEventListener('abort', cancel);
  return controller.signal;
};
AbortSignal.timeout = ms => {
  const controller = new AbortController();
  setTimeout(() => controller.abort(abortError('TimeoutError')), ms);
  return controller.signal;
};
AbortSignal.prototype.throwIfAborted = function () { if (this.aborted) throw this.reason; };
// In particular, the portable AbortSignal implementation calls console.assert during dispatch.
// Plugin output stays inside the heap and never writes credentials to the device log.
const noop = () => {};
Object.assign(globalThis, { URL, URLSearchParams, TextEncoder, TextDecoder, Headers, Request, Response, AbortController, AbortSignal, fetch,
  console: Object.freeze({ assert: noop, log: noop, debug: noop, info: noop, warn: noop, error: noop }),
  crypto: { subtle: { async digest(algorithm, input) {
    const bytes = ArrayBuffer.isView(input) ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength) : new Uint8Array(input);
    return fromBase64(await service('digest', algorithm, toBase64(bytes))).buffer;
  } } },
  setTimeout(callback, ms) {
    const id = ++serial;
    timers.add(id);
    void service('timer', id, ms).then(() => { if (timers.delete(id)) callback(); }, () => timers.delete(id));
    return id;
  },
  clearTimeout(id) { if (timers.delete(id)) void service('clearTimer', id); },
});

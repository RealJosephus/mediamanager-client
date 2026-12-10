import './base64.mjs';
import { URL, URLSearchParams } from 'whatwg-url-minimum';
import { TextDecoder, TextEncoder } from '@exodus/bytes/encoding-lite.js';
import { fromBase64, toBase64 } from '@exodus/bytes/base64.js';
import { Headers } from 'whatwg-fetch';
import { AbortController } from 'abort-controller';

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

async function fetch(input, init = {}) {
  if (init.signal?.aborted) throw new Error('aborted');
  const id = ++serial;
  const cancel = () => service('abort', id).catch(() => {});
  const finish = () => init.signal?.removeEventListener('abort', cancel);
  init.signal?.addEventListener('abort', cancel);
  try {
    const { status, headers } = await service('fetch', id, String(input), {
      method: init.method, body: init.body, headers: Array.from(new Headers(init.headers).entries()), redirect: init.redirect,
    });
    const reader = {
      async read() {
        try {
          const value = await service('read', id);
          if (value !== null) return { done: false, value: fromBase64(value) };
          finish();
          return { done: true };
        } catch (error) { finish(); throw error; }
      },
      async cancel() { finish(); await cancel(); },
    };
    async function text() {
      const decoder = new TextDecoder(), parts = [];
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return parts.join('') + decoder.decode();
        parts.push(decoder.decode(value, { stream: true }));
      }
    }
    return { status, ok: status >= 200 && status < 300, headers: new Headers(headers),
      body: { getReader: () => reader, cancel: reader.cancel }, text, json: async () => JSON.parse(await text()) };
  } catch (error) { finish(); throw error; }
}

const timers = new Set();
Object.assign(globalThis, { URL, URLSearchParams, TextEncoder, TextDecoder, Headers, AbortController, fetch,
  crypto: { subtle: { async digest(algorithm, input) {
    const bytes = ArrayBuffer.isView(input) ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength) : new Uint8Array(input);
    return fromBase64(await service('digest', algorithm, toBase64(bytes))).buffer;
  } } },
  setTimeout(callback, ms) {
    const id = ++serial;
    timers.add(id);
    void service('timer', id, ms).then(() => { if (timers.delete(id)) callback(); });
    return id;
  },
  clearTimeout(id) { if (timers.delete(id)) void service('clearTimer', id); },
});

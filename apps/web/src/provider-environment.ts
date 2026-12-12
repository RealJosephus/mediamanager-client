import type { ScopedStorage, SourceFetch } from '@mediamanager/plugin-sdk';
import type { providerChannel } from './provider-channel';

function restrict(target: object, key: string, value?: unknown) {
  for (let current: object | null = target; current; current = Object.getPrototypeOf(current)) {
    const descriptor = Object.getOwnPropertyDescriptor(current, key);
    if (!descriptor) continue;
    if (!descriptor.configurable && !descriptor.writable) {
      if (Reflect.get(target, key) !== value) throw Error('Cannot restrict provider environment');
    } else Object.defineProperty(current, key, { value, writable: false, configurable: false });
  }
}

export function providerStorage(call: ReturnType<typeof providerChannel>['call']) {
  const storage: ScopedStorage = {
    get: key => call('get', key), set: (key, value) => call('set', key, value),
    delete: key => call('delete', key), listKeys: () => call('listKeys'),
  };
  return Object.freeze(storage);
}

export function restrictProvider(scopedFetch?: SourceFetch) {
  // Remove ambient storage, network and sibling-worker access before the first
  // instruction of a provider executes. Its private port is never installed globally.
  // Disallow script strings in timers and runtime compilation, including through
  // the constructors inherited by async functions and generators.
  const timeout = globalThis.setTimeout.bind(globalThis);
  const interval = globalThis.setInterval.bind(globalThis);
  function checkedTimer(schedule: typeof timeout) {
    return (handler: TimerHandler, delay?: number, ...args: unknown[]) => {
      if (typeof handler !== 'function') throw Error('unsupported');
      return schedule(handler, delay, ...args);
    };
  }
  restrict(globalThis, 'setTimeout', checkedTimer(timeout));
  restrict(globalThis, 'setInterval', checkedTimer(interval));
  for (const fn of [function () {}, async function () {}, function* () {}, async function* () {}]) {
    const prototype = Object.getPrototypeOf(fn);
    Object.defineProperty(prototype, 'constructor', { value: undefined, configurable: false, writable: false });
  }
  for (const key of ['eval', 'Function', 'indexedDB', 'caches', 'WebSocket', 'WebSocketStream', 'WebTransport', 'EventSource',
    'XMLHttpRequest', 'Worker', 'SharedWorker', 'BroadcastChannel', 'importScripts', 'postMessage', 'close']) {
    restrict(globalThis, key);
  }
  for (const key of ['storage', 'storageBuckets', 'locks', 'serviceWorker', 'credentials']) restrict(navigator, key);
  restrict(globalThis, 'fetch', scopedFetch);
}

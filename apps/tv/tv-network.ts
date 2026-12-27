import { defaultOutboundProxy, normalizeOutboundProxy, type OutboundProxy } from '@mediamanager/app-state/outbound-proxy';
import { setRealtimeSocketFactory, type RealtimeSocket } from '@mediamanager/app-state/realtime-sockets';
import { requireNativeModule } from 'expo';
import { randomUUID } from 'expo-crypto';
import 'react-native-url-polyfill/auto';

type SocketNotice = { id: string; type: 'open' | 'message' | 'close'; code?: number; data?: string };
interface NativeNetwork {
  initialize(): Promise<boolean>;
  readOutboundProxy(): string | null;
  saveOutboundProxy(json: string): Promise<boolean>;
  openSocket(id: string, url: string): void;
  sendSocket(id: string, data: string): void;
  closeSocket(id: string): void;
  addListener(name: 'onSocket', listener: (event: SocketNotice) => void): { remove(): void };
}

const network = requireNativeModule<NativeNetwork>('TVNetwork');
const sockets = new Set<() => void>();

// Both television platforms use the same authenticated realtime lifecycle
// as library HTTP. Socket identifiers and bridge credentials stay in the host.
function connect(url: string): RealtimeSocket {
  const id = randomUUID();
  let state = 0;
  const handlers = new Map<string, Set<(event: SocketNotice) => void>>();
  const subscription = network.addListener('onSocket', event => {
    if (event.id !== id || state === 3) return;
    if (event.type === 'close') finish(event.code ?? 1006);
    else if (state < 2) {
      if (event.type === 'open') state = 1;
      handlers.get(event.type)?.forEach(handle => handle(event));
    }
  });
  function finish(code: number) {
    if (state === 3) return;
    state = 3;
    sockets.delete(close);
    subscription.remove();
    handlers.get('close')?.forEach(handle => handle({ id, type: 'close', code }));
    handlers.clear();
  }
  function close() {
    if (state >= 2) return;
    state = 2;
    try { network.closeSocket(id); } finally { finish(1000); }
  }
  sockets.add(close);
  try { network.openSocket(id, url); }
  catch { finish(1006); throw Error('Socket unavailable'); }
  return {
    get readyState() { return state; },
    addEventListener: ((type: string, listener: (event: SocketNotice) => void) => {
      if (!handlers.has(type)) handlers.set(type, new Set());
      handlers.get(type)!.add(listener);
    }) as unknown as RealtimeSocket['addEventListener'],
    send(data: unknown) {
      if (state !== 1 || typeof data !== 'string') throw Error('Socket unavailable');
      network.sendSocket(id, data);
    },
    close,
  };
}

export async function initializeTVNetwork() {
  setRealtimeSocketFactory(connect);
  if (!await network.initialize()) throw Error('Network preferences unavailable');
}

export function readOutboundProxy(): OutboundProxy {
  const raw = network.readOutboundProxy();
  return raw ? normalizeOutboundProxy(JSON.parse(raw)) : defaultOutboundProxy;
}

export async function saveOutboundProxy(value: OutboundProxy) {
  if (!await network.saveOutboundProxy(JSON.stringify(normalizeOutboundProxy(value)))) {
    throw Error('Network preferences unavailable');
  }
  // Existing shared subscriptions retain their credentials and reconnect
  // through the realtime owner's normal retirement and backoff machinery.
  for (const close of [...sockets]) close();
}

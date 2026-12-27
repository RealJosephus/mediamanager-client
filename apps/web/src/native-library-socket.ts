import { Channel, invoke } from '@tauri-apps/api/core';
import type { RealtimeSocket } from '@mediamanager/app-state/realtime-sockets';

type SocketEvent = { type: 'open' } | { type: 'message'; data: string } | { type: 'close'; code: number };

/** A single IPC channel preserves frame order through a proxy switch. The
 * pool waits for the old native connection to close before reconnecting. */
export function nativeLibrarySocket(url: string): RealtimeSocket {
  const id = crypto.randomUUID();
  const events = new EventTarget();
  let state: number = WebSocket.CONNECTING;
  let writes = Promise.resolve();
  function finish(code: number) {
    if (state === WebSocket.CLOSED) return;
    state = WebSocket.CLOSED;
    events.dispatchEvent(new CloseEvent('close', { code }));
  }
  function stop() {
    if (state >= WebSocket.CLOSING) return;
    state = WebSocket.CLOSING;
    void invoke('library_socket_close', { id }).catch(() => finish(1006));
  }
  const channel = new Channel<SocketEvent>(event => {
    if (event.type === 'close') finish(event.code);
    else if (event.type === 'open' && state === WebSocket.CONNECTING) {
      state = WebSocket.OPEN;
      events.dispatchEvent(new Event('open'));
    } else if (event.type === 'message' && state === WebSocket.OPEN) {
      events.dispatchEvent(new MessageEvent('message', { data: event.data }));
    }
  });
  void invoke('library_socket_open', { id, url, channel }).catch(() => finish(1006));
  return {
    get readyState() { return state; },
    addEventListener: events.addEventListener.bind(events),
    close: stop,
    send(data) {
      if (state !== WebSocket.OPEN || typeof data !== 'string') throw Error('Disconnected');
      writes = writes.then(async () => {
        if (state === WebSocket.OPEN) await invoke('library_socket_send', { id, data });
      }).catch(stop);
    },
  };
}
